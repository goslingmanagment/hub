// Package previews checks that ChatSpace previews load to the last byte. It
// downloads service files of the same host, never a signed media URL.
package previews

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	group = "previews"

	// Traffic bounds the main check of the suite: seriesOptions.left counts it down.
	Traffic = 3 << 20
	// Limit bounds its duration.
	Limit = 80 * time.Second

	slowLimit = 8 * time.Second
)

var host = targets.Get(targets.Previews)

// Checks returns the preview suite. extra are addresses to test in addition to
// the ones DNS returns now: the VPN comparison passes those of its first step.
func Checks(extra ...netip.Addr) []engine.Check {
	return []engine.Check{dns(extra), route(), tcp(), tlsHello("prev.tls.small", "Малый пакет приветствия TLS", netx.HandshakeOptions{Curves: netx.SmallHello}),
		tlsHello("prev.tls.big", "Большой пакет приветствия TLS", netx.HandshakeOptions{Curves: netx.BigHello}),
		edge(), h2status(), eof(), control(), matrix()}
}

func spec(typ, title string, timeout time.Duration, t ...targets.ID) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: group, Title: title, Privacy: engine.PrivacyNet, Timeout: timeout, Targets: t}
}

type dnsData struct {
	Addresses
	Picks []Pick
	Dead  []netip.Addr // IPv6 addresses that did not even open a connection
}

func dns(extra []netip.Addr) engine.Check {
	return engine.Func{S: spec("prev.dns", "Адреса превью", 11*time.Second, targets.Previews), F: func(ctx context.Context, env *engine.Env) engine.Result {
		var (
			d                       Addresses
			sysErr, hintErr, dohErr error
			parts                   []engine.Result
			wg                      engine.Group
			systemPools             []string
			chat                    = targets.Get(targets.Chat)
			src                     = func(status, summary string, addrs []netip.Addr) engine.Result {
				r := engine.Result{Target: targets.Previews, Status: status, Summary: summary}
				if len(addrs) > 0 {
					r.Fields = []engine.Field{engine.IPs("addresses", "Адреса", addrs), engine.Text("pools", "Наборы", pools(addrs))}
				}
				return r
			}
		)
		wg.Go(func() {
			// Three answers over four seconds: the pool may change between them.
			pause := env.Net.Idle * 2 / 5
			for i := range 3 {
				if i > 0 && !sleep(ctx, pause) {
					return
				}
				got, err := systemAddrs(ctx, env.Net, host.Host)
				if err != nil {
					sysErr = err
					continue
				}
				if p := pools(got); !slices.Contains(systemPools, p) {
					systemPools = append(systemPools, p)
				}
				d.System = append(d.System, got...)
			}
		})
		wg.Go(func() { d.HTTPS, hintErr = env.Platform.LookupHTTPS(ctx, host.Host) })
		wg.Go(func() { d.DoH, dohErr = lookupDoH(ctx, env.Net, host.Host) })
		wg.Go(func() { d.Chat, _ = systemAddrs(ctx, env.Net, chat.Host) })
		wg.Wait()
		d.System = unique(d.System)
		d.Changed = len(systemPools) > 1

		if len(d.System) > 0 {
			r := src(wire.StatusOK, "Система: "+pools(d.System), d.System)
			r.Fields = append(r.Fields, engine.Bool("changed", "Набор менялся за 4 секунды", d.Changed))
			parts = append(parts, r)
		} else {
			r := engine.Fail("Система не находит адрес превью", sysErr, netx.StageDNS)
			r.Target = targets.Previews
			parts = append(parts, r)
		}
		switch {
		case errors.Is(hintErr, platform.ErrProtected):
			parts = append(parts, engine.Result{Target: targets.Previews, Status: wire.StatusSkip, Summary: "Запись HTTPS: система не разрешила запрос", Err: &engine.CheckError{Class: "os_protected", Stage: netx.StageDNS}})
		case hintErr != nil:
			parts = append(parts, src(wire.StatusUnknown, "Запись HTTPS: нет ответа", nil))
		case len(d.HTTPS) == 0:
			parts = append(parts, src(wire.StatusInfo, "Запись HTTPS: адресов нет", nil))
		default:
			parts = append(parts, src(wire.StatusInfo, "Запись HTTPS: "+pools(d.HTTPS), d.HTTPS))
		}
		switch {
		case netx.Classify(dohErr) == netx.ClassDNS:
			// Our own VPN does this on purpose; Firefox then uses the system DNS.
			parts = append(parts, src(wire.StatusInfo, "DNS Firefox: сеть его не пускает", nil))
		case dohErr != nil || len(d.DoH) == 0:
			parts = append(parts, src(wire.StatusUnknown, "DNS Firefox: нет ответа", nil))
		default:
			parts = append(parts, src(wire.StatusInfo, "DNS Firefox: "+pools(d.DoH), d.DoH))
		}
		if len(d.Chat) > 0 {
			r := src(wire.StatusInfo, "ChatSpace: "+pools(d.Chat), d.Chat)
			r.Target = targets.Chat
			parts = append(parts, r)
		}
		data := dnsData{Addresses: d}
		data.Picks, data.Dead = reachable(ctx, env, d.choose(extra...))
		if len(data.Dead) > 0 {
			parts = append(parts, src(wire.StatusInfo, "IPv6 не отвечает, браузер возьмёт IPv4", data.Dead))
		}
		status := wire.StatusOK
		if len(data.Picks) == 0 {
			status = wire.StatusSkip // nothing for the later checks to connect to
		}
		return engine.Result{Status: status, Parts: parts, Data: data}
	}}
}

