package network

import (
	"cmp"
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// StateChecks are the quick ones that only ask the computer.
func StateChecks() []engine.Check { return []engine.Check{adapters(), route(), proxy()} }

func proxyWord(p platform.Proxy) string {
	switch {
	case p.Enabled:
		return "включён, " + p.HostClass
	case p.PAC:
		return "скрипт настройки"
	}
	return "выключен"
}

// ExitIP is the address our server saw, when it was asked.
func ExitIP(done []engine.Done) netip.Addr {
	h, _ := engine.Find[HTTPData](done, "net.http")
	return h.ExitIP
}

// ClockOffset is the difference with the server clock, when it was measured.
func ClockOffset(done []engine.Done) (time.Duration, bool) {
	h, _ := engine.Find[HTTPData](done, "net.http")
	if h.Offset == nil {
		return 0, false
	}
	return *h.Offset, true
}

// Adapters and RoutesOf expose the raw state for comparisons.
func Adapters(done []engine.Done) []platform.Adapter {
	a, _ := engine.Find[[]platform.Adapter](done, "net.adapters")
	return a
}

func RoutesOf(done []engine.Done) Routes {
	r, _ := engine.Find[Routes](done, "net.route")
	return r
}

// VPNOn tells whether traffic to Hub or a site leaves through a VPN adapter.
func VPNOn(done []engine.Done) bool {
	for _, r := range RoutesOf(done) {
		if r.Adapter.VPN {
			return true
		}
	}
	return false
}

// Snapshot is the state of the computer: adapters, ways out, proxy, exit address.
func Snapshot(id, label string, at time.Time, done []engine.Done) wire.Snapshot {
	s := wire.Snapshot{ID: id, Label: label, TakenAt: wire.Stamp(at)}
	for i, x := range Adapters(done) {
		s.Fields = append(s.Fields, engine.Text(fmt.Sprintf("adapter.%d", i+1), "Адаптер", fmt.Sprintf("%s, MTU %d", x.Label(), x.MTU)))
		if len(x.DNS) > 0 {
			s.Fields = append(s.Fields, engine.IPs(fmt.Sprintf("dns.%d", i+1), "DNS этого адаптера", x.DNS))
		}
	}
	routes := RoutesOf(done)
	for _, id := range RouteTargets {
		if w, ok := routes[id]; ok {
			s.Fields = append(s.Fields, engine.Text("route."+string(id), "Маршрут: "+targets.Get(id).Title, w.Adapter.Label()))
		}
	}
	if p, ok := engine.Find[platform.Proxy](done, "net.proxy"); ok {
		s.Fields = append(s.Fields, engine.Text("proxy", "Прокси", proxyWord(p)))
	}
	if ip := ExitIP(done); ip.IsValid() {
		s.Fields = append(s.Fields, engine.IP("exit_ip", "Внешний адрес", ip))
	}
	return s
}

// Diff lists what changed between two runs, the important part first.
func Diff(a, b []engine.Done) []wire.Change {
	out := []wire.Change{}
	add := func(key, label, before, after string) {
		if before != after {
			out = append(out, wire.Change{Key: key, Label: label, Before: cmp.Or(before, "нет"), After: cmp.Or(after, "нет"), Tone: wire.ToneNeutral})
		}
	}
	id := func(x platform.Adapter) string { return fmt.Sprint(x.Index, x.Driver) }
	before, after := map[string]platform.Adapter{}, map[string]platform.Adapter{}
	for _, x := range Adapters(a) {
		before[id(x)] = x
	}
	for _, x := range Adapters(b) {
		after[id(x)] = x
	}
	for _, k := range slices.Sorted(maps.Keys(after)) {
		if _, ok := before[k]; !ok {
			add("adapter", "Адаптер", "", after[k].Label())
		}
	}
	for _, k := range slices.Sorted(maps.Keys(before)) {
		if _, ok := after[k]; !ok {
			add("adapter", "Адаптер", before[k].Label(), "")
		}
	}
	ra, rb := RoutesOf(a), RoutesOf(b)
	for _, id := range RouteTargets {
		x, okA := ra[id]
		y, okB := rb[id]
		if okA && okB {
			add("route."+string(id), "Маршрут: "+targets.Get(id).Title, x.Adapter.Label(), y.Adapter.Label())
		}
	}
	if x, y := ExitIP(a), ExitIP(b); x.IsValid() && y.IsValid() {
		add("exit_ip", "Внешний адрес", x.String(), y.String())
	}
	pa, okA := engine.Find[platform.Proxy](a, "net.proxy")
	pb, okB := engine.Find[platform.Proxy](b, "net.proxy")
	if okA && okB {
		add("proxy", "Прокси", proxyWord(pa), proxyWord(pb))
	}
	out = append(out, statusChanges(a, b)...)
	for _, k := range slices.Sorted(maps.Keys(after)) {
		if x, y := before[k], after[k]; x.Driver != "" {
			add("dns", "DNS: "+y.Driver, joinAddrs(x.DNS), joinAddrs(y.DNS))
			add("mtu", "MTU: "+y.Driver, fmt.Sprint(x.MTU), fmt.Sprint(y.MTU))
		}
	}
	return out
}

// statusChanges compares measured rows of the same kind, target and address.
func statusChanges(a, b []engine.Done) []wire.Change {
	type row struct{ typ, title, status, text string }
	index := func(done []engine.Done) (map[string]row, []string) {
		m := map[string]row{}
		var order []string
		for _, d := range done {
			parts := d.Result.Parts
			if len(parts) == 0 {
				parts = []engine.Result{d.Result}
			}
			for _, r := range parts {
				k := []string{d.Spec.Type, string(r.Target)}
				for _, f := range r.Fields {
					if f.Key == "address" || f.Key == "protocol" {
						k = append(k, fmt.Sprint(f.Value))
					}
				}
				id := strings.Join(k, "|")
				if _, dup := m[id]; !dup {
					order = append(order, id)
				}
				m[id] = row{d.Spec.Type, d.Spec.Title, r.Status, r.Summary}
			}
		}
		return m, order
	}
	before, _ := index(a)
	after, order := index(b)
	good := func(s string) bool { return s == wire.StatusOK }
	bad := func(s string) bool { return s == wire.StatusFail || s == wire.StatusWarn }
	var out []wire.Change
	for _, k := range order {
		x, ok := before[k]
		y := after[k]
		if !ok || !(good(x.status) && bad(y.status) || bad(x.status) && good(y.status)) {
			continue
		}
		tone := wire.ToneBad
		if good(y.status) {
			tone = wire.ToneGood
		}
		out = append(out, wire.Change{Key: y.typ, Label: y.title, Before: x.text, After: y.text, Tone: tone})
	}
	return out
}
