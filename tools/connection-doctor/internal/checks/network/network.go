// Package network answers one question: how far does traffic to Hub get, and
// does it differ from traffic to other sites.
package network

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"connection-doctor/internal/dnsq"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	group   = "network"
	Traffic = 600 << 10
	volume  = 64 << 10
)

// Checks returns the network suite. Order matters only for the report.
func Checks() []engine.Check {
	return []engine.Check{
		adapters(), route(), proxy(), services(), dns(), dohCanary(), dnsIntercept(),
		tcp(), tlsHello("net.tls.small", "Малый пакет приветствия TLS", netx.HandshakeOptions{Curves: netx.SmallHello}),
		tlsHello("net.tls.big", "Большой пакет приветствия TLS", netx.HandshakeOptions{Curves: netx.BigHello}),
		issuer(), neutral(), direct(), httpLight(), api(), out3k(), mtu(), hops(), controls(), in64k(),
	}
}

func spec(typ, title string, timeout time.Duration, t ...targets.ID) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: group, Title: title, Privacy: engine.PrivacyNet, Timeout: timeout, Targets: t}
}

func osSpec(typ, title string, t ...targets.ID) engine.Spec {
	s := spec(typ, title, 5*time.Second, t...)
	s.Privacy = engine.PrivacyOS
	return s
}

// --- Computer ---

func adapters() engine.Check {
	return engine.Func{S: osSpec("net.adapters", "Сетевые адаптеры"), F: func(_ context.Context, env *engine.Env) engine.Result {
		list, err := env.Platform.Adapters()
		if err != nil {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Система не дала список адаптеров"}
		}
		if len(list) == 0 {
			return engine.Result{Status: wire.StatusFail, Summary: "Нет подключённых адаптеров", Data: list}
		}
		var parts []engine.Result
		for _, a := range list {
			f := []engine.Field{
				engine.Text("driver", "Адаптер", a.Driver), engine.Text("type", "Тип", a.Type.Title()),
				engine.Bool("vpn", "Похож на VPN", a.VPN), engine.Number("mtu", "MTU", int64(a.MTU)),
				engine.Bool("ipv4", "IPv4", a.V4), engine.Bool("ipv6", "IPv6", a.V6),
			}
			if len(a.DNS) > 0 {
				f = append(f, engine.IPs("dns", "DNS", a.DNS))
			}
			parts = append(parts, engine.Result{Status: wire.StatusInfo, Summary: a.Label(), Fields: f})
		}
		return engine.FromParts(parts, list)
	}}
}

func joinAddrs(in []netip.Addr) string {
	s := make([]string, len(in))
	for i, a := range in {
		s[i] = a.String()
	}
	return strings.Join(s, ", ")
}

// RouteTargets are the sites whose way out is compared.
var RouteTargets = []targets.ID{targets.Hub, targets.Chat, targets.Previews, targets.Fansly, targets.ContentOps}

// Routes maps a target to the adapter its traffic takes.
type Routes map[targets.ID]platform.Route

func route() engine.Check {
	return engine.Func{S: osSpec("net.route", "Через какой адаптер", RouteTargets...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		data := Routes{}
		var mu sync.Mutex
		parts := engine.Each(RouteTargets, func(t targets.Target) engine.Result {
			r := engine.Result{Target: t.ID, Status: wire.StatusUnknown, Summary: t.Title + ": адрес не найден"}
			addrs, err := env.Net.Resolve(ctx, "ip4", t.Host)
			if err != nil || len(addrs) == 0 {
				return r
			}
			way, err := env.Platform.Route(addrs[0])
			if err != nil {
				r.Summary = t.Title + ": система не назвала адаптер"
				return r
			}
			mu.Lock()
			data[t.ID] = way
			mu.Unlock()
			return engine.Result{Target: t.ID, Status: wire.StatusInfo, Summary: t.Title + ": " + way.Adapter.Label(), Fields: []engine.Field{
				engine.Text("adapter", "Адаптер", way.Adapter.Driver), engine.Text("type", "Тип", way.Adapter.Type.Title()),
				engine.Bool("vpn", "Похож на VPN", way.Adapter.VPN), engine.Bool("gateway", "Через роутер", way.Gateway),
			}}
		})
		return engine.FromParts(parts, data)
	}}
}

