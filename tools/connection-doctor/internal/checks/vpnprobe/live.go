//go:build !noawg

package vpnprobe

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"slices"
	"sync"
	"time"

	"connection-doctor/internal/awg"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/wire"
)

// Built says whether this program can raise a tunnel.
const Built = true

type opener func(*awg.Grant, netip.AddrPort, awg.Options) (*awg.Tunnel, error)

// Run probes every server and mode the ticket opens, one after another.
func Run(ctx context.Context, c Config) engine.Report {
	if c.Timing == (Timing{}) {
		c.Timing = DefaultTiming()
	}
	if c.Allowed == nil {
		c.Allowed = public
	}
	if c.open == nil {
		c.open = awg.Open
	}
	c.say("Спрашиваю у Hub, какие VPN проверить")
	unknown := func(title, detail string) engine.Report {
		return single(c.Env, engine.Result{Status: wire.StatusUnknown, Summary: title}, engine.NewVerdict(CodeUnknown, wire.StatusUnknown, title, detail, "vpn.probe"))
	}
	s, err := c.Session(ctx)
	switch {
	case errors.Is(err, ErrNoTicket):
		return unknown("VPN не проверены", "Нужен код из ссылки: без него Hub не даёт временный ключ")
	case err != nil:
		return unknown("VPN не проверены", "Hub не ответил, а без него нет временного ключа")
	case s.VPNAgencyEgress != nil:
		// From inside our own VPN a probe would only prove that the VPN is on.
		text := "Сейчас включён наш VPN. Выключите его и повторите: проверять надо без него"
		r := engine.Result{Status: wire.StatusUnknown, Summary: text, Fields: []engine.Field{engine.Text("node", "Включён", *s.VPNAgencyEgress)}}
		return single(c.Env, r, engine.NewVerdict(CodeInconclusive, wire.StatusUnknown, "Проба VPN не запускалась", text, "vpn.probe"))
	case len(s.VPNProbes) == 0:
		return unknown("Проверять нечего", "Ваша ссылка не открывает проверку VPN")
	}
	var (
		start = time.Now()
		done  []engine.Done
		vs    []engine.Verdict
	)
	for _, n := range s.VPNProbes {
		var real *Prod // the modes of one server share the real VPN: ask about it once
		for _, mode := range n.Modes {
			if ctx.Err() != nil {
				break
			}
			p := &probe{c: &c, f: Facts{Node: n.Node, Mode: mode, Underlay: UnderlayUnknown}, known: real != nil}
			done = append(done, engine.Run(ctx, c.Env, p.checks(), engine.Options{})...)
			p.close()
			if p.verdict.Code == "" { // stopped before the last row
				p.f.Trouble = "Проверка остановлена"
				p.verdict = Judge(p.f)
			}
			vs = append(vs, p.verdict)
			if p.f.Prod != nil {
				real = p.f.Prod
			}
		}
		if v, ok := JudgeProd(Facts{Node: n.Node, Prod: real}); ok {
			vs = append(vs, v)
		}
	}
	if len(vs) == 0 {
		return unknown("VPN не проверены", "Проверка остановлена")
	}
	return report(start, done, vs...)
}

// probe is one server in one mode.
type probe struct {
	c       *Config
	f       Facts
	verdict engine.Verdict
	version string
	known   bool // the server has already told about the real VPN

	mu     sync.Mutex
	grant  *awg.Grant
	to     netip.AddrPort
	tunnel *awg.Tunnel
	closed bool
}

func (p *probe) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	p.closed = true
	if p.tunnel != nil {
		p.tunnel.Close()
	}
	if p.grant != nil {
		p.grant.Wipe()
	}
}