// reachable drops IPv6 addresses that do not even open a connection: browsers
// fall back to IPv4 within a fraction of a second, so nobody notices them.
func reachable(ctx context.Context, env *engine.Env, in []Pick) (ok []Pick, dead []netip.Addr) {
	alive := make([]bool, len(in))
	var wg engine.Group
	for i, p := range in {
		if alive[i] = p.Addr.Is4(); alive[i] {
			continue
		}
		wg.Go(func() {
			cctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
			defer cancel()
			if c, err := env.Net.DialPinned(cctx, p.Addr); err == nil {
				c.Close()
				alive[i] = true
			}
		})
	}
	wg.Wait()
	for i, p := range in {
		if alive[i] {
			ok = append(ok, p)
		} else {
			dead = append(dead, p.Addr)
		}
	}
	return ok, dead
}

func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func unique(in []netip.Addr) []netip.Addr {
	var out []netip.Addr
	for _, a := range in {
		if !slices.Contains(out, a) {
			out = append(out, a)
		}
	}
	return out
}

func pools(in []netip.Addr) string {
	var out []string
	for _, a := range in {
		if p := string(targets.PoolOf(a)); !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	slices.Sort(out)
	return strings.Join(out, ", ")
}

// perPick runs f for every chosen address at once.
func perPick(env *engine.Env, f func(Pick) engine.Result) []engine.Result {
	d, _ := engine.Dep[dnsData](env, "prev.dns")
	out := make([]engine.Result, len(d.Picks))
	var wg engine.Group
	for i, p := range d.Picks {
		wg.Go(func() {
			out[i] = engine.Guard(func() engine.Result { return f(p) })
			out[i].Target = targets.Previews
			out[i].Fields = append([]engine.Field{engine.IP("address", "Адрес", p.Addr), engine.Text("pool", "Набор", string(p.Pool)), engine.Bool("system", "Из системного DNS", p.System)}, out[i].Fields...)
		})
	}
	wg.Wait()
	return out
}

// softV6 keeps an IPv6 address that stopped answering from looking like a fault.
func softV6(p Pick, r engine.Result) engine.Result {
	if p.Addr.Is6() && r.Status == wire.StatusFail {
		r.Status = wire.StatusInfo
	}
	return r
}

type routeData struct {
	Known bool
	// Split is true when previews leave through another adapter than Hub.
	Split bool
}

func route() engine.Check {
	s := spec("prev.route", "Через какой адаптер идут превью", 6*time.Second, targets.Previews, targets.Hub, targets.Chat, targets.FBuddy)
	s.Needs, s.Privacy = []string{"prev.dns"}, engine.PrivacyOS
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		var hub platform.Route
		var parts []engine.Result
		var data routeData
		for _, id := range []targets.ID{targets.Hub, targets.Chat, targets.FBuddy} {
			t := targets.Get(id)
			a, err := env.Net.Resolve(ctx, "ip4", t.Host)
			if err != nil || len(a) == 0 {
				continue
			}
			if r, err := env.Platform.Route(a[0]); err == nil {
				if id == targets.Hub {
					hub, data.Known = r, true
				}
				parts = append(parts, engine.Result{Target: id, Status: wire.StatusInfo, Summary: t.Title + ": " + r.Adapter.Label(), Fields: []engine.Field{engine.Bool("vpn", "Похож на VPN", r.Adapter.VPN)}})
			}
		}
		var mu sync.Mutex
		parts = append(parts, perPick(env, func(p Pick) engine.Result {
			r, err := env.Platform.Route(p.Addr)
			if err != nil {
				return engine.Result{Status: wire.StatusUnknown, Summary: "Система не назвала адаптер"}
			}
			if data.Known && r.Adapter.Index != hub.Adapter.Index {
				mu.Lock()
				data.Split = true
				mu.Unlock()
			}
			return engine.Result{Status: wire.StatusInfo, Summary: string(p.Pool) + ": " + r.Adapter.Label(), Fields: []engine.Field{engine.Bool("vpn", "Похож на VPN", r.Adapter.VPN)}}
		})...)
		return engine.FromParts(parts, data)
	}}
}