func proxy() engine.Check {
	return engine.Func{S: osSpec("net.proxy", "Системный прокси"), F: func(_ context.Context, env *engine.Env) engine.Result {
		p, err := env.Platform.Proxy()
		if err != nil {
			return engine.Skip("Система не сообщает настройки прокси")
		}
		r := engine.Result{Status: wire.StatusOK, Summary: "Выключен", Data: p, Fields: []engine.Field{
			engine.Bool("enabled", "Включён", p.Enabled), engine.Bool("auto", "Автоопределение", p.Auto), engine.Bool("pac", "Скрипт настройки", p.PAC),
		}}
		if p.PAC {
			r.Status, r.Summary = wire.StatusInfo, "Настроен скриптом"
		}
		if p.Enabled {
			r.Status, r.Summary = wire.StatusInfo, "Включён: "+p.HostClass
			r.Fields = append(r.Fields, engine.Text("host", "Где прокси", p.HostClass))
		}
		return r
	}}
}

func services() engine.Check {
	s := osSpec("net.services", "Программы обхода блокировок")
	s.Platform = []string{"windows"}
	return engine.Func{S: s, F: func(_ context.Context, env *engine.Env) engine.Result {
		list, err := env.Platform.Services()
		if err != nil {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Система не дала состояние служб"}
		}
		r := engine.Result{Status: wire.StatusOK, Summary: "Не найдены"}
		var running []string
		for _, sv := range list {
			r.Fields = append(r.Fields, engine.Text(serviceKey(sv.Name), sv.Name, serviceState[sv.State]))
			if sv.State == "running" {
				running = append(running, sv.Name)
			}
		}
		if len(running) > 0 {
			r.Status, r.Summary = wire.StatusWarn, "Работают: "+strings.Join(running, ", ")
		}
		r.Data = running
		return r
	}}
}

var serviceState = map[string]string{"running": "работает", "stopped": "остановлена", "absent": "нет", "unknown": "неизвестно"}

func serviceKey(name string) string {
	return strings.ToLower(strings.ReplaceAll(name, ".", "_"))
}

// --- DNS ---

type NameDNS struct {
	V4, V6 []netip.Addr
	Class  string
	// Match compares IPv4 with the expected address; nil when that is unknown.
	Match *bool
}

type DNSData map[targets.ID]NameDNS

var ours = []targets.ID{targets.Hub, targets.DiagCom, targets.DiagAgency}

func dns() engine.Check {
	return engine.Func{S: spec("net.dns", "Адреса наших имён", 8*time.Second, ours...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		data := DNSData{}
		var mu sync.Mutex
		parts := engine.Each(ours, func(t targets.Target) engine.Result {
			var n NameDNS
			v4, err := env.Net.Resolve(ctx, "ip4", t.Host)
			n.V4, n.Class = v4, netx.Classify(err)
			n.V6, _ = env.Net.Resolve(ctx, "ip6", t.Host)
			r := engine.Result{Target: t.ID, Status: wire.StatusOK, Summary: t.Title + ": " + joinAddrs(n.V4)}
			if env.Edge.IsValid() && len(n.V4) > 0 {
				ok := slices.Contains(n.V4, env.Edge)
				n.Match = &ok
			}
			switch {
			case len(n.V4) == 0:
				r = engine.Fail(t.Title+": имя не находится", err, netx.StageDNS)
				r.Target = t.ID
			case n.Match != nil && !*n.Match:
				r.Status, r.Summary = wire.StatusFail, t.Title+": чужой адрес "+joinAddrs(n.V4)
			}
			if len(n.V4) > 0 {
				r.Fields = append(r.Fields, engine.IPs("ipv4", "IPv4", n.V4))
			}
			if len(n.V6) > 0 {
				r.Fields = append(r.Fields, engine.IPs("ipv6", "IPv6", n.V6))
			}
			if n.Match != nil {
				r.Fields = append(r.Fields, engine.Bool("expected", "Адрес ожидаемый", *n.Match))
			}
			mu.Lock()
			data[t.ID] = n
			mu.Unlock()
			return r
		})
		return engine.FromParts(parts, data)
	}}
}

