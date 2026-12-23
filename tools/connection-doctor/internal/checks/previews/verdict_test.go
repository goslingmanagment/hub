package previews

import (
	"net/netip"
	"slices"
	"testing"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/targets"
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
	sys := func(h2, h1 State) AddrFact {
		return AddrFact{System: true, Pool: targets.PoolClassic, H2: h2, H1: h1, Bytes: 16384, Total: 77431}
	}
	alt := func(h2, h1 State) AddrFact {
		return AddrFact{Pool: targets.PoolClassic, H2: h2, H1: h1, Bytes: 16384, Total: 77431}
	}
	v6 := AddrFact{System: true, V6: true, Pool: targets.PoolV6, H2: Silent, H1: Silent}
	for _, c := range []struct {
		name   string
		f      Facts
		status string
		want   []string
	}{
		{"everything arrives", Facts{Addrs: []AddrFact{sys(Fine, Fine), alt(Fine, Fine)}}, wire.StatusOK, []string{"preview_ok"}},
		{"dead ipv6 is ignored", Facts{Addrs: []AddrFact{sys(Fine, Fine), v6}}, wire.StatusOK, []string{"preview_ok"}},
		{"split path alone is not a fault", Facts{Addrs: []AddrFact{sys(Fine, Fine)}, SplitPath: true}, wire.StatusOK, []string{"preview_ok"}},
		{"both protocols cut", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, Ours: network.VolumeOK, Alive: true}, wire.StatusFail, []string{"preview_cut"}},
		{"only a series over HTTP/1.1 is cut", Facts{Addrs: []AddrFact{sys(Fine, Broken)}, Alive: true}, wire.StatusFail, []string{"preview_cut"}},
		{"owner's network", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Fine, FBuddy: Fine, Ours: network.VolumeOK, Alive: true, SplitPath: true}, wire.StatusFail, []string{"preview_cut", "preview_sni_keyed", "preview_split_path"}},
		{"http2 only", Facts{Addrs: []AddrFact{sys(Broken, Fine)}, Alive: true}, wire.StatusFail, []string{"preview_h2_only"}},
		{"the whole Cloudflare", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Broken, Ours: network.VolumeOK, Alive: true}, wire.StatusFail, []string{"cloudflare_cut"}},
		{"spare pool cut", Facts{Addrs: []AddrFact{sys(Fine, Fine), alt(Broken, Broken)}, SameAddr: Fine, Alive: true}, wire.StatusFail, []string{"preview_unstable", "preview_sni_keyed"}},
		{"second attempt passed", Facts{Addrs: []AddrFact{sys(Flaky, Fine)}}, wire.StatusWarn, []string{"preview_unstable"}},
		{"no answer, others alive", Facts{Addrs: []AddrFact{sys(Silent, Silent)}, Alive: true}, wire.StatusFail, []string{"preview_blocked"}},
		{"system addresses silent, spare fine", Facts{Addrs: []AddrFact{sys(Silent, Silent), alt(Fine, Fine)}, Alive: true}, wire.StatusFail, []string{"preview_blocked"}},
		{"no network", Facts{Addrs: []AddrFact{sys(Silent, Silent)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"test files gone", Facts{Addrs: []AddrFact{sys(Untested, Untested)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"system untested, spare fine", Facts{Addrs: []AddrFact{sys(Untested, Untested), alt(Fine, Fine)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"no address", Facts{}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"slow", Facts{Addrs: []AddrFact{sys(Slow, Fine)}}, wire.StatusWarn, []string{"preview_slow"}},
		{"report 9: FBuddy is cut too", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Fine, FBuddy: Broken, Ours: network.VolumeOK, Alive: true}, wire.StatusFail, []string{"preview_cut", "cloudflare_mostly_cut"}},
		{"any big download is cut", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Broken, FBuddy: Broken, Ours: network.VolumeCut, Alive: true}, wire.StatusFail, []string{"downloads_cut"}},
		{"any big download is too slow", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Broken, Ours: network.VolumeSlow, Alive: true}, wire.StatusFail, []string{"downloads_cut"}},
		{"our file is cut, ChatSpace is not", Facts{Addrs: []AddrFact{sys(Broken, Broken)}, SameAddr: Fine, FBuddy: Fine, Ours: network.VolumeCut, Alive: true}, wire.StatusFail, []string{"preview_cut", "preview_sni_keyed"}},
		{"no system address, spare fine", Facts{Addrs: []AddrFact{alt(Fine, Fine)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"no system address, spare cut", Facts{Addrs: []AddrFact{alt(Broken, Broken)}, Alive: true}, wire.StatusFail, []string{"preview_cut"}},
		{"cut once and never repeated", Facts{Addrs: []AddrFact{sys(Once, Fine)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"HTTP/1.1 not measured", Facts{Addrs: []AddrFact{sys(Fine, Untested)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"spare not measured", Facts{Addrs: []AddrFact{sys(Fine, Fine), alt(Untested, Fine)}}, wire.StatusUnknown, []string{"preview_unknown"}},
		{"downloads never started", Facts{NotStarted: true}, wire.StatusUnknown, []string{"preview_unknown"}},
	} {
		got := Judge(c.f)
		if !slices.Equal(codes(got), c.want) || got[0].Status != c.status {
			t.Errorf("%s: %v %s, want %v %s", c.name, codes(got), got[0].Status, c.want, c.status)
		}
	}
}

func TestChooseKeepsSparePool(t *testing.T) {
	ip := netip.MustParseAddr
	a := Addresses{
		System: []netip.Addr{ip("8.47.69.5"), ip("8.6.112.5"), ip("8.47.69.6"), ip("8.47.69.7"), ip("2606:4700:20::1")},
		HTTPS:  []netip.Addr{ip("8.6.112.9"), ip("104.26.8.144"), ip("104.26.9.144"), ip("2a06:98c1:3123::7"), ip("2606:4700:20::9")},
		DoH:    []netip.Addr{ip("172.67.73.13"), ip("104.26.8.144")},
	}
	got := a.choose()
	var v4, v6, classic int
	for _, p := range got {
		if p.Addr.Is4() {
			v4++
		} else {
			v6++
		}
		if p.Pool == targets.PoolClassic {
			classic++
			if p.System {
				t.Errorf("%v is not a system address", p.Addr)
			}
		}
	}
	if v4 != 4 || v6 != 2 || classic != 2 || !got[0].System {
		t.Errorf("picked %+v", got)
	}
	if got := (Addresses{System: a.System[:1]}).choose(); len(got) != 1 {
		t.Errorf("one address: %+v", got)
	}
}

// The second step of the VPN comparison repeats the very addresses of the first one.
func TestChooseKeepsAddressesOfAnEarlierRun(t *testing.T) {
	ip := netip.MustParseAddr
	first := Addresses{System: []netip.Addr{ip("8.47.69.5"), ip("8.47.69.6")}, HTTPS: []netip.Addr{ip("104.26.8.144")}, DoH: []netip.Addr{ip("172.67.73.13")}}
	var tested []netip.Addr
	for _, p := range first.choose() {
		tested = append(tested, p.Addr)
	}
	now := Addresses{System: []netip.Addr{ip("104.26.9.1"), ip("104.26.9.2"), ip("104.26.9.3"), ip("104.26.9.4")}}
	var again []netip.Addr
	system := 0
	for _, p := range now.choose(tested...) {
		again = append(again, p.Addr)
		if p.System {
			system++
		}
	}
	for _, a := range tested {
		if !slices.Contains(again, a) {
			t.Errorf("%v is left out of %v", a, again)
		}
	}
	if system == 0 || len(again) > maxV4*3/2 {
		t.Errorf("picked %v", again)
	}
}
