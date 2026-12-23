package previews

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// The quick probe of the watch: a few downloads of 77 KB instead of the whole
// suite. While an episode is open it goes where the previews broke, not to the
// first address of the system, which may have been fine all along.

// source is who names the addresses of the preview host.
type source int

const (
	bySystem source = iota
	byHTTPS         // DNS record type 65
	byDoH           // the resolver Firefox uses
	sourceCount
)

func (a Addresses) by(s source) []netip.Addr {
	return [...][]netip.Addr{bySystem: a.System, byHTTPS: a.HTTPS, byDoH: a.DoH}[s]
}

// look asks every source once.
func look(ctx context.Context, env *engine.Env) (a Addresses, errs [sourceCount]error) {
	var g engine.Group
	g.Go(func() { a.System, errs[bySystem] = bothFamilies(ctx, env.Net, host.Host) })
	g.Go(func() { a.HTTPS, errs[byHTTPS] = env.Platform.LookupHTTPS(ctx, host.Host) })
	g.Go(func() { a.DoH, errs[byDoH] = askDoH(ctx, env.Net, host.Host) })
	g.Wait()
	for i, err := range errs {
		// "There is no such record" is an answer too.
		if d := (*net.DNSError)(nil); errors.As(err, &d) && d.IsNotFound {
			errs[i] = nil
		}
	}
	return a, errs
}

// Trouble is what an open episode remembers: every way that broke and who named it.
type Trouble struct {
	Paths []Path
}

// Path is an address and a protocol.
type Path struct {
	Pick
	HTTP1   bool
	sources []source // who named the pool when it broke
}

// maxTrouble bounds the probe of an open episode: 77 KB for each way.
const maxTrouble = 4

// TroubleOf reads the broken ways out of a finished suite, one address for each
// pool and protocol.
func TroubleOf(done []engine.Done) Trouble {
	var t Trouble
	d, _ := engine.Find[dnsData](done, "prev.dns")
	e, _ := engine.Find[eofData](done, "prev.eof")
	for _, a := range e.failed() {
		p := Path{Pick: a.Pick, HTTP1: a.last().Proto == "http/1.1", sources: d.sources(a.Pick)}
		if len(t.Paths) == maxTrouble || slices.ContainsFunc(t.Paths, func(q Path) bool { return q.Pool == p.Pool && q.HTTP1 == p.HTTP1 }) {
			continue
		}
		t.Paths = append(t.Paths, p)
	}
	return t
}

// sources lists who names the pool of an address.
func (a Addresses) sources(p Pick) []source {
	var out []source
	for s := range sourceCount {
		if named(a.by(s), p.Pool, p.Addr).IsValid() {
			out = append(out, s)
		}
	}
	return out
}

// Join adds the ways that broke later in the same episode.
func (t Trouble) Join(more Trouble) Trouble {
	out := Trouble{Paths: slices.Clone(more.Paths)}
	for _, p := range t.Paths {
		if len(out.Paths) < maxTrouble && !slices.ContainsFunc(out.Paths, func(q Path) bool { return q.Pool == p.Pool && q.HTTP1 == p.HTTP1 }) {
			out.Paths = append(out.Paths, p)
		}
	}
	return out
}

// Checked compares a finished suite with the trouble. gone are the pools nobody names
// any more. ok is false when a way that still exists was not tried this time.
func (t Trouble) Checked(done []engine.Done) (gone []targets.Pool, ok bool) {
	d, _ := engine.Find[dnsData](done, "prev.dns")
	e, _ := engine.Find[eofData](done, "prev.eof")
	names := unique(slices.Concat(d.System, d.HTTPS, d.DoH))
	ok = true
	for _, p := range t.Paths {
		tried := slices.ContainsFunc(e.all(), func(a Attempt) bool {
			return a.Pool == p.Pool && (a.last().Proto == "http/1.1") == p.HTTP1 && stateOf(a) != Untested
		})
		switch {
		case tried:
		case named(names, p.Pool, p.Addr).IsValid():
			ok = false
		case !slices.Contains(gone, p.Pool):
			gone = append(gone, p.Pool)
		}
	}
	return gone, ok
}