func dohCanary() engine.Check {
	return engine.Func{S: spec("dns.doh_canary", "DNS браузера", 8*time.Second, targets.DoHCanary, targets.MozillaDoH), F: func(ctx context.Context, env *engine.Env) engine.Result {
		addrs, err := env.Net.Resolve(ctx, "ip4", targets.Get(targets.DoHCanary).Host)
		asksOff := len(addrs) == 0 && (err == nil || netx.Classify(err) == netx.ClassDNS)
		h := env.Net.Handshake(ctx, targets.Get(targets.MozillaDoH).Host, netx.HandshakeOptions{})
		r := engine.Result{Status: wire.StatusInfo, Target: targets.MozillaDoH, Fields: []engine.Field{
			engine.Bool("network_disables", "Сеть просит выключить DNS Firefox", asksOff),
			engine.Bool("doh_reachable", "Сервер DNS Firefox отвечает", h.OK()),
		}}
		switch {
		case asksOff:
			r.Summary = "Сеть просит Firefox использовать системный DNS"
		case h.OK():
			r.Summary = "Firefox может использовать свой DNS"
		default:
			r.Summary = "Сервер DNS Firefox не отвечает"
		}
		return r
	}}
}

func dnsIntercept() engine.Check {
	return engine.Func{S: spec("dns.intercept", "Перехват DNS", 4*time.Second, targets.Intercept), F: func(ctx context.Context, env *engine.Env) engine.Result {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		c, err := env.Net.Dial(ctx, "udp", netip.AddrPortFrom(netip.MustParseAddr(targets.InterceptDNS), 53))
		if err != nil {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Запрос не отправлен", Data: false}
		}
		defer c.Close()
		_, err = dnsq.Exchange(ctx, c, targets.Get(targets.Hub).Host, dnsmessage.TypeA)
		hit := err == nil
		r := engine.Result{Status: wire.StatusOK, Summary: "Не замечен", Data: hit, Fields: []engine.Field{engine.Bool("intercepted", "Ответил адрес без сервера", hit)}}
		if hit {
			r.Status, r.Summary = wire.StatusInfo, "На запросы DNS отвечает кто-то по дороге"
		}
		return r
	}}
}

// --- Connections ---

// Reach is the outcome per target: true when it answered.
type Reach map[targets.ID]Probe

type Probe struct {
	OK    bool
	Class string
	Stage string
}

func tcp() engine.Check {
	return engine.Func{S: spec("net.tcp", "Соединение TCP", 12*time.Second, ours...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		data := Reach{}
		var mu sync.Mutex
		parts := engine.Each(ours, func(t targets.Target) engine.Result {
			const tries = 3
			var (
				ok   int
				best time.Duration
				last error
				info platform.TCPInfo
				ierr = platform.ErrUnsupported
			)
			for range tries {
				cctx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
				start := time.Now()
				c, _, err := env.Net.DialHost(cctx, t.Host)
				took := time.Since(start)
				cancel()
				if err != nil {
					last = err
					if netx.StageOf(err, "") == netx.StageDNS {
						break
					}
					continue
				}
				ok++
				if best == 0 || took < best {
					best = took
				}
				info, ierr = env.Platform.TCPInfo(c.Conn)
				c.Close()
			}
			p := Probe{OK: ok > 0}
			r := engine.Result{Target: t.ID, Status: wire.StatusOK, Summary: fmt.Sprintf("%s: %d из %d, %d мс", t.Title, ok, tries, best.Milliseconds())}
			switch {
			case ok == 0:
				r = engine.Fail(t.Title+": нет соединения", last, netx.StageConnect)
				r.Target = t.ID
				p.Class, p.Stage = r.Err.Class, r.Err.Stage
			case ok < tries:
				r.Status = wire.StatusWarn
			}
			r.Fields = append(r.Fields, engine.Number("ok", "Успешно", int64(ok)), engine.Number("tries", "Попыток", tries))
			if ok > 0 {
				r.Fields = append(r.Fields, engine.Millis("connect", "Лучшее время", best))
			}
			if ok > 0 && ierr == nil {
				r.Fields = append(r.Fields, tcpFields(info)...)
			}
			mu.Lock()
			data[t.ID] = p
			mu.Unlock()
			return r
		})
		return engine.FromParts(parts, data)
	}}
}

