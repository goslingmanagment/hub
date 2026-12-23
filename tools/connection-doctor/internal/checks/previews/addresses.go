package previews

import (
	"context"
	"encoding/json"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
)

// Addresses of the preview host, by source. The sources disagree and drift: the
// system may hand out a working pool while Firefox with its own DNS uses a
// broken one, so every pool gets tested.
type Addresses struct {
	System  []netip.Addr
	HTTPS   []netip.Addr // hints of the DNS record type 65
	DoH     []netip.Addr // the resolver Firefox uses
	Chat    []netip.Addr // system answer for chat.onlymonster.ai
	Changed bool         // the system answer changed within four seconds
}

type Pick struct {
	Addr   netip.Addr
	Pool   targets.Pool
	System bool // the system resolver returned it
}

const (
	maxV4 = 4
	maxV6 = 2
)

// choose takes up to four IPv4 and two IPv6 addresses. The system pool comes
// first, but a spare address from another source always gets a place. extra are
// the addresses of an earlier run: they come before their equals, and half as many
// places are added for them.
func (a Addresses) choose(extra ...netip.Addr) []Pick {
	spare := slices.Concat(extra, a.HTTPS, a.DoH)
	var out []Pick
	for _, fam := range []struct {
		v4    bool
		limit int
	}{{true, maxV4}, {false, maxV6}} {
		if slices.ContainsFunc(extra, func(x netip.Addr) bool { return x.Is4() == fam.v4 }) {
			fam.limit += fam.limit / 2
		}
		sys := byPool(a.System, nil, fam.v4)
		alt := byPool(spare, a.System, fam.v4)
		// Spare addresses of a pool the system did not name are the interesting ones.
		slices.SortStableFunc(alt, func(x, y netip.Addr) int { return known(sys, x) - known(sys, y) })
		for _, l := range [][]netip.Addr{sys, alt} {
			slices.SortStableFunc(l, func(x, y netip.Addr) int { return later(extra, x) - later(extra, y) })
		}
		nAlt := min(len(alt), max(fam.limit/2, fam.limit-len(sys)))
		if again := len(slices.DeleteFunc(slices.Clone(alt), func(x netip.Addr) bool { return !slices.Contains(extra, x) })); again > nAlt {
			nAlt = max(nAlt, min(again, fam.limit-min(len(sys), 1)))
		}
		nSys := min(len(sys), fam.limit-nAlt)
		for _, x := range sys[:nSys] {
			out = append(out, Pick{x, targets.PoolOf(x), true})
		}
		for _, x := range alt[:nAlt] {
			out = append(out, Pick{x, targets.PoolOf(x), false})
		}
	}
	return out
}

func known(sys []netip.Addr, a netip.Addr) int {
	if slices.ContainsFunc(sys, func(s netip.Addr) bool { return targets.PoolOf(s) == targets.PoolOf(a) }) {
		return 1
	}
	return 0
}

func later(extra []netip.Addr, a netip.Addr) int {
	if slices.Contains(extra, a) {
		return 0
	}
	return 1
}

// byPool removes repeats and other families, then interleaves the pools.
func byPool(in, except []netip.Addr, v4 bool) []netip.Addr {
	pools := map[targets.Pool][]netip.Addr{}
	var order []targets.Pool
	seen := map[netip.Addr]bool{}
	for _, a := range in {
		if a.Is4() != v4 || seen[a] || slices.Contains(except, a) {
			continue
		}
		seen[a] = true
		p := targets.PoolOf(a)
		if pools[p] == nil {
			order = append(order, p)
		}
		pools[p] = append(pools[p], a)
	}
	var out []netip.Addr
	for len(out) < len(seen) {
		for _, p := range order {
			if l := pools[p]; len(l) > 0 {
				out, pools[p] = append(out, l[0]), l[1:]
			}
		}
	}
	return out
}

// bothFamilies returns the IPv4 and IPv6 answers of the system resolver. The error is
// that of IPv4, even when there are IPv6 addresses.
func bothFamilies(ctx context.Context, n *netx.Stack, host string) ([]netip.Addr, error) {
	v4, err := n.Resolve(ctx, "ip4", host)
	v6, _ := n.Resolve(ctx, "ip6", host)
	return slices.Concat(v4, v6), err
}

// systemAddrs is content with either family.
func systemAddrs(ctx context.Context, n *netx.Stack, host string) ([]netip.Addr, error) {
	out, err := bothFamilies(ctx, n, host)
	if len(out) > 0 {
		err = nil
	}
	return out, err
}

// lookupDoH asks the resolver built into Firefox and is content with either family.
func lookupDoH(ctx context.Context, n *netx.Stack, host string) ([]netip.Addr, error) {
	out, err := askDoH(ctx, n, host)
	if len(out) > 0 {
		err = nil
	}
	return out, err
}

// askDoH reports an error when one of its two questions was left without an answer.
func askDoH(ctx context.Context, n *netx.Stack, host string) ([]netip.Addr, error) {
	var (
		out  []netip.Addr
		last error
	)
	for _, typ := range []string{"A", "AAAA"} {
		f := n.Get(ctx, targets.Get(targets.MozillaDoH).Host, "/dns-query?name="+host+"&type="+typ, netx.FetchOptions{
			Header: http.Header{"Accept": {"application/dns-json"}}, KeepBody: 16 << 10, Idle: 4 * time.Second,
		})
		if !f.OK() {
			last = f.Err
			continue
		}
		var ans struct {
			Answer []struct {
				Type int    `json:"type"`
				Data string `json:"data"`
			} `json:"Answer"`
		}
		if err := json.Unmarshal(f.Body, &ans); err != nil {
			last = err
			continue
		}
		for _, r := range ans.Answer {
			if a, err := netip.ParseAddr(strings.TrimSpace(r.Data)); err == nil && (r.Type == 1 || r.Type == 28) {
				out = append(out, a.Unmap())
			}
		}
	}
	return out, last
}
