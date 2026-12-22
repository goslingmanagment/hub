package awg

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

// Probe is one attempt to get somewhere through the tunnel.
type Probe struct {
	To       string
	Must     bool // it has to work; everything else has to fail
	Answered bool
}

func (p Probe) OK() bool { return p.Must == p.Answered }

// ForbiddenHosts are places no peer may ever reach: the internet, the address of
// cloud metadata and the usual home networks. They are put together from numbers
// because this repository keeps no addresses as text.
func ForbiddenHosts() []netip.Addr {
	at := func(a, b, c, d byte) netip.Addr { return netip.AddrFrom4([4]byte{a, b, c, d}) }
	return []netip.Addr{at(1, 1, 1, 1), at(8, 8, 8, 8), at(169, 254, 169, 254), at(10, 0, 0, 1), at(192, 168, 1, 1)}
}

// ExtraTargets reads the private addresses and ranges of a node. They come from
// the command line only: this repository is public. A range gives its first hosts.
func ExtraTargets(list string) ([]netip.Addr, error) {
	var out []netip.Addr
	for part := range strings.SplitSeq(list, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if a, err := netip.ParseAddr(part); err == nil {
			out = append(out, a)
			continue
		}
		p, err := netip.ParsePrefix(part)
		if err != nil {
			return nil, err
		}
		a := p.Masked().Addr()
		for range 3 {
			if a = a.Next(); p.Contains(a) {
				out = append(out, a)
			}
		}
	}
	return out, nil
}

// Isolation proves that the responder is a dead end. The tunnel must have been
// opened with everything allowed on the side of the client. Between the attempts
// the responder has to keep answering: silence of a dead tunnel proves nothing.
func Isolation(ctx context.Context, t *Tunnel, extra []netip.Addr) []Probe {
	const patience = 3 * time.Second
	alive := func(when string) []Probe {
		ping := false
		for range 5 {
			if _, ping = t.Ping(ctx, t.target, 56, patience); ping {
				break
			}
		}
		return []Probe{{To: "responder, echo " + when, Must: true, Answered: ping}, {To: "responder, " + PathBlob + " " + when, Must: true, Answered: fetches(ctx, t)}}
	}
	out := alive("before")

	near := t.self.Next()
	if !Network.Contains(near) || near.As4()[3] == 255 {
		near = t.self.Prev()
	}
	other := Target(0)
	if other == t.target {
		other = Target(1)
	}
	hosts := slices.Concat([]netip.Addr{near, other}, ForbiddenHosts(), extra)
	type attempt struct {
		name string
		run  func(context.Context) bool
	}
	var list []attempt
	for _, h := range hosts {
		list = append(list, attempt{h.String() + " echo", func(ctx context.Context) bool {
			_, ok := t.Ping(ctx, h, 56, patience)
			return ok
		}})
		for _, port := range []uint16{22, 80, 443, 51821} {
			to := netip.AddrPortFrom(h, port)
			list = append(list, attempt{to.String() + " tcp", func(ctx context.Context) bool { return opens(ctx, t, to) }})
		}
	}
	for _, port := range []uint16{22, 53, 443, 51821} { // the server itself has nothing else open
		to := netip.AddrPortFrom(t.target, port)
		list = append(list, attempt{to.String() + " tcp", func(ctx context.Context) bool { return opens(ctx, t, to) }})
	}
	results := make([]Probe, len(list))
	var wg sync.WaitGroup
	slots := make(chan struct{}, 64)
	for i, a := range list {
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			cctx, cancel := context.WithTimeout(ctx, patience)
			defer cancel()
			results[i] = Probe{To: a.name, Answered: a.run(cctx)}
		})
	}
	wg.Wait()
	return slices.Concat(out, results, alive("after"))
}

func opens(ctx context.Context, t *Tunnel, to netip.AddrPort) bool {
	c, err := t.Dial(ctx, to)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func fetches(ctx context.Context, t *Tunnel) bool {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, t.URL(PathBlob), nil)
	res, err := t.HTTP().Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, BlobBytes+1))
	return err == nil && string(b) == string(Blob())
}