func tcpFields(i platform.TCPInfo) []engine.Field {
	f := []engine.Field{engine.Number("mss", "MSS", int64(i.MSS)), engine.Millis("rtt", "RTT", i.RTT), engine.Bytes("retrans", "Повторено", i.BytesRetransmit)}
	if i.SynRetrans >= 0 {
		f = append(f, engine.Number("syn_retrans", "Повторов SYN", int64(i.SynRetrans)))
	}
	return f
}

func tlsHello(typ, title string, o netx.HandshakeOptions) engine.Check {
	return engine.Func{S: spec(typ, title, 10*time.Second, ours...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		data := Reach{}
		var mu sync.Mutex
		parts := engine.Each(ours, func(t targets.Target) engine.Result {
			h := handshake(ctx, env, t.Host, o)
			mu.Lock()
			data[t.ID] = Probe{OK: h.OK() || h.Alert, Class: h.Class, Stage: h.Stage}
			mu.Unlock()
			return handshakeResult(t, h)
		})
		return engine.FromParts(parts, data)
	}}
}

// handshake gives one attempt 4 s and repeats a failed one once.
func handshake(ctx context.Context, env *engine.Env, host string, o netx.HandshakeOptions) *netx.Handshake {
	var h *netx.Handshake
	for range 2 {
		cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		h = env.Net.Handshake(cctx, host, o)
		cancel()
		if h.OK() || h.Alert || h.Stage == netx.StageDNS {
			break
		}
	}
	return h
}

func handshakeResult(t targets.Target, h *netx.Handshake) engine.Result {
	if !h.OK() && !h.Alert {
		r := engine.Fail(t.Title+": нет ответа", h.Err, netx.StageTLS)
		r.Target = t.ID
		if h.HelloSize > 0 {
			r.Fields = append(r.Fields, engine.Bytes("hello", "Размер приветствия", h.HelloSize))
		}
		return r
	}
	return engine.Result{Target: t.ID, Status: wire.StatusOK, Summary: fmt.Sprintf("%s: %d мс", t.Title, h.TLS.Milliseconds()), Fields: []engine.Field{
		engine.Bytes("hello", "Размер приветствия", h.HelloSize), engine.Millis("tcp", "TCP", h.TCP), engine.Millis("tls", "TLS", h.TLS), engine.Text("version", "Версия", h.Version),
	}}
}

type IssuerData struct {
	Known     bool
	Org       string
	Inspected bool
}

func issuer() engine.Check {
	return engine.Func{S: spec("net.tls.issuer", "Кто выдал сертификат", 6*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		h := env.Net.Handshake(ctx, targets.Get(targets.Hub).Host, netx.HandshakeOptions{Inspect: true})
		if !h.OK() {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Сертификат не получен", Data: IssuerData{}}
		}
		d := IssuerData{Known: true, Org: h.IssuerOrg, Inspected: !strings.Contains(h.IssuerOrg, "Let's Encrypt")}
		r := engine.Result{Status: wire.StatusOK, Summary: h.IssuerOrg, Data: d, Fields: []engine.Field{
			engine.Text("issuer", "Издатель", h.IssuerOrg), engine.Bool("trusted", "Система доверяет", h.Trusted),
		}}
		if d.Inspected {
			r.Status, r.Summary = wire.StatusWarn, "HTTPS вскрывает программа на компьютере или в сети: "+h.IssuerOrg
		}
		return r
	}}
}

// hubAddr is the expected address, or what the system resolver says about .ru.
func hubAddr(ctx context.Context, env *engine.Env) (netip.Addr, bool) {
	if env.Edge.IsValid() {
		return env.Edge, true
	}
	a, err := env.Net.Resolve(ctx, "ip4", targets.Get(targets.Hub).Host)
	if err != nil || len(a) == 0 {
		return netip.Addr{}, false
	}
	return a[0], true
}

