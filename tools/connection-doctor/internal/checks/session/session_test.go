package session

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

type span struct{ from, to time.Duration }

// replay runs the machine over a day where Hub is down during the given spans.
func replay(down []span, total time.Duration) []span {
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	m := &Machine{T: DefaultTiming()}
	var out []span
	for t := time.Duration(0); t < total; {
		p := Probe{Start: base.Add(t), OK: true}
		for _, d := range down {
			if t >= d.from && t < d.to {
				p.OK, p.Stage, p.Class = false, "connect", "timeout"
			}
		}
		if t += 80 * time.Millisecond; !p.OK {
			t += 4*time.Second - 80*time.Millisecond
		}
		p.End = base.Add(t)
		if m.Feed(p) == Closed {
			out = append(out, span{m.StartedAt.Sub(base), m.EndedAt.Sub(base)})
		}
		t += m.Next()
	}
	return out
}

// The evening of 22.12: two outages, 209 and 267 seconds long.
func TestReplayTwoOutages(t *testing.T) {
	down := []span{{613 * time.Second, 822 * time.Second}, {1500 * time.Second, 1767 * time.Second}}
	got := replay(down, time.Hour)
	if len(got) != 2 {
		t.Fatalf("episodes: %v", got)
	}
	for i, want := range []time.Duration{209 * time.Second, 267 * time.Second} {
		if d := (got[i].to - got[i].from) - want; d.Abs() > 15*time.Second {
			t.Errorf("episode %d lasts %v, want about %v", i, got[i].to-got[i].from, want)
		}
	}
}

func TestMachineEdges(t *testing.T) {
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	at := func(s float64, ok bool, class string) Probe {
		p := base.Add(time.Duration(s * float64(time.Second)))
		return Probe{Start: p, End: p, OK: ok, Stage: "connect", Class: class}
	}
	if got := replay([]span{{600 * time.Second, 603 * time.Second}}, 30*time.Minute); len(got) != 0 {
		t.Errorf("one lost request is not an outage: %v", got)
	}
	m := &Machine{T: DefaultTiming()}
	if m.Feed(at(0, false, "timeout")) != Nothing || m.Feed(at(21, false, "timeout")) != Nothing {
		t.Error("two failures 21 s apart must not open an outage")
	}
	if m.Next() != m.T.Confirm {
		t.Error("a failure is repeated after two seconds")
	}
	if m.Feed(at(23, false, "timeout")) != Opened || !m.StartedAt.Equal(at(21, false, "").Start) {
		t.Errorf("outage starts at %v", m.StartedAt)
	}
	if m.Feed(at(40, false, "refused")) != Nothing || m.Feed(at(90, false, "refused")) != Changed || m.Feed(at(100, false, "timeout")) != Nothing {
		t.Error("another kind of failure is worth a snapshot at most once a minute")
	}
	if m.Feed(at(110, true, "")) != Nothing || m.Feed(at(113, true, "")) != Nothing || m.Feed(at(114, false, "timeout")) != Nothing {
		t.Error("successes closer than five seconds do not close an outage")
	}
	if m.Feed(at(120, true, "")) != Nothing || m.Feed(at(125, true, "")) != Closed || !m.EndedAt.Equal(at(120, true, "").End) {
		t.Errorf("outage ends at %v", m.EndedAt)
	}
	m.Woke(base.Add(1000 * time.Second))
	if m.Feed(at(1001, false, "timeout")) != Nothing || m.Feed(at(1006, false, "timeout")) != Nothing {
		t.Error("the network gets 20 seconds to come back after sleep")
	}
}

func TestGapDetector(t *testing.T) {
	var g engine.GapDetector
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	if g.Tick(base) || g.Tick(base.Add(44*time.Second)) || !g.Tick(base.Add(100*time.Second)) || g.Tick(base.Add(110*time.Second)) {
		t.Error("only a pause over 45 seconds counts as sleep")
	}
}

func TestTimelineKeepsTwoMinutesBeforeAnOutage(t *testing.T) {
	tl := Timeline{Ring: 120 * time.Second}
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	add := func(s int) { tl.Add(base.Add(time.Duration(s)*time.Second), "probe_ok", fmt.Sprint(s)) }
	for s := 0; s <= 600; s += 10 {
		add(s)
	}
	release := tl.Hold()
	for s := 610; s <= 1200; s += 10 {
		add(s)
	}
	got := tl.Since(base)
	if got[0].Text != "480" || got[len(got)-1].Text != "1200" {
		t.Errorf("kept %s…%s", got[0].Text, got[len(got)-1].Text)
	}
	release()
	add(1210)
	if got = tl.Since(base); got[0].Text != "1090" {
		t.Errorf("after the outage kept from %s", got[0].Text)
	}
}

