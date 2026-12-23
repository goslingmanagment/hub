package previews

import (
	"fmt"
	"net/netip"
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
	Once   // failed once, and the repetition did not happen
	Flaky  // failed once, then passed
	Broken // failed twice in a row after the server had answered, or ran out of time with bytes still coming
	Silent // never answered
)

// badness orders the states from good to bad.
func badness(s State) int {
	return slices.Index([]State{Fine, Slow, Untested, Once, Flaky, Silent, Broken}, s)
}

func stateOf(a Attempt) State {
	if len(a.Tries) == 0 {
		return Untested
	}
	last := a.last()
	switch {
	case len(a.Tries) == 2 && last.OK():
		return Flaky
	case last.OK() && last.Total > slowLimit:
		return Slow
	case last.OK():
		return Fine
	case last.Outcome == OutcomeTimeout:
		return Broken
	case len(a.Tries) == 2 && last.Outcome == OutcomeNoAnswer && a.Tries[0].Outcome == OutcomeNoAnswer:
		return Silent
	case len(a.Tries) == 2 && last.Broken():
		return Broken
	case a.Tries[0].Broken():
		return Once
	}
	return Untested
}

// stateWords describes an attempt in a snapshot.
func stateWords(a Attempt) string {
	s := a.last()
	switch stateOf(a) {
	case Fine:
		return "целиком"
	case Slow:
		return "целиком, но медленно"
	case Flaky:
		return "целиком со второй попытки"
	case Broken:
		return fmt.Sprintf("обрыв, дошло %d Б из %d", s.Body, s.Expected)
	case Silent:
		return "нет ответа"
	case Once:
		return "обрыв, повторить не удалось"
	}
	return "не проверен"
}

// AddrFact is what is known about one address.
type AddrFact struct {
	System bool
	V6     bool
	Pool   targets.Pool
	H2, H1 State // H1 is measured once per pool
	Bytes  int64 // where it stopped
	Total  int64
	Late   bool // it did not stop: the time ran out
}

type Facts struct {
	Addrs      []AddrFact
	NotStarted bool  // there were addresses, but no download was started
	V6Only     bool  // the system names IPv6 addresses alone
	SameAddr   State // ChatSpace on the broken address
	FBuddy     State // one more site behind Cloudflare, on an address of its own
	Ours       network.VolumeState
	Alive      bool // the control sites answered
	SplitPath  bool
}

func factsOf(done []engine.Done) Facts {
	var f Facts
	e, ran := engine.Find[eofData](done, "prev.eof")
	d, _ := engine.Find[dnsData](done, "prev.dns")
	f.NotStarted = !ran && len(d.Picks) > 0
	f.V6Only = len(d.System) > 0 && !slices.ContainsFunc(d.System, netip.Addr.Is4)
	late := func(a Attempt) bool { return a.last().Outcome == OutcomeTimeout }
	for _, a := range e.H2 {
		x := AddrFact{System: a.System, V6: a.Addr.Is6(), Pool: a.Pool, H2: stateOf(a), Bytes: a.last().Body, Total: a.last().Expected, Late: late(a)}
		for _, h := range e.H1 {
			if h.Pool == a.Pool {
				x.H1 = stateOf(h)
				if x.H2 == Fine && h.Addr == a.Addr {
					x.Bytes, x.Total, x.Late = h.last().Body, h.last().Expected, late(h)
				}
			}
		}
		f.Addrs = append(f.Addrs, x)
	}
	if c, ok := engine.Find[controlData](done, "prev.control"); ok {
		f.Ours, f.Alive, f.SameAddr = c.Ours, c.Alive, stateOf(c.Chat)
		if c.FBuddy != nil {
			f.FBuddy = stateOf(*c.FBuddy)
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
		return slices.Contains([]string{"preview_cut", "preview_h2_only", "cloudflare_cut", "downloads_cut", "preview_blocked", "preview_unstable"}, v.Code)
	})
}