func (p *probe) checks() []engine.Check {
	name := p.f.Node + ", " + p.f.Mode + ": "
	t := p.c.Timing
	check := func(typ, group, title string, timeout time.Duration, f func(context.Context, *engine.Env) engine.Result) engine.Check {
		return engine.Func{S: spec(typ, group, name+title, timeout), F: f}
	}
	list := []engine.Check{
		check("vpn.key", Suite, "временный ключ", 50*time.Second, p.key),
		check("vpn.underlay", Suite, "дорога до сервера", 15*time.Second, p.underlay),
		check("vpn.handshake", Suite, "рукопожатие", t.Warmup+10*time.Second, p.handshake),
		check("vpn.echo", Suite, "полминуты пинга", pings*t.Every+t.Patience+5*time.Second, p.echo),
		check("vpn.mtu", Suite, "большие пакеты", 6*t.Patience+5*time.Second, p.mtu),
		check("vpn.transfer", Suite, "256 КБ в обе стороны", 2*t.Transfer+4*t.Patience+5*time.Second, p.transfer),
		check("vpn.prod", Suite, "рабочий VPN на том же сервере", t.Transfer, p.prod),
		check("vpn.probe", "vpn", "итог", 5*time.Second, p.summary),
	}
	if p.known {
		list = slices.DeleteFunc(list, func(c engine.Check) bool { return c.Spec().Type == "vpn.prod" })
	}
	return list
}

var refusals = map[int]string{
	http.StatusForbidden:          "Ваша ссылка не открывает проверку этого VPN",
	http.StatusNotFound:           "Hub не знает такого VPN",
	http.StatusTooManyRequests:    "Временные ключи на сегодня или на этот час кончились, повторите позже",
	http.StatusServiceUnavailable: "Проверка VPN сейчас выключена в Hub",
	http.StatusUnauthorized:       "Ссылка больше не действует",
}

func (p *probe) key(ctx context.Context, _ *engine.Env) engine.Result {
	p.c.say("Проверяю VPN " + p.f.Node)
	body, _ := json.Marshal(map[string]string{"node": p.f.Node, "mode": p.f.Mode})
	status, answer, err := p.c.Ask(ctx, body)
	defer clear(answer)
	if err != nil {
		p.f.Trouble = "Hub не выдал временный ключ: он не ответил"
		return engine.Fail("Hub не ответил", err, netx.StageHeaders)
	}
	if status != http.StatusOK {
		if p.f.Trouble = refusals[status]; p.f.Trouble == "" {
			p.f.Trouble = fmt.Sprintf("Hub не выдал временный ключ, код %d", status)
		}
		return engine.Result{Status: wire.StatusUnknown, Summary: p.f.Trouble, Err: &engine.CheckError{Class: netx.ClassHTTP, Stage: netx.StageHeaders, Code: fmt.Sprint(status)}}
	}
	g, err := awg.ParseGrant(answer)
	if err != nil || g.Node != p.f.Node || g.Mode != p.f.Mode {
		if g != nil {
			g.Wipe()
		}
		p.f.Trouble = "Hub выдал ключ в незнакомом виде"
		return engine.Result{Status: wire.StatusUnknown, Summary: p.f.Trouble}
	}
	p.mu.Lock()
	p.grant, p.version = g, g.ConfigVersion
	p.mu.Unlock()
	return engine.Result{Status: wire.StatusOK, Summary: "Получен, живёт до часа и только в памяти"}
}