// named finds an address of the pool, the very same one if it is still there.
func named(list []netip.Addr, pool targets.Pool, a netip.Addr) netip.Addr {
	if slices.Contains(list, a) {
		return a
	}
	for _, x := range list {
		if targets.PoolOf(x) == pool {
			return x
		}
	}
	return netip.Addr{}
}

// today says where the way leads now. gone: everybody who used to name its pool has
// answered, and nobody names it any more.
func (p Path) today(now Addresses, errs [sourceCount]error) (to netip.Addr, gone bool) {
	for s := range sourceCount {
		if a := named(now.by(s), p.Pool, p.Addr); a.IsValid() && (!to.IsValid() || a == p.Addr) {
			to = a
		}
	}
	if to.IsValid() {
		return to, false
	}
	if len(p.sources) > 0 && !slices.ContainsFunc(p.sources, func(s source) bool { return errs[s] != nil }) {
		return netip.Addr{}, true
	}
	return p.Addr, false // a source keeps silent: the old address is the best we know
}

// Ask says what the quick probe tries.
type Ask struct {
	Trouble Trouble // the ways of an open episode; without them the usual two
	Turn    int     // the spare addresses take turns
	Twice   bool    // repeat what failed, as the whole suite does
}

// LightResult is the quick probe of the watch.
type LightResult struct {
	Tries []Attempt
	Pools string         // of the system; changes when DNS switches to other addresses
	Gone  []targets.Pool // pools of the trouble that DNS does not name any more
	Err   error          // there was nothing to try
	ways  []Path         // of Tries, in the same order
	at    time.Time
	took  time.Duration
}

// Light tries the first address of the system and one spare address, or the ways of
// an open episode. It stops at the first broken one.
func Light(ctx context.Context, env *engine.Env, o Ask) (r LightResult) {
	r.at = time.Now()
	defer func() {
		if p := recover(); p != nil { // nobody above catches it
			r.Err = fmt.Errorf("panic: %v", p)
		}
		r.took = time.Since(r.at)
	}()
	now, errs := look(ctx, env)
	v4 := slices.DeleteFunc(slices.Clone(now.System), func(a netip.Addr) bool { return !a.Is4() })
	r.Pools = pools(v4)
	if len(v4) == 0 {
		r.Err = errors.Join(errors.New("no address"), errs[bySystem])
		return r
	}
	var ways []Path
	for _, p := range o.Trouble.Paths {
		to, gone := p.today(now, errs)
		if gone {
			if !slices.Contains(r.Gone, p.Pool) {
				r.Gone = append(r.Gone, p.Pool)
			}
			continue
		}
		p.System = slices.Contains(now.System, to)
		p.Addr = to
		ways = append(ways, p)
	}
	if len(ways) == 0 { // no trouble, or DNS does not lead there any more
		usual := []Pick{{Addr: v4[0], Pool: targets.PoolOf(v4[0]), System: true}}
		spare := slices.DeleteFunc(now.choose(), func(p Pick) bool { return p.System || !p.Addr.Is4() })
		if len(spare) > 0 {
			usual = append(usual, spare[o.Turn%len(spare)])
		}
		for _, p := range usual {
			ways = append(ways, Path{Pick: p, sources: now.sources(p)})
		}
	}
	for _, p := range ways {
		so := seriesOptions{http1: p.HTTP1}
		a := Attempt{Pick: p.Pick}
		if o.Twice {
			a = twice(ctx, env.Net, host.Host, p.Pick, so)
		} else {
			a.Tries = []*Series{download(ctx, env.Net, host.Host, p.Addr, so)}
		}
		r.Tries, r.ways = append(r.Tries, a), append(r.ways, p)
		if a.last().Broken() || ctx.Err() != nil {
			break
		}
	}
	return r
}

// Broken: a download did not reach the end.
func (r LightResult) Broken() bool {
	return slices.ContainsFunc(r.Tries, func(a Attempt) bool { return a.last().Broken() })
}

// OK: everything that was tried arrived.
func (r LightResult) OK() bool {
	return r.Err == nil && len(r.Tries) > 0 && !slices.ContainsFunc(r.Tries, func(a Attempt) bool { return !a.last().OK() })
}

// Addrs are the addresses that were tried.
func (r LightResult) Addrs() []netip.Addr {
	var out []netip.Addr
	for _, a := range r.Tries {
		out = append(out, a.Addr)
	}
	return unique(out)
}