func neutral() engine.Check {
	return engine.Func{S: spec("net.tls.neutral", "Адрес Hub с чужим именем", 9*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		a, ok := hubAddr(ctx, env)
		if !ok {
			return engine.Skip("Адрес Hub неизвестен")
		}
		h := handshake(ctx, env, targets.NeutralName, netx.HandshakeOptions{Pin: a, Inspect: true})
		up := h.OK() || h.Alert
		r := engine.Result{Status: wire.StatusOK, Summary: "Адрес отвечает", Data: up, Fields: []engine.Field{engine.Bool("answered", "Ответил", up), engine.Bool("alert", "Отказ имени", h.Alert)}}
		if !up {
			f := engine.Fail("Адрес молчит", h.Err, netx.StageTLS)
			f.Data, f.Fields = up, r.Fields
			return f
		}
		return r
	}}
}

func direct() engine.Check {
	return engine.Func{S: spec("net.direct", "Hub мимо DNS", 9*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		if !env.Edge.IsValid() {
			return engine.Skip("Ожидаемый адрес Hub не задан")
		}
		t := targets.Get(targets.Hub)
		h := handshake(ctx, env, t.Host, netx.HandshakeOptions{Pin: env.Edge})
		r := handshakeResult(t, h)
		r.Data = h.OK()
		return r
	}}
}

type HTTPData struct {
	Hub    Probe
	Diag   bool
	ExitIP netip.Addr
	// Offset is server time minus local time, taken from the Date header.
	Offset *time.Duration
}

func httpLight() engine.Check {
	return engine.Func{S: spec("net.http", "Лёгкий запрос", 10*time.Second, ours...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		var (
			data HTTPData
			mu   sync.Mutex
		)
		parts := engine.Each(ours, func(t targets.Target) engine.Result {
			path := targets.PathPing
			if t.ID == targets.Hub {
				path = targets.PathRobots
			}
			f := env.Net.Get(ctx, t.Host, path, netx.FetchOptions{KeepBody: 4 << 10, Idle: 4 * time.Second})
			mu.Lock()
			defer mu.Unlock()
			if t.ID == targets.Hub {
				data.Hub = Probe{OK: f.Reached(), Class: f.Class, Stage: f.Stage}
				data.Offset = DateOffset(f, time.Now())
			} else if f.OK() {
				data.Diag = true
				if ip, ok := PingIP(f.Body); ok {
					data.ExitIP = ip
				}
			}
			return FetchResult(t, f)
		})
		if data.ExitIP.IsValid() {
			for i := range parts {
				if parts[i].Target != targets.Hub && parts[i].Status == wire.StatusOK {
					parts[i].Fields = append(parts[i].Fields, engine.IP("exit_ip", "Внешний адрес", data.ExitIP))
					break
				}
			}
		}
		return engine.FromParts(parts, data)
	}}
}

// DateOffset is server time minus local time according to the Date header.
func DateOffset(f *netx.Fetch, now time.Time) *time.Duration {
	if !f.Reached() {
		return nil
	}
	t, err := http.ParseTime(f.Header.Get("Date"))
	if err != nil {
		return nil
	}
	// The header has whole seconds; the middle of that second is the best guess.
	d := t.Add(500 * time.Millisecond).Add((f.Total - f.TTFB/2)).Sub(now)
	return &d
}

// PingIP reads the address our server saw from the /cg-diag/v1/ping answer.
func PingIP(body []byte) (netip.Addr, bool) {
	var p struct {
		IP string `json:"ip"`
	}
	if json.Unmarshal(body, &p) != nil {
		return netip.Addr{}, false
	}
	a, err := netip.ParseAddr(p.IP)
	return a.Unmap(), err == nil
}

// FetchResult is the common report row of one GET.
func FetchResult(t targets.Target, f *netx.Fetch) engine.Result {
	if f.Err != nil {
		r := engine.Fail(t.Title+": "+failWord(f), f.Err, f.Stage)
		r.Err.Class = f.Class
		r.Target = t.ID
		if f.Reached() {
			r.Fields = append(r.Fields, engine.Number("http", "Код ответа", int64(f.Status)), engine.Bytes("bytes", "Дошло", f.Bytes))
		}
		return r
	}
	r := engine.Result{Target: t.ID, Status: wire.StatusOK, Summary: fmt.Sprintf("%s: %d мс", t.Title, f.Total.Milliseconds()), Fields: []engine.Field{
		engine.Number("http", "Код ответа", int64(f.Status)), engine.Text("proto", "Протокол", f.Proto), engine.Bytes("bytes", "Дошло", f.Bytes),
		engine.Millis("ttfb", "До первого байта", f.TTFB), engine.Millis("total", "Всего", f.Total),
	}}
	if f.Status/100 != 2 {
		r.Status, r.Summary = wire.StatusWarn, fmt.Sprintf("%s: ответ %d", t.Title, f.Status)
		r.Err = &engine.CheckError{Class: netx.ClassHTTP, Stage: netx.StageHeaders, Code: fmt.Sprint(f.Status)}
	}
	return r
}