// underlay looks at the way to the server past the tunnel. Its address is used
// here and mentioned nowhere.
func (p *probe) underlay(ctx context.Context, env *engine.Env) engine.Result {
	if p.grant == nil {
		return engine.Skip("Нет ключа")
	}
	addrs, err := env.Net.Resolve(ctx, "ip4", p.grant.Endpoint)
	if err != nil || len(addrs) == 0 {
		p.f.Trouble = "Имя сервера VPN не находится"
		return engine.Fail("Имя сервера не находится", err, netx.StageDNS)
	}
	if !p.c.Allowed(addrs[0]) {
		p.f.Trouble = "Имя сервера VPN ведёт не в интернет"
		return engine.Result{Status: wire.StatusFail, Summary: p.f.Trouble}
	}
	p.to = netip.AddrPortFrom(addrs[0], uint16(p.grant.Port))
	if r, err := env.Platform.Route(addrs[0]); err == nil {
		p.f.Underlay = UnderlayDirect
		if r.Adapter.VPN {
			p.f.Underlay = UnderlayForeign
		}
	}
	const tries = 3
	var best time.Duration
	for range tries {
		cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		pong, err := env.Platform.PingDF(cctx, addrs[0], 56)
		cancel()
		if errors.Is(err, platform.ErrUnsupported) {
			break
		}
		p.f.Pinged++
		if err == nil && pong.Reply {
			p.f.Answered++
			if best == 0 || pong.RTT < best {
				best = pong.RTT
			}
		}
	}
	r := engine.Result{Status: wire.StatusOK, Fields: []engine.Field{
		engine.Text("underlay", "Через что", string(p.f.Underlay)), engine.Number("ping_sent", "Пингов", int64(p.f.Pinged)), engine.Number("ping_ok", "Ответов", int64(p.f.Answered)),
	}}
	switch {
	case p.f.Pinged == 0:
		r.Status, r.Summary = wire.StatusUnknown, "Система не даёт отправить пинг"
	case p.f.Answered == 0:
		r.Status, r.Summary = wire.StatusWarn, "На пинг не отвечает"
	default:
		r.Summary = fmt.Sprintf("Отвечает на %d из %d пингов, %d мс", p.f.Answered, p.f.Pinged, best.Milliseconds())
		r.Fields = append(r.Fields, engine.Millis("rtt", "Лучшее время", best))
	}
	if p.f.Underlay == UnderlayForeign {
		r.Status, r.Summary = wire.StatusWarn, r.Summary+". Дорога идёт через чужой VPN"
	}
	return r
}

func (p *probe) handshake(ctx context.Context, _ *engine.Env) engine.Result {
	if p.grant == nil || !p.to.IsValid() {
		return engine.Skip("Нет ключа или адреса")
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return engine.Skip("Проверка остановлена")
	}
	tn, err := p.c.open(p.grant, p.to, awg.Options{})
	p.tunnel = tn
	p.grant.Wipe() // the tunnel has its own copy
	p.mu.Unlock()
	if err != nil {
		p.f.Trouble = "Туннель не собрался: настройки VPN не подходят этой версии программы"
		return engine.Result{Status: wire.StatusUnknown, Summary: p.f.Trouble}
	}
	start := time.Now()
	var shook, echo time.Duration
	for time.Since(start) < p.c.Timing.Warmup && ctx.Err() == nil {
		_, ok := tn.Ping(ctx, tn.Target(), 56, min(time.Second, p.c.Timing.Patience))
		if shook == 0 {
			if at := tn.Handshake(); !at.IsZero() {
				shook = max(time.Millisecond, at.Sub(start))
			}
		}
		if ok {
			echo = time.Since(start)
			break
		}
	}
	p.f.Handshake, p.f.Echo, p.f.Refused = shook > 0, echo > 0, tn.Refused() > 0
	r := engine.Result{Status: wire.StatusFail, Fields: []engine.Field{engine.Bool("handshake", "Рукопожатие", p.f.Handshake), engine.Bool("echo", "Первый ответ внутри", p.f.Echo), engine.Bool("refused", "Порт закрыт", p.f.Refused), engine.Number("heard", "Пакетов от сервера", int64(tn.Heard()))}}
	switch {
	case p.f.Echo:
		r.Status, r.Summary = wire.StatusOK, fmt.Sprintf("Прошло за %d мс", shook.Milliseconds())
		r.Fields = append(r.Fields, engine.Millis("handshake_ms", "Рукопожатие за", shook), engine.Millis("first_echo", "Первый ответ через", echo))
	case p.f.Handshake:
		r.Summary = "Прошло, но данные внутри не идут"
	case p.f.Refused:
		r.Summary = "Сервер отвечает, что порт закрыт"
	default:
		r.Summary = fmt.Sprintf("Ответа нет за %d с", int(p.c.Timing.Warmup.Seconds()))
	}
	return r
}

func (p *probe) alive() bool { return p.tunnel != nil && p.f.Echo }

const noTunnel = "Туннель не поднялся"