// Trouble are the ways that broke in this probe.
func (r LightResult) Trouble() Trouble {
	var t Trouble
	for i, a := range r.Tries {
		if a.last().Broken() {
			t.Paths = append(t.Paths, r.ways[i])
		}
	}
	return t
}

const lightCheck = "prev.light"

// Done is the probe as a row of a report.
func (r LightResult) Done() engine.Done {
	d := engine.Done{Spec: spec(lightCheck, "Короткая загрузка превью", 0, targets.Previews), StartedAt: r.at, Took: r.took}
	if r.Err != nil {
		d.Result = engine.Fail("Система не находит адрес превью", r.Err, "dns")
		return d
	}
	var parts []engine.Result
	for _, a := range r.Tries {
		p := seriesResult(a)
		p.Target = targets.Previews
		parts = append(parts, p)
	}
	d.Result = engine.FromParts(parts, nil)
	return d
}

// Verdict words the probe for "it hangs right now".
func (r LightResult) Verdict() engine.Verdict {
	v := func(code, status, title, detail string) engine.Verdict {
		return engine.NewVerdict(code, status, title, detail, lightCheck)
	}
	if r.Err != nil {
		return v("preview_unknown", wire.StatusUnknown, "Превью не проверены", "Система не находит адрес сервера превью")
	}
	worst := Fine
	var bad Attempt
	for _, a := range r.Tries {
		if s := stateOf(a); badness(s) > badness(worst) {
			worst, bad = s, a
		}
	}
	switch worst {
	case Broken:
		return v("preview_cut", wire.StatusFail, "Превью обрываются", fmt.Sprintf("%s: доходит %d КБ из %d", bad.label(), bad.last().Body/1000, bad.last().Expected/1000))
	case Silent:
		return v("preview_blocked", wire.StatusFail, "Сервер превью не отвечает", bad.label()+": два соединения подряд остались без ответа")
	case Flaky:
		return v("preview_unstable", wire.StatusWarn, "Превью то грузятся, то нет", bad.label()+": первая загрузка оборвалась, вторая дошла целиком")
	case Slow:
		return v("preview_slow", wire.StatusWarn, "Превью грузятся медленно", bad.label()+": файлы дошли целиком, но дольше 8 секунд")
	case Fine:
		return v("preview_ok", wire.StatusOK, "Превью грузятся до конца", fmt.Sprintf("Короткая проверка, адресов: %d", len(r.Addrs())))
	}
	return v("preview_unknown", wire.StatusUnknown, "Превью не проверены", "Короткая проверка не закончилась")
}

// TestedAddrs lists the addresses a finished suite tried to connect to.
func TestedAddrs(done []engine.Done) []netip.Addr {
	d, _ := engine.Find[dnsData](done, "prev.dns")
	var out []netip.Addr
	for _, p := range d.Picks {
		out = append(out, p.Addr)
	}
	return append(out, d.Dead...)
}

// Unmatched lists the ways that only one of two runs has measured.
func Unmatched(a, b []engine.Done) (onlyA, onlyB []string) {
	ways := func(done []engine.Done) []string {
		e, _ := engine.Find[eofData](done, "prev.eof")
		var out []string
		for _, x := range e.all() {
			if stateOf(x) != Untested {
				out = append(out, x.Addr.String()+" "+protoNames[x.last().Proto])
			}
		}
		return out
	}
	in, after := ways(a), ways(b)
	missing := func(from, other []string) []string {
		return slices.DeleteFunc(slices.Clone(from), func(s string) bool { return slices.Contains(other, s) })
	}
	return missing(in, after), missing(after, in)
}

// Snapshot says in a few lines how every way did.
func Snapshot(id, label string, at time.Time, done []engine.Done) wire.Snapshot {
	s := wire.Snapshot{ID: id, Label: label, TakenAt: wire.Stamp(at)}
	e, _ := engine.Find[eofData](done, "prev.eof")
	for i, a := range e.all() {
		s.Fields = append(s.Fields, engine.Text(fmt.Sprintf("path.%d", i+1), a.label()+", "+a.Addr.String(), stateWords(a)))
	}
	return s
}
