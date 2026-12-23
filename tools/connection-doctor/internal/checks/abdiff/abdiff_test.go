package abdiff

import (
	"context"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

func codes(vs []engine.Verdict) []string {
	var out []string
	for _, v := range vs {
		out = append(out, v.Code)
	}
	return out
}

func TestJudge(t *testing.T) {
	off := func(hub, prev Health) Side { return Side{Hub: hub, Previews: prev, State: "wifi"} }
	on := func(hub, prev Health) Side { return Side{VPN: true, Hub: hub, Previews: prev, State: "vpn"} }
	split := on(Good, Good)
	split.Split = true
	for _, c := range []struct {
		name string
		a, b Side
		lost bool
		want []string
	}{
		{"nothing changed", off(Good, Good), off(Good, Good), false, []string{"vpn_not_seen"}},
		{"all fine", off(Good, Good), on(Good, Good), false, []string{"vpn_ok"}},
		{"hub breaks", off(Good, Good), on(Bad, Good), false, []string{"vpn_breaks_hub"}},
		{"same, switched the other way round", on(Bad, Good), off(Good, Good), false, []string{"vpn_breaks_hub"}},
		{"hub drops a minute later", off(Good, Bad), on(Good, Good), true, []string{"vpn_tradeoff", "vpn_breaks_hub", "vpn_fixes_previews"}},
		{"tradeoff", off(Good, Bad), on(Bad, Good), false, []string{"vpn_tradeoff", "vpn_breaks_hub", "vpn_fixes_previews"}},
		{"hub only with vpn", off(Bad, Good), on(Good, Good), false, []string{"vpn_fixes_hub"}},
		{"previews only with vpn", off(Good, Bad), on(Good, Good), false, []string{"vpn_fixes_previews"}},
		{"previews break", off(Good, Good), on(Good, Bad), false, []string{"vpn_breaks_previews"}},
		{"no help", off(Good, Bad), on(Good, Bad), false, []string{"both_bad"}},
		{"split tunnel", off(Good, Good), split, false, []string{"vpn_ok", "vpn_split_route"}},
		{"unfinished", off(Unknown, Good), on(Good, Good), false, []string{"vpn_unknown"}},
		{"previews unknown on both sides", off(Good, Unknown), on(Good, Unknown), false, []string{"vpn_previews_unknown"}},
		{"previews unknown on one side", off(Good, Good), on(Good, Unknown), false, []string{"vpn_previews_unknown"}},
		{"hub breaks, previews unknown", off(Good, Unknown), on(Bad, Unknown), false, []string{"vpn_breaks_hub"}},
		{"another Wi-Fi, no VPN in either step", off(Good, Good), elsewhere(off(Bad, Good)), false, []string{"vpn_not_switched"}},
		{"another Wi-Fi, all fine", off(Good, Good), elsewhere(off(Good, Good)), false, []string{"vpn_not_switched"}},
		{"VPN on in both steps", on(Good, Bad), elsewhere(on(Bad, Good)), false, []string{"vpn_not_switched"}},
		{"Hub was lost later, no VPN in either step", off(Good, Good), elsewhere(off(Good, Good)), true, []string{"vpn_not_switched"}},
		{"Hub is being deployed", off(Good, Good), ailing(on(Good, Good)), false, []string{"vpn_ok", "hub_error_during_test"}},
	} {
		if got := codes(Judge(c.a, c.b, c.lost)); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func elsewhere(s Side) Side { s.State += ", another network"; return s }
func ailing(s Side) Side    { s.Ailing = true; return s }

// A side is read from real checks: an error of the server is not a broken way, and an
// adapter without traffic is not a VPN in use.
func TestSideOf(t *testing.T) {
	t.Parallel()
	hub, good := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5")
	wifi := platform.Adapter{Index: 1, Driver: "Intel Wi-Fi", Type: platform.TypeWiFi, V4: true, MTU: 1500}
	idle := platform.Adapter{Index: 9, Driver: "WireGuard Tunnel", Type: platform.TypeTunnel, V4: true, VPN: true, MTU: 1280}
	b := testbed.New(t, map[string][]netip.Addr{targets.Get(targets.Hub).Host: {hub}, targets.Get(targets.Chat).Host: {good}, targets.Get(targets.Previews).Host: {good}})
	b.Missing[targets.PathHealth] = true
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, AdapterList: []platform.Adapter{wifi, idle}}
	w := &Wizard{Env: &engine.Env{Net: b.Stack(), Platform: sys}, Heavy: &sync.Mutex{}}
	if s := sideOf(w.measure(context.Background(), "before", nil)); s.VPN || s.Hub != Good || !s.Ailing || s.Previews != Good {
		t.Errorf("Hub answers 502: %+v", s)
	}
	sys.Change(func(f *platform.Fake) { f.RouteIndex = func(netip.Addr) int { return 9 } })
	b.Set(func(b *testbed.Bed) {
		b.Rule = func(dst netip.Addr, _ string) testbed.Path {
			return testbed.Path{Refuse: dst == hub, Silent: dst == hub}
		}
	})
	if s := sideOf(w.measure(context.Background(), "after", nil)); !s.VPN || s.Hub != Bad || s.Ailing {
		t.Errorf("Hub is out of reach: %+v", s)
	}
}

// waiting walks a comparison up to the wait for the VPN and back out.
func waiting(t *testing.T, can bool, unattended bool, act func(s Stage, tunnel, next chan struct{})) (tried int, stages []Stage, r engine.Report) {
	hub, good := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5")
	b := testbed.New(t, map[string][]netip.Addr{targets.Get(targets.Hub).Host: {hub}, targets.Get(targets.Chat).Host: {good}, targets.Get(targets.Previews).Host: {good}})
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true}}}
	tunnel, next := make(chan struct{}, 1), make(chan struct{}, 1)
	w := &Wizard{Env: &engine.Env{Net: b.Stack(), Platform: sys}, Heavy: &sync.Mutex{}, Next: next, ProbeNow: tunnel, Trigger: wire.TriggerPreset, Unattended: unattended,
		CanProbe: func() bool { return can }, Probe: func(context.Context) bool { tried++; return true },
		Timing: Timing{Poll: 10 * time.Millisecond, Settle: 20 * time.Millisecond, Remind: 100 * time.Millisecond, PostWatch: 20 * time.Millisecond, PostEvery: 10 * time.Millisecond, ExitEvery: time.Minute}}
	w.OnStage = func(s Stage) {
		stages = append(stages, s)
		if act != nil {
			act(s, tunnel, next)
		}
	}
	r, ok := w.Run(context.Background())
	if !ok {
		t.Fatal("no report")
	}
	return tried, stages, r
}

