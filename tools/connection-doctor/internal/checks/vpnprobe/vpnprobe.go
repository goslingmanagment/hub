// Package vpnprobe tries our VPN servers from this very computer without touching
// its VPN settings: a tunnel is raised inside the process, used for a minute and
// thrown away. No key and no server address ever enters a report.
package vpnprobe

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

const (
	Suite = "vpnprobe"
	// Traffic of one server and mode, both ways together.
	Traffic = 1 << 20

	pings     = 30
	lossLimit = 1 // lost pings out of thirty that are still normal
	tailLimit = 5 // that many unanswered at the very end mean the tunnel died
)

// ErrNoTicket is what Session answers when nobody gave a code.
var ErrNoTicket = errors.New("no ticket")

// Timing is replaced in tests.
type Timing struct {
	Warmup   time.Duration
	Every    time.Duration
	Patience time.Duration // of one ping
	Transfer time.Duration
}

func DefaultTiming() Timing {
	return Timing{Warmup: 15 * time.Second, Every: time.Second, Patience: 3 * time.Second, Transfer: 20 * time.Second}
}

// Config is everything a run needs from the application.
type Config struct {
	Env    *engine.Env
	Timing Timing
	// Session introduces the ticket to Hub again: the answer says whether this very
	// request came through our VPN, and which servers the ticket opens.
	Session func(context.Context) (*wire.Session, error)
	// Ask requests an hourly key. The answer is wiped here.
	Ask func(ctx context.Context, body []byte) (status int, answer []byte, err error)
	// Progress tells the window what is going on.
	Progress func(string)
	// Allowed says whether an address may be the server. The default is a public one:
	// even a broken Hub must not turn Doctor against the home network.
	Allowed func(netip.Addr) bool

	open opener // replaced in tests
}

func (c *Config) say(text string) {
	if c.Progress != nil {
		c.Progress(text)
	}
}

func public(a netip.Addr) bool {
	return a.IsValid() && a.Is4() && a.IsGlobalUnicast() && !a.IsPrivate()
}

// Underlay is what carries the probe.
type Underlay string

const (
	UnderlayDirect  Underlay = "direct"
	UnderlayForeign Underlay = "foreign_vpn" // somebody else's VPN is on
	UnderlayUnknown Underlay = "unknown"
)

// Facts of one server in one mode.
type Facts struct {
	Node, Mode string
	Trouble    string // why no key was given out; the rest is empty then
	Underlay   Underlay
	Pinged     int // echo requests past the tunnel
	Answered   int
	Handshake  bool
	Refused    bool // "nobody listens on this port"
	Echo       bool // at least one answer inside the tunnel
	Sent, Lost int
	Tail       int // unanswered in a row at the end
	LastReply  time.Duration
	SmallFits  bool
	BigFits    bool
	MTUTested  bool
	Down, Up   Transfer
	DeadAfter  bool // the tunnel did not answer after a broken transfer
	Prod       *Prod
}

// Transfer of 256 KiB inside the tunnel.
type Transfer struct {
	Tried bool
	OK    bool
	Took  time.Duration
}

func (t Transfer) broken() bool { return t.Tried && !t.OK }

// Prod is the health of the real VPN on the same server.
type Prod struct {
	Listening, Fresh bool
	Recent           int64
	Age              time.Duration
}

// Codes of the outcome.
const (
	CodeOK           = "tunnel_ok"
	CodeLossy        = "tunnel_lossy"
	CodeCut          = "cut_after_start"
	CodeHandshake    = "handshake_only"
	CodeMTU          = "tunnel_mtu"
	CodeTiny         = "tunnel_tiny_only"
	CodeNoHandshake  = "no_handshake"
	CodePortClosed   = "port_closed"
	CodeDown         = "endpoint_down"
	CodeInconclusive = "vpn_inconclusive_tunnel_on"
	CodeUnknown      = "vpn_unknown"
	CodeNotInBuild   = "not_in_build"
)

