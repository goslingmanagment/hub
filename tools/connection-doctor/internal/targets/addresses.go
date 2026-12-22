package targets

import "net/netip"

// This is the only file with address literals. internal/guard_test.go fails the
// build when an address outside these constants shows up anywhere else.

const (
	// DefaultEdgeIPv4 is an RFC 5737 placeholder. The release build replaces it:
	// -ldflags "-X main.edgeIPv4=...". Hub also returns the address per ticket.
	DefaultEdgeIPv4 = "198.51.100.10"

	// InterceptDNS is an RFC 5737 address with no server behind it. An answer
	// from it means somebody on the path answers DNS for everyone.
	InterceptDNS = "192.0.2.53"
)

// Public Cloudflare ranges used to name the pool an address belongs to.
var (
	cfClassic = prefixes("104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13")
	cf8x      = prefixes("8.47.69.0/24", "8.6.112.0/24")
	cfV6      = prefixes("2606:4700::/32", "2a06:98c0::/29")
)

type Pool string

const (
	PoolClassic Pool = "cf_classic"
	Pool8x      Pool = "cf_8x"
	PoolV6      Pool = "cf_v6"
	PoolOther   Pool = "other"
)

func PoolOf(a netip.Addr) Pool {
	a = a.Unmap()
	for _, p := range []struct {
		pool Pool
		nets []netip.Prefix
	}{{PoolClassic, cfClassic}, {Pool8x, cf8x}, {PoolV6, cfV6}} {
		for _, n := range p.nets {
			if n.Contains(a) {
				return p.pool
			}
		}
	}
	return PoolOther
}

func prefixes(in ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(in))
	for i, s := range in {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}