// Our servers are tried after a click and never without it.
func TestTunnelIsTriedOnlyAfterAClick(t *testing.T) {
	t.Parallel()
	second := func(s Stage, _, next chan struct{}) {
		if s == StageRemind {
			next <- struct{}{}
		}
	}
	for _, c := range []struct {
		name            string
		can, unattended bool
		act             func(s Stage, tunnel, next chan struct{})
		tried           int
		offered         bool
	}{
		{"taken", true, false, func(s Stage, tunnel, next chan struct{}) {
			if s == StageOffer {
				tunnel <- struct{}{}
			}
			second(s, tunnel, next)
		}, 1, true},
		{"skipped with a double click", true, false, func(s Stage, tunnel, next chan struct{}) {
			if s == StageOffer {
				next <- struct{}{}
			}
			if s == StageWait {
				next <- struct{}{}
			}
			second(s, tunnel, next)
		}, 0, true},
		{"nothing to offer", false, false, second, 0, false},
		{"nobody at the computer", true, true, nil, 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			tried, stages, r := waiting(t, c.can, c.unattended, c.act)
			if tried != c.tried || slices.Contains(stages, StageOffer) != c.offered || !slices.Contains(stages, StageRemind) {
				t.Errorf("tried %d times, stages %v", tried, stages)
			}
			if r.Trigger != wire.TriggerPreset {
				t.Errorf("started by %s", r.Trigger)
			}
		})
	}
}