func tcp() engine.Check {
	s := spec("prev.tcp", "Соединение TCP", 6*time.Second, targets.Previews)
	s.Needs = []string{"prev.dns"}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		parts := perPick(env, func(p Pick) engine.Result {
			cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
			defer cancel()
			start := time.Now()
			c, err := env.Net.DialPinned(cctx, p.Addr)
			if err != nil {
				return softV6(p, engine.Fail("Нет соединения", err, netx.StageConnect))
			}
			defer c.Close()
			took := time.Since(start)
			r := engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("%s: %d мс", p.Pool, took.Milliseconds()), Fields: []engine.Field{engine.Millis("connect", "Время", took)}}
			if i, err := env.Platform.TCPInfo(c.Conn); err == nil {
				r.Fields = append(r.Fields, engine.Number("mss", "MSS", int64(i.MSS)), engine.Millis("rtt", "RTT", i.RTT))
				if i.SynRetrans >= 0 {
					r.Fields = append(r.Fields, engine.Number("syn_retrans", "Повторов SYN", int64(i.SynRetrans)))
				}
			}
			return r
		})
		return engine.FromParts(parts, nil)
	}}
}

func tlsHello(typ, title string, o netx.HandshakeOptions) engine.Check {
	s := spec(typ, title, 7*time.Second, targets.Previews)
	s.Needs = []string{"prev.dns"}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		parts := perPick(env, func(p Pick) engine.Result {
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			o := o
			o.Pin = p.Addr
			h := env.Net.Handshake(cctx, host.Host, o)
			if !h.OK() {
				return softV6(p, engine.Fail("Нет ответа", h.Err, netx.StageTLS))
			}
			return engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("%s: %d мс", p.Pool, h.TLS.Milliseconds()), Fields: []engine.Field{
				engine.Bytes("hello", "Размер приветствия", h.HelloSize), engine.Millis("tls", "TLS", h.TLS), engine.Text("version", "Версия", h.Version),
			}}
		})
		return engine.FromParts(parts, nil)
	}}
}

// edgeData tells whether addresses lead to different countries or exits.
type edgeData struct {
	Locs     []string
	SameExit []bool
}

func (e edgeData) split() bool {
	differ := func(n int, same func(i int) bool) bool {
		for i := 1; i < n; i++ {
			if !same(i) {
				return true
			}
		}
		return false
	}
	return differ(len(e.Locs), func(i int) bool { return e.Locs[i] == e.Locs[0] }) || slices.Contains(e.SameExit, false)
}

func edge() engine.Check {
	s := spec("prev.edge", "Узел Cloudflare", 8*time.Second, targets.Previews)
	s.Needs = []string{"prev.dns"}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		exit := hubExit(ctx, env)
		var (
			data edgeData
			mu   sync.Mutex
		)
		parts := perPick(env, func(p Pick) engine.Result {
			f := env.Net.Get(ctx, host.Host, targets.PathTrace, netx.FetchOptions{Options: netx.Options{Pin: p.Addr}, KeepBody: 2 << 10})
			if !f.OK() {
				return softV6(p, engine.Result{Status: wire.StatusUnknown, Summary: "Узел не ответил", Err: &engine.CheckError{Class: f.Class, Stage: f.Stage}})
			}
			t := parseTrace(f.Body)
			r := engine.Result{Status: wire.StatusInfo, Summary: fmt.Sprintf("%s: %s, страна %s", p.Pool, t["colo"], t["loc"])}
			for _, k := range [][2]string{{"colo", "Узел"}, {"loc", "Страна выхода"}, {"http", "HTTP"}, {"tls", "TLS"}} {
				r.Fields = append(r.Fields, engine.Text(k[0], k[1], t[k[0]]))
			}
			mu.Lock()
			defer mu.Unlock()
			if t["loc"] != "" && p.Addr.Is4() {
				data.Locs = append(data.Locs, t["loc"])
			}
			// The address itself is compared here and goes no further.
			if ip, err := netip.ParseAddr(t["ip"]); err == nil && exit.IsValid() && ip.Is4() == exit.Is4() {
				same := ip == exit
				data.SameExit = append(data.SameExit, same)
				r.Fields = append(r.Fields, engine.Bool("same_exit_as_hub", "Тот же выход, что к Hub", same))
			}
			return r
		})
		return engine.FromParts(parts, data)
	}}
}