func (p *probe) echo(ctx context.Context, _ *engine.Env) engine.Result {
	if !p.alive() {
		return engine.Skip(noTunnel)
	}
	p.c.say("VPN " + p.f.Node + " подключился, полминуты слежу за ним")
	var (
		rtt [pings]time.Duration // zero means no answer
		wg  engine.Group
	)
	t := time.NewTicker(p.c.Timing.Every)
	defer t.Stop()
	for n := range pings {
		if ctx.Err() != nil {
			break
		}
		wg.Go(func() {
			if d, ok := p.tunnel.Ping(ctx, p.tunnel.Target(), 56, p.c.Timing.Patience); ok {
				rtt[n] = max(d, time.Microsecond)
			}
		})
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
	wg.Wait()
	if ctx.Err() != nil {
		p.f.Trouble = "Проверка остановлена"
		return engine.Skip(p.f.Trouble)
	}
	var good []time.Duration
	for i, d := range rtt {
		if d > 0 {
			good = append(good, d)
			p.f.LastReply, p.f.Tail = time.Duration(i)*p.c.Timing.Every, 0
		} else {
			p.f.Tail++
		}
	}
	p.f.Sent, p.f.Lost = pings, pings-len(good)
	r := engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("Ответов %d из %d", len(good), pings), Fields: []engine.Field{engine.Number("ping_sent", "Пингов", pings), engine.Number("ping_lost", "Без ответа", int64(p.f.Lost)), engine.Number("tail", "Тишина в конце, пингов", int64(p.f.Tail))}}
	if len(good) > 0 {
		slices.Sort(good)
		mid, worst := good[len(good)/2], good[(len(good)*95+99)/100-1]
		r.Summary += fmt.Sprintf(", обычно %d мс", mid.Milliseconds())
		r.Fields = append(r.Fields, engine.Millis("p50", "Обычно", mid), engine.Millis("p95", "Худшие", worst))
	}
	switch {
	case p.f.Tail >= tailLimit:
		r.Status = wire.StatusFail
	case p.f.Lost > lossLimit:
		r.Status = wire.StatusWarn
	}
	return r
}

// fits tries one size up to three times: a single loss says nothing about sizes.
func (p *probe) fits(ctx context.Context, size int) bool {
	for range 3 {
		if _, ok := p.tunnel.Ping(ctx, p.tunnel.Target(), size, p.c.Timing.Patience); ok {
			return true
		}
	}
	return false
}

func (p *probe) mtu(ctx context.Context, _ *engine.Env) engine.Result {
	if !p.alive() || p.f.Tail >= tailLimit {
		return engine.Skip(noTunnel)
	}
	small, big := min(1000, p.tunnel.BigPing()), p.tunnel.BigPing()
	p.f.SmallFits, p.f.BigFits, p.f.MTUTested = p.fits(ctx, small), p.fits(ctx, big), true
	r := engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("Проходят пакеты до %d байт", big+28), Fields: []engine.Field{
		engine.Bool("small", fmt.Sprintf("%d байт", small+28), p.f.SmallFits), engine.Bool("big", fmt.Sprintf("%d байт", big+28), p.f.BigFits),
	}}
	switch {
	case p.f.BigFits:
	case p.f.SmallFits:
		r.Status, r.Summary = wire.StatusFail, "Полные пакеты не проходят"
	default:
		r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("Не проходят ни полные пакеты, ни %d байт", small+28)
	}
	return r
}

func (p *probe) do(ctx context.Context, method, path string, body []byte) (int, []byte, time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, p.c.Timing.Transfer)
	defer cancel()
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, method, p.tunnel.URL(path), bytes.NewReader(body))
	if err != nil {
		return 0, nil, 0, err
	}
	res, err := p.tunnel.HTTP().Do(req)
	if err != nil {
		return 0, nil, time.Since(start), err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, awg.BlobBytes+1))
	return res.StatusCode, b, time.Since(start), err
}