// Judge names the outcome of one probe.
func Judge(f Facts) engine.Verdict {
	name := f.Node + ", " + f.Mode + ": "
	v := func(code, status, title, detail string) engine.Verdict {
		if f.Underlay == UnderlayForeign && status != wire.StatusOK {
			// The fault may belong to the other VPN.
			if status == wire.StatusFail {
				status = wire.StatusWarn
			}
			detail += ". Проба шла через чужой VPN, выключите его и повторите"
		} else if f.Underlay == UnderlayForeign {
			detail += ". Проба шла через чужой VPN"
		}
		return engine.NewVerdict(code, status, name+title, detail, "vpn.probe", "vpn.handshake", "vpn.echo", "vpn.transfer")
	}
	switch {
	case f.Trouble != "":
		return v(CodeUnknown, wire.StatusUnknown, "не проверен", f.Trouble)
	case !f.Handshake && f.Refused:
		return v(CodePortClosed, wire.StatusFail, "порт закрыт", "Сервер на месте, но на нужном порту никто не отвечает. Чинить надо на сервере")
	case !f.Handshake && f.Pinged > 0 && f.Answered == 0:
		return v(CodeDown, wire.StatusFail, "сервер недоступен", "Он не отвечает ни на пинг, ни на рукопожатие VPN")
	case !f.Handshake:
		return v(CodeNoHandshake, wire.StatusFail, "VPN не подключается", "Сервер на месте, а ответа на рукопожатие нет. Так бывает, когда провайдер режет этот протокол")
	case !f.Echo:
		return v(CodeHandshake, wire.StatusFail, "VPN подключается, но не работает", "Рукопожатие прошло, а данные внутри туннеля не идут")
	case f.Tail >= tailLimit:
		return v(CodeCut, wire.StatusFail, "VPN обрывается после начала", fmt.Sprintf("Последний ответ пришёл на %d-й секунде, дальше тишина", int(f.LastReply.Seconds())+1))
	case f.MTUTested && f.SmallFits && !f.BigFits:
		return v(CodeMTU, wire.StatusFail, "большие пакеты не проходят", "Мелкие проходят, а полные теряются. Помогает меньший MTU в настройках VPN")
	case (f.Down.broken() || f.Up.broken()) && f.DeadAfter:
		return v(CodeCut, wire.StatusFail, "VPN обрывается на передаче", "Пинг шёл, но после попытки передать 256 КБ туннель замолчал")
	case f.MTUTested && !f.SmallFits && !f.BigFits && f.Down.OK && f.Up.OK:
		return v(CodeTiny, wire.StatusWarn, "крупные пинги теряются", "Не дошли ни 1000 байт, ни полный пакет, хотя 256 КБ прошли. Вывода о размере пакета нет")
	case f.MTUTested && !f.SmallFits && !f.BigFits:
		return v(CodeTiny, wire.StatusFail, "проходят только мелкие пакеты", "Пинг в 56 байт доходит, а 1000 байт и больше нет. Обычная настройка MTU здесь не поможет")
	case f.Down.broken() || f.Up.broken():
		return v(CodeLossy, wire.StatusFail, "передача внутри VPN не проходит", "Пинг проходит, а 256 КБ целиком не дошли")
	case f.Lost > lossLimit:
		return v(CodeLossy, wire.StatusWarn, "VPN теряет пакеты", fmt.Sprintf("Без ответа %d из %d", f.Lost, f.Sent))
	}
	detail := "Полминуты пинга, большие пакеты и 256 КБ в обе стороны прошли"
	if !f.MTUTested || !f.Down.OK || !f.Up.OK {
		detail = "Полминуты пинга прошли. Большие пакеты или передачу файла измерить не удалось"
	}
	return v(CodeOK, wire.StatusOK, "VPN работает с этого компьютера", detail)
}

const prodStale = 5 * time.Minute

// JudgeProd adds what the server said about the real VPN next to the probe. An idle
// one is only a note: on a server of one person nobody connects for hours.
func JudgeProd(f Facts) (engine.Verdict, bool) {
	name := f.Node + ": "
	switch p := f.Prod; {
	case p == nil:
		return engine.Verdict{}, false
	case p.Age > prodStale:
		return engine.NewVerdict("vpn_prod_unknown", wire.StatusUnknown, name+"состояние рабочего VPN неизвестно", "Сервер давно не обновлял данные о нём", "vpn.prod"), true
	case !p.Listening:
		return engine.NewVerdict("vpn_prod_down", wire.StatusFail, name+"рабочий VPN не запущен", "Проба работает, а рабочий VPN на том же сервере не слушает порт", "vpn.prod"), true
	case !p.Fresh:
		return engine.NewVerdict("vpn_prod_idle", wire.StatusOK, name+"к рабочему VPN давно никто не подключался", "Порт открыт, но свежих рукопожатий нет. Это справка, а не поломка", "vpn.prod"), true
	}
	return engine.Verdict{}, false
}

// report is the common frame of every outcome.
func report(start time.Time, done []engine.Done, vs ...engine.Verdict) engine.Report {
	return engine.Report{
		Suite: Suite, Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual,
		StartedAt: start, EndedAt: time.Now(), Done: done, Verdicts: engine.BySeverity(vs),
	}
}

func spec(typ, group, title string, timeout time.Duration) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: group, Title: title, Privacy: engine.PrivacyVPN, Timeout: timeout, OptIn: true, Alone: true}
}

// single is a report of one row for the outcomes without a probe.
func single(env *engine.Env, r engine.Result, v engine.Verdict) engine.Report {
	start := time.Now()
	check := engine.Func{S: spec("vpn.probe", "vpn", "Проба VPN", 5*time.Second), F: func(context.Context, *engine.Env) engine.Result { return r }}
	return report(start, engine.Run(context.Background(), env, []engine.Check{check}, engine.Options{}), v)
}