func hubExit(ctx context.Context, env *engine.Env) netip.Addr {
	for _, id := range []targets.ID{targets.DiagCom, targets.DiagAgency} {
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		f := env.Net.Get(cctx, targets.Get(id).Host, targets.PathPing, netx.FetchOptions{KeepBody: 4 << 10, Idle: 3 * time.Second})
		cancel()
		if ip, ok := network.PingIP(f.Body); f.OK() && ok {
			return ip
		}
	}
	return netip.Addr{}
}

// parseTrace reads the key=value lines of /cdn-cgi/trace and keeps five of them.
func parseTrace(b []byte) map[string]string {
	out := map[string]string{}
	for line := range strings.Lines(string(b)) {
		k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
		switch k {
		case "colo", "loc", "http", "tls", "ip":
			out[k] = v
		}
	}
	return out
}

func h2status() engine.Check {
	s := spec("prev.h2_status", "Ответ сервера превью", 8*time.Second, targets.Previews)
	s.Needs = []string{"prev.dns"}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		d, _ := engine.Dep[dnsData](env, "prev.dns")
		f := env.Net.Get(ctx, host.Host, "/", netx.FetchOptions{Options: netx.Options{Pin: d.Picks[0].Addr}})
		if !f.Reached() {
			r := engine.Fail("Заголовки не пришли", f.Err, f.Stage)
			r.Err.Class = f.Class
			return r
		}
		r := engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("Ответ %d, как и должно быть без подписи", f.Status), Fields: []engine.Field{
			engine.Number("http", "Код ответа", int64(f.Status)), engine.Text("proto", "Протокол", f.Proto),
			engine.Text("server", "Сервер", f.Header.Get("Server")), engine.Text("pop", "Узел", popOf(f.Header.Get("Cf-Ray"))),
		}}
		if f.Status != 400 {
			r.Status, r.Summary = wire.StatusInfo, fmt.Sprintf("Ответ %d", f.Status)
		}
		return r
	}}
}

// popOf keeps the three-letter node of "8f2b…-AMS" and drops the request id.
func popOf(ray string) string {
	i := strings.LastIndexByte(ray, '-')
	if i < 0 || len(ray)-i-1 != 3 {
		return ""
	}
	return ray[i+1:]
}

// Attempt pairs an address with the downloads over it: one when it worked, two
// when the first failed.
type Attempt struct {
	Pick
	Tries []*Series
}

func (a Attempt) last() *Series { return a.Tries[len(a.Tries)-1] }

type eofData struct {
	H2, H1 []Attempt
}

// twice repeats a broken download on a new connection. Twenty seconds of bytes that
// were not enough for a preview need no second proof.
func twice(ctx context.Context, n *netx.Stack, host string, p Pick, o seriesOptions) Attempt {
	a := Attempt{Pick: p}
	for range 2 {
		s := download(ctx, n, host, p.Addr, o)
		a.Tries = append(a.Tries, s)
		if !s.Broken() || s.Outcome == OutcomeTimeout || ctx.Err() != nil {
			break
		}
	}
	return a
}