func (p *probe) transfer(ctx context.Context, _ *engine.Env) engine.Result {
	if !p.alive() || p.f.Tail >= tailLimit {
		return engine.Skip(noTunnel)
	}
	p.c.say("Передаю 256 КБ внутри VPN " + p.f.Node)
	r := engine.Result{Status: wire.StatusOK, Summary: "Дошли целиком"}
	busy := false
	run := func(key, label, method, path string, body []byte, good func([]byte) bool) Transfer {
		status, b, took, err := p.do(ctx, method, path, body)
		if err == nil && status == http.StatusTooManyRequests {
			busy = true
			return Transfer{}
		}
		t := Transfer{Tried: true, OK: err == nil && status == http.StatusOK && good(b), Took: took}
		r.Fields = append(r.Fields, engine.Bool(key, label, t.OK), engine.Millis(key+"_ms", label+", время", took))
		if !t.OK {
			r.Status = wire.StatusFail
			r.Summary = "Не дошли целиком"
			if err != nil {
				r.Err = &engine.CheckError{Class: netx.Classify(err), Stage: netx.StageBody}
			}
		}
		return t
	}
	p.f.Down = run("down", "Внутрь", http.MethodGet, awg.PathBlob, nil, func(b []byte) bool { return bytes.Equal(b, awg.Blob()) })
	p.f.Up = run("up", "Наружу", http.MethodPost, awg.PathSink, awg.Blob(), func(b []byte) bool {
		var a struct {
			Bytes int `json:"bytes"`
		}
		return json.Unmarshal(b, &a) == nil && a.Bytes == awg.BlobBytes
	})
	if p.f.Down.broken() || p.f.Up.broken() {
		p.f.DeadAfter = !p.fits(ctx, 56)
		r.Fields = append(r.Fields, engine.Bool("alive_after", "Туннель жив после этого", !p.f.DeadAfter))
	} else if busy {
		r.Status, r.Summary = wire.StatusUnknown, "Сервер просит повторить через минуту"
	}
	return r
}

func (p *probe) prod(ctx context.Context, _ *engine.Env) engine.Result {
	if !p.alive() || p.f.Tail >= tailLimit || p.f.DeadAfter {
		return engine.Skip(noTunnel)
	}
	status, b, _, err := p.do(ctx, http.MethodGet, awg.PathProd, nil)
	var a awg.Prod
	if err != nil || status != http.StatusOK || json.Unmarshal(b, &a) != nil || a.At.IsZero() {
		return engine.Result{Status: wire.StatusUnknown, Summary: "Сервер не сообщает о рабочем VPN"}
	}
	p.f.Prod = &Prod{Listening: a.Listening, Fresh: a.Fresh, Recent: int64(a.RecentCount), Age: time.Since(a.At)}
	r := engine.Result{Status: wire.StatusOK, Summary: "Работает, к нему подключаются", Fields: []engine.Field{
		engine.Bool("listening", "Слушает порт", a.Listening), engine.Bool("fresh", "Есть свежие подключения", a.Fresh), engine.Number("recent", "Подключались недавно", int64(a.RecentCount)),
	}}
	if v, ok := JudgeProd(p.f); ok {
		if r.Summary = v.Detail; v.Status != wire.StatusOK {
			r.Status = v.Status
		} else {
			r.Status = wire.StatusInfo
		}
	}
	return r
}

// summary is the row Hub looks for: with status ok and config_version it counts
// as "this server works for somebody", which tells a blocked path from a dead one.
func (p *probe) summary(ctx context.Context, _ *engine.Env) engine.Result {
	if ctx.Err() != nil && p.f.Trouble == "" {
		p.f.Trouble = "Проверка остановлена"
	}
	p.verdict = Judge(p.f)
	r := engine.Result{Status: p.verdict.Status, Summary: p.verdict.Detail, Fields: []engine.Field{
		engine.Text("node", "Сервер", p.f.Node), engine.Text("mode", "Протокол", p.f.Mode), engine.Text("outcome_code", "Код итога", p.verdict.Code), engine.Text("underlay", "Через что", string(p.f.Underlay)),
	}}
	if p.version != "" {
		r.Fields = append(r.Fields, engine.Text("config_version", "Версия настроек", p.version))
	}
	return r
}