// Whole tells whether the suite has seen previews arrive to the last byte everywhere.
// "Not checked" is not that.
func Whole(vs []engine.Verdict) bool {
	return len(vs) > 0 && !IsCut(vs) && vs[0].Status != wire.StatusUnknown
}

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

	complete := func(s State) bool { return s == Fine || s == Slow }
	lost := func(s State) bool { return s == Broken || s == Silent }

	var out []engine.Verdict
	add := func(code, status, title, detail string, checks ...string) {
		out = append(out, engine.NewVerdict(code, status, title, detail, checks...))
	}
	unknown := func(detail string, checks ...string) {
		add("preview_unknown", wire.StatusUnknown, "Превью не проверены", detail, checks...)
	}
	switch {
	case f.NotStarted:
		unknown("Загрузка не запускалась: в это время не было связи или проверку остановили", "prev.eof")
	case len(addrs) == 0:
		unknown("Адрес сервера превью не найден", "prev.dns")
	case all(addrs, silent) && !f.Alive:
		unknown("Не отвечают и другие сайты: похоже, нет сети", "prev.eof", "prev.control")
	case len(system) == 0:
		// The browser takes the address from the system, or asks the resolver of its own.
		why := "Система не находит адрес сервера превью"
		if f.V6Only {
			why = "Система даёт только адреса IPv6, а они не отвечают"
		}
		if slices.ContainsFunc(addrs, bad) {
			add("preview_cut", wire.StatusFail, "Превью обрываются", why+", а на запасном адресе обрыв. "+cutText(addrs, bad), "prev.dns", "prev.eof")
		} else {
			unknown(why+". На запасном адресе из другого DNS обрыва не видно", "prev.dns", "prev.eof")
		}
	case all(addrs, silent), all(system, silent):
		add("preview_blocked", wire.StatusFail, "Сервер превью недоступен", "До него не проходит даже начало соединения, а другие сайты отвечают", "prev.tcp", "prev.tls.small", "prev.eof")
	case slices.ContainsFunc(system, bad) && lost(f.SameAddr) && !complete(f.FBuddy) && (f.Ours == network.VolumeCut || f.Ours == network.VolumeSlow):
		add("downloads_cut", wire.StatusFail, "Обрываются любые большие загрузки", "Не доходят ни превью, ни ChatSpace, ни файл с нашего сервера. Дело в сети, а не в сервере превью", "prev.eof", "prev.control")
	case slices.ContainsFunc(system, bad) && f.SameAddr == Broken && f.Ours == network.VolumeOK:
		add("cloudflare_cut", wire.StatusFail, "Рвётся загрузка с Cloudflare", "На том же адресе обрывается и ChatSpace, а с нашего сервера 64 КБ доходят", "prev.eof", "prev.control")
	case slices.ContainsFunc(system, bad) && !slices.ContainsFunc(system, func(a AddrFact) bool { return bad(a) && (a.H2 != Broken || a.H1 != Fine) }):
		add("preview_h2_only", wire.StatusFail, "Превью обрываются по HTTP/2", cutText(system, bad)+". По HTTP/1.1 доходят целиком", "prev.eof")
	case slices.ContainsFunc(system, bad):
		add("preview_cut", wire.StatusFail, "Превью обрываются", cutText(system, bad), "prev.eof")
	case slices.ContainsFunc(addrs, bad):
		now := "Адреса системы сейчас целы"
		if slices.ContainsFunc(system, func(a AddrFact) bool { return a.H2 == Untested || a.H2 == Once }) {
			now = "Адреса системы проверить не удалось"
		}
		add("preview_unstable", wire.StatusFail, "Превью то грузятся, то нет", now+", но на запасных адресах обрыв. "+cutText(addrs, bad), "prev.eof", "prev.dns")
	case slices.ContainsFunc(addrs, is(Flaky)):
		add("preview_unstable", wire.StatusWarn, "Превью то грузятся, то нет", "Первая загрузка оборвалась, вторая дошла целиком", "prev.eof")
	case slices.ContainsFunc(addrs, is(Once)):
		unknown("Загрузка оборвалась, а повторить её не удалось", "prev.eof")
	case slices.ContainsFunc(system, func(a AddrFact) bool { return a.H2 == Untested }):
		unknown("Проверочные файлы недоступны или изменились", "prev.eof")
	case slices.ContainsFunc(addrs, is(Slow)):
		add("preview_slow", wire.StatusWarn, "Превью грузятся медленно", "Файлы дошли целиком, но 77 КБ шли дольше 8 секунд", "prev.eof")
	case slices.ContainsFunc(addrs, is(Untested)):
		unknown("Адреса системы отдают файлы целиком, но запасной адрес или HTTP/1.1 проверить не удалось", "prev.eof")
	default:
		add("preview_ok", wire.StatusOK, "Превью грузятся до конца", "Все проверенные адреса отдали файлы до последнего байта", "prev.eof")
	}
	broken := IsCut(out)
	switch {
	case !broken || !complete(f.SameAddr):
	case lost(f.FBuddy):
		add("cloudflare_mostly_cut", wire.StatusFail, "Рвётся большая часть Cloudflare, ChatSpace — исключение", "FBuddy на своём адресе тоже обрывается, а ChatSpace на адресе превью доходит целиком", "prev.control")
	case complete(f.FBuddy):
		add("preview_sni_keyed", wire.StatusFail, "Дело в имени сервера превью", "ChatSpace на том же адресе доходит целиком, FBuddy на своём тоже", "prev.control")
	default:
		add("preview_sni_keyed", wire.StatusFail, "Дело в имени сервера превью", "ChatSpace на том же адресе доходит целиком. Другой сайт за Cloudflare проверить не удалось", "prev.control")
	}
	if broken && f.SplitPath {
		add("preview_split_path", wire.StatusWarn, "Превью идут другим путём", "Адреса превью и Hub выходят в интернет через разные страны или адаптеры", "prev.route", "prev.edge")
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
	if w.Late {
		return fmt.Sprintf("За %d секунд доходит только %d КБ из %d", int(seriesLimit.Seconds()), w.Bytes/1000, w.Total/1000)
	}
	return fmt.Sprintf("Доходит %d КБ из %d", w.Bytes/1000, w.Total/1000)
}