func eof() engine.Check {
	s := spec("prev.eof", "Загрузка до последнего байта", 34*time.Second, targets.Previews)
	s.Needs, s.Alone, s.Traffic = []string{"prev.dns"}, true, Traffic
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		d, _ := engine.Dep[dnsData](env, "prev.dns")
		data := eofData{H2: make([]Attempt, len(d.Picks))}
		var onePerPool []Pick
		for _, p := range d.Picks {
			if !slices.ContainsFunc(onePerPool, func(q Pick) bool { return q.Pool == p.Pool }) {
				onePerPool = append(onePerPool, p)
			}
		}
		data.H1 = make([]Attempt, len(onePerPool))
		var (
			wg   engine.Group
			left atomic.Int64
		)
		left.Store(Traffic)
		for i, p := range d.Picks {
			wg.Go(func() { data.H2[i] = twice(ctx, env.Net, host.Host, p, seriesOptions{left: &left}) })
		}
		for i, p := range onePerPool {
			wg.Go(func() { data.H1[i] = twice(ctx, env.Net, host.Host, p, seriesOptions{http1: true, left: &left}) })
		}
		wg.Wait()
		var parts []engine.Result
		for _, a := range data.all() {
			r := seriesResult(a)
			r.Target = targets.Previews
			parts = append(parts, r)
		}
		return engine.FromParts(parts, data)
	}}
}

var protoNames = map[string]string{"h2": "HTTP/2", "http/1.1": "HTTP/1.1"}

// label names the way of an attempt: the pool and the protocol.
func (a Attempt) label() string { return fmt.Sprintf("%s, %s", a.Pool, protoNames[a.last().Proto]) }

// seriesResult is the report row of one address and protocol.
func seriesResult(a Attempt) engine.Result {
	s, last := a.last(), a.last()
	if len(a.Tries) > 1 && !last.Broken() {
		s = a.Tries[0] // it failed once: show how
	}
	r := engine.Result{Status: wire.StatusOK, Fields: []engine.Field{
		engine.IP("address", "Адрес", a.Addr), engine.Text("pool", "Набор", string(a.Pool)), engine.Bool("system", "Из системного DNS", a.System),
		engine.Text("protocol", "Протокол", s.Proto),
		engine.Bytes("bytes", "Дошло", s.Body), engine.Bytes("expected", "Обещано", s.Expected), engine.Bytes("socket", "Принято сокетом", s.Raw),
		engine.Number("files", "Файлов целиком", int64(s.Files)), engine.Number("planned", "Файлов всего", int64(s.Planned)),
		engine.Millis("ttfb", "До первого байта", s.TTFB), engine.Millis("total", "Всего", s.Total),
		engine.Bool("same_connection", "Одно соединение", s.SameConn), engine.Number("attempts", "Попыток", int64(len(a.Tries))),
	}}
	label := a.label() + ": "
	if s.OK() {
		r.Summary = fmt.Sprintf("%s%d КБ за %d мс", label, s.Body/1000, s.Total.Milliseconds())
		if s.Total > slowLimit {
			r.Status = wire.StatusWarn
		}
		return r
	}
	r.Err = &engine.CheckError{Class: s.Class, Stage: s.Stage, Code: string(s.Outcome)}
	r.Fields = append(r.Fields, engine.Text("stopped_on", "Файл", s.File), engine.Millis("silence", "Тишина", s.Silence))
	switch s.Outcome {
	case OutcomeCut:
		r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("%sвстало на %d Б из %d", label, s.Body, s.Expected)
	case OutcomeSwitched:
		r.Status, r.Summary = wire.StatusFail, label+"соединение оборвалось между файлами"
	case OutcomeNoAnswer:
		r.Status, r.Summary = wire.StatusFail, label+"нет ответа"
	case OutcomeTimeout:
		r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("%sза %d с дошло только %d Б из %d", label, int(s.Total.Seconds()), s.Body, s.Expected)
	case OutcomeNoAsset:
		r.Status, r.Summary = wire.StatusUnknown, label+"проверочный файл недоступен"
	case OutcomeTooBig:
		r.Status, r.Summary = wire.StatusUnknown, label+"проверочный файл вырос больше предела трафика, не скачиваю"
	default:
		r.Status, r.Summary = wire.StatusUnknown, label+"проверка не закончена"
	}
	switch {
	case s == last:
	case last.OK():
		r.Status, r.Summary = wire.StatusWarn, r.Summary+", со второй попытки дошло"
	default: // the second attempt was stopped or had nothing to download
		r.Status, r.Summary = wire.StatusWarn, r.Summary+", повторить не удалось"
	}
	return softV6noAnswer(a, r)
}

func softV6noAnswer(a Attempt, r engine.Result) engine.Result {
	if a.last().Outcome == OutcomeNoAnswer {
		return softV6(a.Pick, r)
	}
	return r
}