func TestPreviewWatchLimits(t *testing.T) {
	w := previewWatch{limit: 6}
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	for range 6 {
		if w.exhausted(now) || w.feed(now, false, true) != Opened {
			t.Fatal("episode refused too early")
		}
		w.opened(now)
		if w.feed(now, true, false) != Nothing || w.feed(now, false, true) != Nothing || w.feed(now.Add(time.Minute), true, false) != Nothing || w.feed(now, false, false) != Nothing || w.feed(now.Add(3*time.Minute), true, false) != Closed {
			t.Fatal("two good downloads in a row ask for the final check")
		}
		if !w.since.Equal(now.Add(time.Minute)) {
			t.Error("the end is the first of the good downloads")
		}
		now = now.Add(time.Hour)
	}
	if !w.exhausted(now) || w.exhausted(now.Add(24*time.Hour)) {
		t.Error("six episodes a day")
	}
	// The final check has seen a cut: the next one waits for twice as many.
	w.reopen()
	for i := range 4 {
		if got, want := w.feed(now, true, false), map[bool]Action{true: Closed}[i == 3]; got != want {
			t.Errorf("download %d after a failed check: %v", i+1, got)
		}
	}
}

// previewBed is a computer where the system pool works, and Firefox may be led to
// another one by the HTTPS record.
func previewBed(t *testing.T) (*testbed.Bed, *engine.Env, *atomic.Bool) {
	hub, good, spare := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5"), netip.MustParseAddr("104.26.8.144")
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host: {hub}, targets.Get(targets.DiagCom).Host: {hub},
		targets.Get(targets.Chat).Host: {good}, targets.Get(targets.Previews).Host: {good},
	})
	var cut atomic.Bool
	b.Rule = func(dst netip.Addr, sni string) testbed.Path {
		if cut.Load() && dst == spare && sni == targets.Get(targets.Previews).Host {
			return testbed.Path{CutAfter: 16 << 10, HTTP1Whole: true}
		}
		return testbed.Path{}
	}
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, Hints: []netip.Addr{spare}, AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true}}}
	return b, &engine.Env{Net: b.Stack(), Platform: sys}, &cut
}

func quickPreviews() Timing {
	return Timing{Probe: time.Hour, ProbeTimeout: time.Second, Confirm: time.Hour, Window: time.Second, Recover: time.Second, Sites: time.Hour, Reshoot: time.Hour,
		WakeGrace: time.Millisecond, Ring: time.Minute, Poll: time.Hour, Settle: time.Millisecond, Previews: 20 * time.Millisecond, PreviewsBad: 20 * time.Millisecond}
}

// The bug both reviewers found: the system pool is fine over both protocols, the spare
// one is cut over HTTP/2. Downloads from the system pool must not end the episode.
func TestPreviewEpisodeEndsWhereItBegan(t *testing.T) {
	t.Parallel()
	_, env, cut := previewBed(t)
	cut.Store(true)
	reports := make(chan engine.Report, 20)
	s := New(env, quickPreviews(), &sync.Mutex{}, func(r engine.Report) { reports <- r }, nil)
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx, true); close(finished) }()
	defer func() { cancel(); <-finished }()

	next := func(suite string) engine.Report {
		t.Helper()
		for {
			select {
			case r := <-reports:
				if r.Suite == suite {
					return r
				}
			case <-time.After(40 * time.Second):
				t.Fatal("no report")
			}
		}
	}
	open := next("previews")
	if open.Phase != wire.PhaseOpen || open.Verdicts[0].Code != "preview_unstable" {
		t.Fatalf("%s %+v", open.Phase, open.Verdicts)
	}
	next("network")
	select {
	case r := <-reports:
		t.Fatalf("%s %s: closed while the spare pool is still cut", r.Suite, r.Phase)
	case <-time.After(2 * time.Second):
	}
	mended := time.Now()
	cut.Store(false)
	closed := next("previews")
	if closed.Phase != wire.PhaseClosed || closed.EpisodeID != open.EpisodeID || closed.EndedAt.Before(mended) {
		t.Fatalf("closed report: %s, ended %v, mended %v", closed.Phase, closed.EndedAt, mended)
	}
	if v := closed.Verdicts; v[0].Code != "preview_unstable" || v[0].Status != wire.StatusFail || v[len(v)-1].Code != "preview_ok" || slices.ContainsFunc(v, func(v engine.Verdict) bool { return v.Code == "preview_path_gone" }) {
		t.Errorf("verdicts %+v", v)
	}
	fresh := 0
	for _, d := range closed.Done {
		if d.Spec.Type != "prev.eof" {
			continue
		}
		if d.StartedAt.Before(mended) {
			t.Error("the numbers are those of the beginning")
		}
		for _, p := range d.Result.Parts {
			if fresh++; p.Status != wire.StatusOK {
				t.Errorf("%s", p.Summary)
			}
		}
	}
	if fresh != 4 || len(closed.Snapshots) != 2 || len(closed.Diffs) != 1 {
		t.Errorf("%d fresh rows, %d snapshots, %d diffs", fresh, len(closed.Snapshots), len(closed.Diffs))
	}
	closed.Preset, closed.App = "outage", engine.AppInfo("1.4.0", "win32", platform.Info{Platform: "windows"})
	if _, err := wire.SanitizeAndValidate(closed.Envelope()); err != nil {
		t.Error(err)
	}
}