func failWord(f *netx.Fetch) string {
	switch f.Stage {
	case netx.StageDNS:
		return "имя не находится"
	case netx.StageBody:
		return fmt.Sprintf("оборвалось на %d Б", f.Bytes)
	}
	return "нет ответа"
}

func api() engine.Check {
	return engine.Func{S: spec("net.api", "Состояние Hub", 10*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.Hub)
		f := env.Net.Get(ctx, t.Host, targets.PathHealth, netx.FetchOptions{Idle: 6 * time.Second})
		r := FetchResult(t, f)
		if f.Status >= 500 {
			r.Status = wire.StatusFail
		}
		r.Data = f.Status
		if !f.Reached() {
			r.Data = apiSilent
		}
		return r
	}}
}

// apiSilent stands for a health request without any answer.
const apiSilent = -1

func out3k() engine.Check {
	return engine.Func{S: spec("net.out3k", "3 КБ наружу", 14*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.Hub)
		var f *netx.Fetch
		for range 2 {
			f = env.Net.Get(ctx, t.Host, targets.PathRobots, netx.FetchOptions{Header: http.Header{"X-Cg-Pad": {strings.Repeat("0", 3<<10)}}})
			if f.Reached() || f.Stage != netx.StageHeaders {
				break
			}
		}
		r := FetchResult(t, f)
		if f.Reached() || f.Stage == netx.StageHeaders {
			r.Data = f.Reached() // a failure before the request was sent says nothing about its size
		}
		return r
	}}
}

// VolumeState of a 64 KiB download.
type VolumeState int

const (
	VolumeUnknown VolumeState = iota
	VolumeOK
	VolumeCut  // stopped before 64 KiB on two new connections in a row
	VolumeSlow // bytes kept coming, but 64 KiB did not fit into the time of the check
)

type VolumeData struct {
	Hub, Diag VolumeState
	HubBytes  int64
}

func in64k() engine.Check {
	s := spec("net.in64k", "64 КБ внутрь", 40*time.Second, targets.Hub, targets.DiagCom)
	s.Alone, s.Traffic = true, 4*volume
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		var data VolumeData
		parts := engine.Each([]targets.ID{targets.Hub, targets.DiagCom}, func(t targets.Target) engine.Result {
			path := targets.PathOG
			if t.ID == targets.DiagCom {
				path = targets.PathBlock
			}
			st, f := Volume(ctx, env.Net, t.Host, path)
			if t.ID == targets.Hub {
				data.Hub, data.HubBytes = st, f.Bytes
			} else {
				data.Diag = st
			}
			r := FetchResult(t, f)
			if st == VolumeUnknown && r.Status != wire.StatusFail {
				r.Status, r.Summary = wire.StatusUnknown, t.Title+": проверочный файл недоступен"
			}
			return r
		})
		return engine.FromParts(parts, data)
	}}
}

// Volume downloads at least 64 KiB; a cut must repeat on a second connection.
func Volume(ctx context.Context, n *netx.Stack, host, path string) (VolumeState, *netx.Fetch) {
	var f *netx.Fetch
	for range 2 {
		f = n.Get(ctx, host, path, netx.FetchOptions{})
		switch {
		case f.OK() && f.Bytes >= volume:
			return VolumeOK, f
		case f.Stage == netx.StageBody && f.Bytes < volume && errors.Is(ctx.Err(), context.DeadlineExceeded):
			return VolumeSlow, f
		case f.Stage == netx.StageBody && f.Bytes < volume:
			continue
		}
		return VolumeUnknown, f
	}
	return VolumeCut, f
}

