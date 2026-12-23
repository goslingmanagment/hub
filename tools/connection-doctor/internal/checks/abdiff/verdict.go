package abdiff

import (
	"fmt"
	"slices"
	"strings"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/previews"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// Health of one thing in one step.
type Health int

const (
	Unknown Health = iota
	Good
	Bad
)

// Side is one step of the comparison.
type Side struct {
	VPN      bool // traffic leaves through a VPN; an adapter that carries nothing does not count
	Hub      Health
	Ailing   bool // Hub answered, but with an error of its own
	Previews Health
	Split    bool   // with the VPN on, Hub and the sites leave through different adapters
	State    string // adapters, routes and exit address
}

// hubHealth is about the way to Hub. A server that answers with an error has been
// reached, and a VPN has nothing to do with it.
func hubHealth(done []engine.Done) (h Health, ailing bool) {
	switch network.Verdicts(done)[0].Code {
	case "healthy":
		return Good, false
	case "api_5xx":
		return Good, true
	case "local_filter", "all_down", "dns_ru", "name_ru", "ip_or_route", "big_packets_or_zapret", "volume_cut":
		return Bad, false
	}
	if network.HubAnswers(done) == network.No {
		return Bad, false
	}
	return Unknown, false // a part of the probes failed: too little to blame anybody
}

func sideOf(done []engine.Done) Side {
	s := Side{VPN: network.VPNOn(done)}
	s.Hub, s.Ailing = hubHealth(done)
	switch p := previews.Verdicts(done); {
	case previews.IsCut(p) && p[0].Status == wire.StatusFail:
		s.Previews = Bad
	case previews.Whole(p):
		s.Previews = Good
	}
	var key []string
	for _, a := range network.Adapters(done) {
		key = append(key, a.Label())
	}
	slices.Sort(key)
	routes := network.RoutesOf(done)
	hub, known := routes[targets.Hub]
	for _, id := range network.RouteTargets {
		if r, ok := routes[id]; ok {
			key = append(key, string(id)+"="+r.Adapter.Label())
			s.Split = s.Split || known && r.Adapter.VPN != hub.Adapter.VPN
		}
	}
	s.State = strings.Join(append(key, network.ExitIP(done).String()), "|")
	return s
}

// Judge compares the steps. The order in which the VPN was switched does not
// matter. lost: Hub dropped during the two minutes after the second step.
func Judge(a, b Side, lost bool) []engine.Verdict {
	out := judge(a, b, lost)
	if a.Ailing || b.Ailing {
		out = append(out, engine.NewVerdict("hub_error_during_test", wire.StatusWarn, "Hub отвечал ошибкой во время сравнения", "Это сбой на сервере, а не в сети. VPN здесь ни при чём", "net.api"))
	}
	return out
}

func judge(a, b Side, lost bool) []engine.Verdict {
	if a.State == b.State {
		return []engine.Verdict{engine.NewVerdict("vpn_not_seen", wire.StatusWarn, "VPN не заметен", "Между шагами не изменились ни адаптеры, ни маршруты, ни внешний адрес", "net.adapters", "net.route")}
	}
	if lost {
		b.Hub = Bad
	}
	if a.VPN == b.VPN {
		return []engine.Verdict{notSwitched(a, b)}
	}
	on, off := b, a
	if a.VPN {
		on, off = a, b
	}
	hubBreaks, hubFixed := on.Hub == Bad && off.Hub == Good, on.Hub == Good && off.Hub == Bad
	prevBreaks, prevFixed := on.Previews == Bad && off.Previews == Good, on.Previews == Good && off.Previews == Bad
	late := ""
	if lost && on == b {
		late = " Связь пропала не сразу, а в течение двух минут"
	}

	var out []engine.Verdict
	if hubBreaks && prevFixed {
		out = append(out, engine.NewVerdict("vpn_tradeoff", wire.StatusFail, "VPN чинит превью, но ломает Hub", "Без VPN обрываются превью, с VPN пропадает связь с Hub."+late, "net.http", "prev.eof"))
	}
	if hubBreaks {
		out = append(out, engine.NewVerdict("vpn_breaks_hub", wire.StatusFail, "С VPN пропадает Hub", "Без VPN связь с Hub в порядке."+late, "net.http", "net.tls.big", "net.route"))
	}
	if hubFixed {
		out = append(out, engine.NewVerdict("vpn_fixes_hub", wire.StatusWarn, "Hub работает только с VPN", "Без VPN связи с Hub нет", "net.http", "net.route"))
	}
	if prevBreaks {
		out = append(out, engine.NewVerdict("vpn_breaks_previews", wire.StatusFail, "С VPN обрываются превью", "Без VPN они грузятся до конца", "prev.eof", "prev.route"))
	}
	if prevFixed {
		out = append(out, engine.NewVerdict("vpn_fixes_previews", wire.StatusWarn, "Превью грузятся только с VPN", "Без VPN они обрываются", "prev.eof", "prev.route"))
	}
	if len(out) == 0 {
		var both []string
		if on.Hub == Bad && off.Hub == Bad {
			both = append(both, "связь с Hub")
		}
		if on.Previews == Bad && off.Previews == Bad {
			both = append(both, "загрузка превью")
		}
		switch {
		case len(both) > 0:
			out = append(out, engine.NewVerdict("both_bad", wire.StatusFail, "VPN ничего не меняет", fmt.Sprintf("И с VPN, и без него не работает %s", strings.Join(both, " и ")), "net.http", "prev.eof"))
		case on.Hub == Unknown || off.Hub == Unknown:
			out = append(out, engine.NewVerdict("vpn_unknown", wire.StatusUnknown, "Сравнить не удалось", "Одна из проверок Hub не закончилась", "net.http"))
		case on.Previews == Unknown || off.Previews == Unknown:
			out = append(out, engine.NewVerdict("vpn_previews_unknown", wire.StatusUnknown, "Hub работает и с VPN, и без него, а превью сравнить не удалось", "Загрузка превью не проверена "+unknownSide(on, off), "net.http", "prev.eof"))
		default:
			out = append(out, engine.NewVerdict("vpn_ok", wire.StatusOK, "VPN не мешает", "Hub и превью доступны и с VPN, и без него", "net.http", "prev.eof"))
		}
	}
	if on.Split {
		status := wire.StatusOK
		if out[0].Status != wire.StatusOK {
			status = wire.StatusWarn
		}
		out = append(out, engine.NewVerdict("vpn_split_route", status, "Через VPN идёт только часть сайтов", "Hub и площадки выходят в интернет через разные адаптеры", "net.route"))
	}
	return out
}

func unknownSide(on, off Side) string {
	switch {
	case on.Previews != Unknown:
		return "без VPN"
	case off.Previews != Unknown:
		return "с VPN"
	}
	return "ни с VPN, ни без него"
}

// notSwitched: the network is another one now, but not because the VPN came up or
// went away. Whatever changed, the VPN gets neither blame nor thanks.
func notSwitched(a, b Side) engine.Verdict {
	why := "Ни в одном из шагов трафик не шёл через VPN"
	if a.VPN {
		why = "В обоих шагах трафик шёл через VPN"
	}
	word := map[Health]string{Unknown: "не проверено", Good: "работает", Bad: "не работает"}
	detail := fmt.Sprintf("%s, а сеть за это время изменилась. Связь с Hub: %s, затем %s. Превью: %s, затем %s",
		why, word[a.Hub], word[b.Hub], word[a.Previews], word[b.Previews])
	return engine.NewVerdict("vpn_not_switched", wire.StatusWarn, "Переключение VPN не подтвердилось", detail, "net.route", "net.adapters", "net.http", "prev.eof")
}