// The case the tool was made for: previews are cut without the VPN, and with it
// the previews load while Hub disappears.
func TestWizardFindsTradeoff(t *testing.T) {
	t.Parallel()
	hub, chat, prev := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5"), netip.MustParseAddr("104.26.8.144")
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host:      {hub},
		targets.Get(targets.Chat).Host:     {chat},
		targets.Get(targets.Previews).Host: {prev},
	})
	wifi := platform.Adapter{Index: 1, Driver: "Intel Wi-Fi", Type: platform.TypeWiFi, V4: true, MTU: 1500}
	vpn := platform.Adapter{Index: 9, Driver: "WireGuard Tunnel", Type: platform.TypeTunnel, V4: true, VPN: true, MTU: 1280}
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, AdapterList: []platform.Adapter{wifi}}
	vpnOn := false
	b.Rule = func(dst netip.Addr, sni string) testbed.Path {
		switch {
		case vpnOn && dst == hub:
			return testbed.Path{Refuse: true, Silent: true}
		case !vpnOn && dst == prev && sni == targets.Get(targets.Previews).Host:
			return testbed.Path{CutAfter: 2000}
		}
		return testbed.Path{}
	}
	w := &Wizard{Env: &engine.Env{Net: b.Stack(), Platform: sys}, Heavy: &sync.Mutex{}, Timing: Timing{
		Poll: 10 * time.Millisecond, Settle: 50 * time.Millisecond, Remind: time.Minute, PostWatch: 100 * time.Millisecond, PostEvery: 20 * time.Millisecond, ExitEvery: time.Minute,
	}}
	var stages []Stage
	tunnel := make(chan struct{}, 1)
	w.ProbeNow, w.CanProbe = tunnel, func() bool { return true }
	w.Probe = func(context.Context) bool {
		if vpnOn || len(stages) != 3 {
			t.Error("our servers are tried before the switch only")
		}
		return true
	}
	w.OnStage = func(s Stage) {
		stages = append(stages, s)
		if s == StageOffer {
			tunnel <- struct{}{}
		}
		if s == StageWait {
			go func() {
				time.Sleep(50 * time.Millisecond)
				b.Set(func(*testbed.Bed) { vpnOn = true })
				sys.Change(func(f *platform.Fake) {
					f.AdapterList = []platform.Adapter{wifi, vpn}
					f.RouteIndex = func(netip.Addr) int { return 9 }
				})
			}()
		}
	}
	r, ok := w.Run(context.Background())
	if !ok || r.Verdicts[0].Code != "vpn_tradeoff" {
		t.Fatalf("%v %v", ok, codes(r.Verdicts))
	}
	if want := []Stage{StageBefore, StageOffer, StageProbe, StageWait, StageAfter, StagePost}; !slices.Equal(stages, want) || r.Events[0].Kind != "vpn_probe" {
		t.Errorf("stages %v, events %v", stages, r.Events)
	}
	titles := map[string]string{}
	for _, c := range r.Diffs[0].Changes {
		titles[c.Label] = c.Before + " → " + c.After
	}
	if titles["Маршрут: Hub"] != "Wi-Fi: Intel Wi-Fi → VPN: WireGuard Tunnel" || titles["Адаптер"] == "" || titles["Загрузка до последнего байта"] == "" {
		t.Errorf("changes: %v", titles)
	}
	r.Preset, r.App = "outage", engine.AppInfo("0.1.0", "win32", sys.Info())
	if _, err := wire.SanitizeAndValidate(r.Envelope()); err != nil {
		t.Error(err)
	}
}