// The broken address leaves DNS: that is another network, not a repair.
func TestVanishedAddressIsNotCalledMended(t *testing.T) {
	t.Parallel()
	_, env, cut := previewBed(t)
	cut.Store(true)
	reports := make(chan engine.Report, 20)
	s := New(env, quickPreviews(), &sync.Mutex{}, func(r engine.Report) {
		if r.Suite == "previews" {
			reports <- r
		}
	}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx, true); close(finished) }()
	defer func() { cancel(); <-finished }()
	<-reports
	env.Platform.(*platform.Fake).Change(func(f *platform.Fake) { f.Hints = nil })
	select {
	case r := <-reports:
		if r.Phase != wire.PhaseClosed || !slices.ContainsFunc(r.Verdicts, func(v engine.Verdict) bool { return v.Code == "preview_path_gone" }) {
			t.Errorf("%s %+v", r.Phase, r.Verdicts)
		}
	case <-time.After(40 * time.Second):
		t.Fatal("no report")
	}
}

// A clean start proves nothing about the spare pool an hour later. And past the daily
// limit no report goes out, but the window must not stay green.
func TestSparePoolIsWatchedAndTheWindowTellsTheTruth(t *testing.T) {
	t.Parallel()
	_, env, cut := previewBed(t)
	var (
		mu     sync.Mutex
		state  State
		phases []string
	)
	s := New(env, quickPreviews(), &sync.Mutex{}, func(r engine.Report) {
		mu.Lock()
		defer mu.Unlock()
		if r.Suite == "previews" {
			phases = append(phases, r.Phase)
		}
	}, func(st State) {
		mu.Lock()
		defer mu.Unlock()
		state = st
	})
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx, false); close(finished) }()
	defer func() { cancel(); <-finished }()
	broken := func(want bool) {
		t.Helper()
		for end := time.Now().Add(40 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			mu.Lock()
			got := state
			mu.Unlock()
			if got.Broken == want {
				return
			}
			if time.Now().After(end) {
				t.Fatalf("the window says %+v", got)
			}
		}
	}
	for range maxPreviewEpisodes + 1 {
		cut.Store(true)
		broken(true)
		cut.Store(false)
		broken(false)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(phases) != 2*maxPreviewEpisodes {
		t.Errorf("%d reports about %d episodes: %v", len(phases), maxPreviewEpisodes, phases)
	}
}

// Leaving gives up a check at once, but sees an open episode to its end.
func TestLeave(t *testing.T) {
	t.Parallel()
	_, env, cut := previewBed(t)
	cut.Store(true)
	reports := make(chan engine.Report, 20)
	s := New(env, quickPreviews(), &sync.Mutex{}, func(r engine.Report) {
		if r.Suite == "previews" {
			reports <- r
		}
	}, nil)
	leave, finished := make(chan struct{}), make(chan struct{})
	go func() { s.RunUntil(context.Background(), leave, true); close(finished) }()
	<-reports
	close(leave)
	select {
	case <-finished:
		t.Fatal("left in the middle of an episode")
	case <-time.After(300 * time.Millisecond):
	}
	cut.Store(false)
	if r := <-reports; r.Phase != wire.PhaseClosed {
		t.Errorf("%s", r.Phase)
	}
	<-finished

	finished = make(chan struct{})
	start := time.Now()
	go func() { s.RunUntil(context.Background(), leave, true); close(finished) }()
	<-finished
	if len(reports) != 0 || time.Since(start) > 3*time.Second {
		t.Errorf("%d reports, left after %v", len(reports), time.Since(start))
	}
}

