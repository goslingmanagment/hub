package previews

import (
	"fmt"
	"slices"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// State of one address over one protocol after up to two attempts.
type State int

const (
	Untested State = iota
	Fine
	Slow   // complete, but over eight seconds
	Flaky  // failed once, then passed
	Broken // failed twice in a row after the server had answered
	Silent // never answered
)

func stateOf(a Attempt) State {
	if len(a.Tries) == 0 {
		return Untested
	}
	last := a.last()
	switch {
	case len(a.Tries) == 2 && last.OK():
		return Flaky
	case last.OK() && last.Total > slowLimit, last.Outcome == OutcomeSlow:
		return Slow
	case last.OK():
		return Fine
	case len(a.Tries) == 2 && last.Outcome == OutcomeNoAnswer && a.Tries[0].Outcome == OutcomeNoAnswer:
		return Silent
	case len(a.Tries) == 2 && last.Broken():
		return Broken
	}
	return Untested
}

// AddrFact is what is known about one address.
type AddrFact struct {
	System bool
	V6     bool
	Pool   targets.Pool
	H2, H1 State // H1 is measured once per pool
	Bytes  int64 // where it stopped
	Total  int64
}

type Facts struct {
	Addrs     []AddrFact
	SameAddr  State // ChatSpace on the broken address
	Ours      network.VolumeState
	Alive     bool // the control sites answered
	SplitPath bool
}

func factsOf(done []engine.Done) Facts {
	var f Facts
	e, _ := engine.Find[eofData](done, "prev.eof")
	for _, a := range e.H2 {
		x := AddrFact{System: a.System, V6: a.Addr.Is6(), Pool: a.Pool, H2: stateOf(a), Bytes: a.last().Body, Total: a.last().Expected}
		for _, h := range e.H1 {
			if h.Pool == a.Pool {
				x.H1 = stateOf(h)
				if x.H2 == Fine && h.Addr == a.Addr {
					x.Bytes, x.Total = h.last().Body, h.last().Expected
				}
			}
		}
		f.Addrs = append(f.Addrs, x)
	}
	if c, ok := engine.Find[controlData](done, "prev.control"); ok {
		f.Ours, f.Alive = c.Ours, c.Alive
		switch {
		case c.Chat.OK():
			f.SameAddr = Fine
		case c.Chat.Outcome == OutcomeNoAnswer:
			f.SameAddr = Silent
		case c.Chat.Broken():
			f.SameAddr = Broken
		}
	}
	r, _ := engine.Find[routeData](done, "prev.route")
	ed, _ := engine.Find[edgeData](done, "prev.edge")
	f.SplitPath = r.Split || ed.split()
	return f
}

func Verdicts(done []engine.Done) []engine.Verdict { return Judge(factsOf(done)) }

// IsCut tells whether the verdict means that previews really break off.
func IsCut(vs []engine.Verdict) bool {
	return slices.ContainsFunc(vs, func(v engine.Verdict) bool {
		return slices.Contains([]string{"preview_cut", "preview_h2_only", "cloudflare_cut", "preview_blocked", "preview_unstable"}, v.Code)
	})
}

// Healthy means every address delivered every byte.
func Healthy(vs []engine.Verdict) bool { return len(vs) > 0 && vs[0].Status == wire.StatusOK }

// Judge names the main finding first and then what explains it.
func Judge(f Facts) []engine.Verdict {
	// An IPv6 address nobody can reach does not matter: browsers use IPv4 then.
	addrs := slices.DeleteFunc(slices.Clone(f.Addrs), func(a AddrFact) bool { return a.V6 && a.H2 == Silent })
	is := func(s State) func(AddrFact) bool { return func(a AddrFact) bool { return a.H2 == s || a.H1 == s } }
	system := slices.DeleteFunc(slices.Clone(addrs), func(a AddrFact) bool { return !a.System })
	bad := func(a AddrFact) bool { return is(Broken)(a) || is(Silent)(a) }
	silent := func(a AddrFact) bool { return a.H2 == Silent }
	all := func(l []AddrFact, p func(AddrFact) bool) bool {
		return len(l) > 0 && !slices.ContainsFunc(l, func(a AddrFact) bool { return !p(a) })
	}

	var out []engine.Verdict
	switch {
	case len(addrs) == 0:
		out = append(out, engine.NewVerdict("preview_unknown", wire.StatusUnknown, "Превью не проверены", "Адрес сервера превью не найден", "prev.dns"))
	case all(addrs, silent) && !f.Alive:
		out = append(out, engine.NewVerdict("preview_unknown", wire.StatusUnknown, "Превью не проверены", "Не отвечают и другие сайты: похоже, нет сети", "prev.eof", "prev.control"))
	case all(addrs, silent), all(system, silent):
		out = append(out, engine.NewVerdict("preview_blocked", wire.StatusFail, "Сервер превью недоступен", "До него не проходит даже начало соединения, а другие сайты отвечают", "prev.tcp", "prev.tls.small", "prev.eof"))
	case slices.ContainsFunc(system, bad) && f.SameAddr == Broken && f.Ours == network.VolumeOK:
		out = append(out, engine.NewVerdict("cloudflare_cut", wire.StatusFail, "Рвётся загрузка с Cloudflare", "На том же адресе обрывается и ChatSpace, а с нашего сервера 64 КБ доходят", "prev.eof", "prev.control"))
	case slices.ContainsFunc(system, bad) && !slices.ContainsFunc(system, func(a AddrFact) bool { return bad(a) && (a.H2 != Broken || a.H1 != Fine) }):
		out = append(out, engine.NewVerdict("preview_h2_only", wire.StatusFail, "Превью обрываются по HTTP/2", cutText(system, bad)+". По HTTP/1.1 доходят целиком", "prev.eof"))
	case slices.ContainsFunc(system, bad):
		out = append(out, engine.NewVerdict("preview_cut", wire.StatusFail, "Превью обрываются", cutText(system, bad), "prev.eof"))
	case slices.ContainsFunc(addrs, bad):
		out = append(out, engine.NewVerdict("preview_unstable", wire.StatusFail, "Превью то грузятся, то нет", "Адреса системы сейчас целы, но на запасных адресах обрыв. "+cutText(addrs, bad), "prev.eof", "prev.dns"))
	case slices.ContainsFunc(addrs, is(Flaky)):
		out = append(out, engine.NewVerdict("preview_unstable", wire.StatusWarn, "Превью то грузятся, то нет", "Первая загрузка оборвалась, вторая дошла целиком", "prev.eof"))
	case slices.ContainsFunc(system, func(a AddrFact) bool { return a.H2 == Untested }), !slices.ContainsFunc(addrs, func(a AddrFact) bool { return a.H2 != Untested }):
		out = append(out, engine.NewVerdict("preview_unknown", wire.StatusUnknown, "Превью не проверены", "Проверочные файлы недоступны или изменились", "prev.eof"))
	case slices.ContainsFunc(addrs, is(Slow)):
		out = append(out, engine.NewVerdict("preview_slow", wire.StatusWarn, "Превью грузятся медленно", "Файлы дошли целиком, но 77 КБ шли дольше 8 секунд", "prev.eof"))
	default:
		out = append(out, engine.NewVerdict("preview_ok", wire.StatusOK, "Превью грузятся до конца", "Все проверенные адреса отдали файлы до последнего байта", "prev.eof"))
	}
	broken := IsCut(out)
	if broken && f.SameAddr == Fine {
		out = append(out, engine.NewVerdict("preview_sni_keyed", wire.StatusFail, "Дело в имени сервера превью", "ChatSpace на том же адресе доходит целиком", "prev.control"))
	}
	if broken && f.SplitPath {
		out = append(out, engine.NewVerdict("preview_split_path", wire.StatusWarn, "Превью идут другим путём", "Адреса превью и Hub выходят в интернет через разные страны или адаптеры", "prev.route", "prev.edge"))
	}
	return out
}

// cutText says how much arrived in the worst case.
func cutText(addrs []AddrFact, bad func(AddrFact) bool) string {
	var w AddrFact
	n := 0
	for _, a := range addrs {
		if bad(a) {
			if n == 0 || a.Bytes < w.Bytes {
				w = a
			}
			n++
		}
	}
	return fmt.Sprintf("Доходит %d КБ из %d", w.Bytes/1000, w.Total/1000)
}