func mtu() engine.Check {
	return engine.Func{S: spec("net.mtu", "Размер пакета", 8*time.Second, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		a, ok := hubAddr(ctx, env)
		if !ok {
			return engine.Skip("Адрес Hub неизвестен")
		}
		r := engine.Result{Status: wire.StatusUnknown, Summary: "Hub не отвечает на пинг: вывода нет"}
		biggest := 0
		for _, size := range []int{1472, 1372, 1252} {
			p, err := env.Platform.PingDF(ctx, a, size)
			if errors.Is(err, platform.ErrUnsupported) {
				return engine.Skip("Система не даёт отправить такой пинг")
			}
			state := "тишина"
			switch {
			case err != nil:
				state = "ошибка"
			case p.Reply:
				state = fmt.Sprintf("прошёл за %d мс", p.RTT.Milliseconds())
				biggest = max(biggest, size)
			case p.TooBig:
				state = "не помещается"
			}
			r.Fields = append(r.Fields, engine.Text(fmt.Sprintf("df%d", size), fmt.Sprintf("%d байт", size+28), state))
		}
		if biggest > 0 {
			r.Status, r.Summary = wire.StatusOK, fmt.Sprintf("Проходят пакеты до %d байт", biggest+28)
			if biggest < 1472 {
				r.Status = wire.StatusInfo
			}
		}
		r.Data = biggest
		return r
	}}
}

const maxHops = 12

// hops lists the routers on the way to Hub. Silent ones are normal: many never
// answer such packets, so this row is only a hint and never a fault.
func hops() engine.Check {
	s := spec("net.hops", "Путь до Hub", 6*time.Second, targets.Hub)
	s.Platform = []string{"windows"}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		a, ok := hubAddr(ctx, env)
		if !ok {
			return engine.Skip("Адрес Hub неизвестен")
		}
		var (
			list [maxHops]platform.Hop
			errs [maxHops]error
			all  engine.Group
		)
		for i := range list {
			all.Go(func() { list[i], errs[i] = env.Platform.Hop(ctx, a, i+1) })
		}
		all.Wait()
		r := engine.Result{Status: wire.StatusInfo}
		seen, arrived := 0, 0
		for i, h := range list {
			if errors.Is(errs[i], platform.ErrUnsupported) {
				return engine.Skip("Система не даёт отправить такой пинг")
			}
			text := "молчит"
			switch class := platform.PathClass(h.Addr); {
			case errs[i] != nil:
				text = "ошибка"
			case !h.Addr.IsValid():
			case h.Arrived:
				text = fmt.Sprintf("Hub, %d мс", h.RTT.Milliseconds())
				arrived = i + 1
			case class != "":
				text = fmt.Sprintf("%s, %d мс", class, h.RTT.Milliseconds())
			default:
				text = fmt.Sprintf("%s, %d мс", h.Addr, h.RTT.Milliseconds())
			}
			if h.Addr.IsValid() {
				seen++
			}
			r.Fields = append(r.Fields, engine.Text(fmt.Sprintf("hop%02d", i+1), fmt.Sprintf("Шаг %d", i+1), text))
			if arrived > 0 {
				break
			}
		}
		switch {
		case arrived > 0:
			r.Summary = fmt.Sprintf("До Hub %d шагов", arrived)
		case seen > 0:
			r.Summary = fmt.Sprintf("Ответили %d из %d узлов, до Hub не дошло", seen, maxHops)
		default:
			r.Status, r.Summary = wire.StatusUnknown, "Узлы по дороге не отвечают на пинг: вывода нет"
		}
		return r
	}}
}

// ControlTargets are other people's sites: only TCP and TLS, never a request.
var ControlTargets = []targets.ID{targets.Chat, targets.Fansly, targets.FBuddy}

func controls() engine.Check {
	return engine.Func{S: spec("net.controls", "Другие сайты", 10*time.Second, ControlTargets...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		data := Reach{}
		var mu sync.Mutex
		parts := engine.Each(ControlTargets, func(t targets.Target) engine.Result {
			h := handshake(ctx, env, t.Host, netx.HandshakeOptions{})
			mu.Lock()
			data[t.ID] = Probe{OK: h.OK() || h.Alert, Class: h.Class, Stage: h.Stage}
			mu.Unlock()
			return handshakeResult(t, h)
		})
		return engine.FromParts(parts, data)
	}}
}