func (d eofData) all() []Attempt { return slices.Concat(d.H2, d.H1) }

// failed lists what is surely broken, system addresses first.
func (d eofData) failed() []Attempt {
	var out []Attempt
	for _, sys := range []bool{true, false} {
		for _, a := range d.all() {
			if s := stateOf(a); a.System == sys && (s == Broken || s == Silent) && (a.Addr.Is4() || a.last().Outcome != OutcomeNoAnswer) {
				out = append(out, a)
			}
		}
	}
	return out
}

type controlData struct {
	Chat   Attempt  // other name, same address and protocol
	FBuddy *Attempt // other name, other address
	Ours   network.VolumeState
	Alive  bool // anything outside the preview host answered
}

func control() engine.Check {
	s := spec("prev.control", "Другие имена на том же пути", seriesLimit+3*time.Second, targets.Chat, targets.FBuddy, targets.DiagCom)
	s.Needs, s.Alone, s.Traffic = []string{"prev.eof"}, true, 4*seriesBytes+128<<10
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		d, _ := engine.Dep[eofData](env, "prev.eof")
		failed := d.failed()
		if len(failed) == 0 {
			return engine.Skip("Не понадобилась: обрыва нет")
		}
		bad := failed[0]
		var (
			data  controlData
			wg    engine.Group
			parts = make([]engine.Result, 3)
			o     = seriesOptions{http1: bad.last().Proto == "http/1.1"}
		)
		wg.Go(func() {
			data.Chat = twice(ctx, env.Net, targets.Get(targets.Chat).Host, Pick{Addr: bad.Addr, Pool: bad.Pool}, o)
			parts[0] = seriesResult(data.Chat)
			parts[0].Target, parts[0].Summary = targets.Chat, "ChatSpace на том же адресе, "+parts[0].Summary
		})
		wg.Go(func() {
			parts[1] = engine.Skip("FBuddy: адрес не найден")
			if a, err := env.Net.Resolve(ctx, "ip4", targets.Get(targets.FBuddy).Host); err == nil && len(a) > 0 {
				f := twice(ctx, env.Net, targets.Get(targets.FBuddy).Host, Pick{Addr: a[0], Pool: targets.PoolOf(a[0]), System: true}, o)
				data.FBuddy = &f
				parts[1] = seriesResult(f)
				parts[1].Summary = "FBuddy, " + parts[1].Summary
			}
			parts[1].Target = targets.FBuddy
		})
		wg.Go(func() {
			t, path := targets.Get(targets.DiagCom), targets.PathBlock
			st, f := network.Volume(ctx, env.Net, t.Host, path)
			if st == network.VolumeUnknown {
				t, path = targets.Get(targets.Hub), targets.PathOG
				st, f = network.Volume(ctx, env.Net, t.Host, path)
			}
			data.Ours = st
			parts[2] = network.FetchResult(t, f)
			parts[2].Summary = "64 КБ с нашего сервера. " + parts[2].Summary
		})
		wg.Wait()
		data.Alive = data.Ours != network.VolumeUnknown || data.Chat.last().Outcome != OutcomeNoAnswer || data.FBuddy != nil && data.FBuddy.last().Outcome != OutcomeNoAnswer
		return engine.FromParts(parts, data)
	}}
}

// matrix tries the preview name on addresses that serve ChatSpace: it shows
// whether another pool would have carried the same file.
func matrix() engine.Check {
	s := spec("prev.matrix", "Превью через другой набор адресов", 14*time.Second, targets.Previews)
	s.Needs, s.Alone, s.Traffic = []string{"prev.eof"}, true, 200<<10
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		d, _ := engine.Dep[dnsData](env, "prev.dns")
		e, _ := engine.Dep[eofData](env, "prev.eof")
		if len(e.failed()) == 0 {
			return engine.Skip("Не понадобилась: обрыва нет")
		}
		var try *Pick
		for _, a := range byPool(d.Chat, nil, true) {
			p := Pick{Addr: a, Pool: targets.PoolOf(a)}
			if !slices.ContainsFunc(e.H2, func(x Attempt) bool { return x.Pool == p.Pool }) {
				try = &p
				break
			}
		}
		if try == nil {
			return engine.Skip("Другого набора адресов не нашлось")
		}
		s := download(ctx, env.Net, host.Host, try.Addr, seriesOptions{})
		r := seriesResult(Attempt{*try, []*Series{s}})
		r.Data = s
		return r
	}}
}