// Another check holds the line for minutes. The fault is now.
func TestFaultNowWaitsForNobody(t *testing.T) {
	t.Parallel()
	_, env, cut := previewBed(t)
	cut.Store(true)
	heavy := &sync.Mutex{}
	heavy.Lock()
	s := New(env, quickPreviews(), heavy, nil, nil)
	start := time.Now()
	r := s.FaultNow(context.Background())
	if time.Since(start) > 15*time.Second {
		t.Errorf("took %v", time.Since(start))
	}
	if r.Trigger != wire.TriggerFault || r.Verdicts[0].Code != "preview_cut" || r.Verdicts[1].Code != "healthy" {
		t.Errorf("the worst comes first: %+v", r.Verdicts)
	}
	if last := r.Done[len(r.Done)-1]; last.Spec.Type != "prev.light" || len(last.Result.Parts) != 2 {
		t.Errorf("no numbers: %+v", last)
	}
}

// The whole watchdog against a server that disappears and comes back.
func TestOutageIsReportedTwice(t *testing.T) {
	t.Parallel()
	hub, chat := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5")
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host:      {hub},
		targets.Get(targets.Chat).Host:     {chat},
		targets.Get(targets.Previews).Host: {chat},
	})
	var down atomic.Bool
	b.Rule = func(dst netip.Addr, _ string) testbed.Path {
		return testbed.Path{Silent: down.Load() && dst == hub, Refuse: down.Load() && dst == hub}
	}
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows"}, AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true}}}
	env := &engine.Env{Net: b.Stack(), Platform: sys}
	reports := make(chan engine.Report, 10)
	tm := Timing{Probe: 60 * time.Millisecond, ProbeTimeout: time.Second, Confirm: 20 * time.Millisecond, Window: 2 * time.Second, Recover: 40 * time.Millisecond,
		Sites: 50 * time.Millisecond, Reshoot: time.Minute, WakeGrace: time.Millisecond, Ring: time.Minute, Poll: 10 * time.Millisecond, Settle: time.Hour, Previews: time.Hour, PreviewsBad: time.Hour}
	s := New(env, tm, &sync.Mutex{}, func(r engine.Report) { reports <- r }, nil)
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx, false); close(finished) }()
	defer func() { cancel(); <-finished }()

	time.Sleep(300 * time.Millisecond)
	sys.Change(func(f *platform.Fake) {
		f.AdapterList = append(f.AdapterList, platform.Adapter{Index: 7, Driver: "WireGuard Tunnel", Type: platform.TypeTunnel, VPN: true, V4: true})
		f.RouteIndex = func(netip.Addr) int { return 7 }
	})
	time.Sleep(100 * time.Millisecond)
	down.Store(true)

	next := func() engine.Report {
		select {
		case r := <-reports:
			return r
		case <-time.After(20 * time.Second):
			t.Fatal("no report")
			panic("unreachable")
		}
	}
	open := next()
	if open.Phase != wire.PhaseOpen || open.Verdicts[0].Code != "ip_or_route" {
		t.Fatalf("open report: %s %+v", open.Phase, open.Verdicts)
	}
	time.Sleep(200 * time.Millisecond)
	down.Store(false)
	closed := next()
	if closed.Phase != wire.PhaseClosed || closed.EpisodeID != open.EpisodeID || closed.EndedAt.Before(closed.StartedAt) {
		t.Fatalf("closed report: %+v", closed)
	}
	if closed.Verdicts[0].Code != "ip_or_route" || len(closed.Snapshots) != 2 || len(closed.Done) != len(open.Done) {
		t.Error("the closing report must stand on its own")
	}
	kinds := map[string]int{}
	order := []string{}
	for _, e := range closed.Events {
		if kinds[e.Kind]++; kinds[e.Kind] == 1 {
			order = append(order, e.Kind)
		}
	}
	for _, k := range []string{"probe_ok", "adapter_up", "route_changed", "probe_fail", "sites", "recovered"} {
		if kinds[k] == 0 {
			t.Errorf("no %s in the timeline: %v", k, order)
		}
	}
	if slices.Index(order, "adapter_up") > slices.Index(order, "probe_fail") {
		t.Errorf("the adapter came before the outage: %v", order)
	}
	closed.Preset, closed.App = "outage", engine.AppInfo("0.1.0", "win32", sys.Info())
	if _, err := wire.SanitizeAndValidate(closed.Envelope()); err != nil {
		t.Error(err)
	}
}
