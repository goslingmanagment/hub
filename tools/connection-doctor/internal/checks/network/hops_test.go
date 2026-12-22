package network

import (
	"context"
	"net/netip"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
)

func TestHops(t *testing.T) {
	way := []string{"192.0.2.1", "", "198.51.100.1", "198.51.100.10"}
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, HopFn: func(ttl int) (platform.Hop, error) {
		i := min(ttl, len(way)) - 1
		if way[i] == "" {
			return platform.Hop{}, nil
		}
		return platform.Hop{Addr: netip.MustParseAddr(way[i]), RTT: 3 * time.Millisecond, Arrived: i == len(way)-1}, nil
	}}
	env := &engine.Env{Platform: sys, Edge: netip.MustParseAddr("198.51.100.10")}
	r := engine.Run(context.Background(), env, []engine.Check{hops()}, engine.Options{})[0].Result
	if len(r.Fields) != 4 || r.Fields[1].Value != "молчит" || r.Fields[3].Value != "Hub, 3 мс" || r.Summary != "До Hub 4 шагов" {
		t.Errorf("%s %+v", r.Summary, r.Fields)
	}
	sys.Sys.Platform = "macos"
	if r := engine.Run(context.Background(), env, []engine.Check{hops()}, engine.Options{})[0].Result; r.Status != "skip" {
		t.Error("macOS has no such source")
	}
	home := netip.AddrFrom4([4]byte{10, 1, 1, 1})
	shared := netip.AddrFrom4([4]byte{100, 64, 0, 1})
	if platform.PathClass(home) != "домашняя сеть" || platform.PathClass(shared) != "сеть провайдера" || platform.PathClass(netip.MustParseAddr("198.51.100.1")) != "" {
		t.Error("classes of routers")
	}
}
