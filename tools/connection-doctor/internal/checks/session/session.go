// Package session watches the link to Hub while the window is open. It records
// outages from their first seconds and separately watches ChatSpace previews.
package session

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"time"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/previews"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const maxPreviewEpisodes = 6 // per day

// State is what the window shows.
type State struct {
	Since    time.Time // start of the watch
	Outage   time.Time // zero when the link is fine
	Outages  int
	Previews string // verdict title, empty until known
	Broken   bool   // previews are broken now
}

type Session struct {
	Env    *engine.Env
	Timing Timing
	// Emit receives finished reports. Suite, phase, times and results are set.
	Emit func(engine.Report)
	// OnState is called after every change of State.
	OnState func(State)
	// Heavy is shared with suites started by a button, so that two volume tests
	// never disturb each other.
	Heavy *sync.Mutex

	timeline Timeline
	mu       sync.Mutex
	state    State
	netEvent chan struct{}
	pools    string
}

func New(env *engine.Env, t Timing, heavy *sync.Mutex, emit func(engine.Report), onState func(State)) *Session {
	return &Session{Env: env, Timing: t, Emit: emit, OnState: onState, Heavy: heavy, timeline: Timeline{Ring: t.Ring}, netEvent: make(chan struct{}, 1)}
}

func (s *Session) update(f func(*State)) {
	s.mu.Lock()
	f(&s.state)
	st := s.state
	s.mu.Unlock()
	if s.OnState != nil {
		s.OnState(st)
	}
}

func (s *Session) inOutage() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.state.Outage.IsZero()
}

// Run watches until ctx is done. baseline takes the first network and preview
// snapshots of the preset.
func (s *Session) Run(ctx context.Context, baseline bool) {
	s.update(func(st *State) { st.Since = time.Now() })
	var wg sync.WaitGroup
	w := &Watcher{Env: s.Env, Poll: s.Timing.Poll, OnEvent: func(kind, text string) {
		s.timeline.Add(time.Now(), kind, text)
		select {
		case s.netEvent <- struct{}{}:
		default:
		}
	}}
	wg.Go(func() { w.Run(ctx) })
	wg.Go(func() { s.watchHub(ctx) })
	wg.Go(func() { s.watchPreviews(ctx, baseline) })
	wg.Wait()
}

// --- Hub ---

type episode struct {
	id       string
	started  time.Time
	release  func()
	done     []engine.Done
	verdicts []engine.Verdict
	before   []engine.Done
	sitesAt  time.Time
	gap      bool // the computer slept during the outage
	events   []engine.Event

	// Snapshots run beside the probes, one at a time: a snapshot takes up to
	// 20 seconds, and waiting for it would blur the end of the outage.
	shot  sync.Mutex
	shots sync.WaitGroup
}

func (s *Session) probe(ctx context.Context) Probe {
	cctx, cancel := context.WithTimeout(ctx, s.Timing.ProbeTimeout)
	defer cancel()
	p := Probe{Start: time.Now()}
	f := s.Env.Net.Get(cctx, targets.Get(targets.Hub).Host, targets.PathRobots, netx.FetchOptions{Idle: s.Timing.ProbeTimeout})
	p.End, p.OK, p.Class, p.Stage = time.Now(), f.Reached(), f.Class, f.Stage
	return p
}

func (s *Session) watchHub(ctx context.Context) {
	m := &Machine{T: s.Timing}
	var (
		gap engine.GapDetector
		ep  *episode
	)
	defer func() {
		if ep != nil {
			ep.shots.Wait()
		}
	}()
	gap.Tick(time.Now())
	for {
		p := s.probe(ctx)
		if ctx.Err() != nil {
			return
		}
		if gap.Tick(p.End) {
			m.Woke(p.End)
			s.timeline.Add(p.End, "sleep_gap", "Компьютер спал, это не обрыв")
			if ep != nil {
				ep.gap = true
			}
		} else {
			if p.OK {
				s.timeline.Add(p.End, "probe_ok", fmt.Sprintf("Hub ответил за %d мс", p.End.Sub(p.Start).Milliseconds()))
			} else {
				s.timeline.Add(p.End, "probe_fail", fmt.Sprintf("Hub не ответил: %s, %s", p.Stage, p.Class))
			}
			switch m.Feed(p) {
			case Opened:
				ep = s.open(ctx, m.StartedAt)
			case Changed:
				s.reshoot(ctx, ep)
			case Closed:
				s.close(ctx, ep, m.EndedAt)
				ep = nil
			}
		}
		if ep != nil && time.Since(ep.sitesAt) >= s.Timing.Sites {
			ep.sitesAt = time.Now()
			go s.lookAtSites(ctx)
		}
		// A snapshot may take a while; its time must not look like sleep.
		gap.Tick(time.Now())
		if !sleep(ctx, m.Next()) {
			return
		}
	}
}

func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func (s *Session) open(ctx context.Context, started time.Time) *episode {
	ep := &episode{id: wire.NewEpisodeID(), started: started, release: s.timeline.Hold(), sitesAt: time.Now()}
	s.update(func(st *State) { st.Outage = started; st.Outages++ })
	ep.shot.Lock()
	ep.shots.Go(func() {
		defer ep.shot.Unlock()
		ep.done = engine.Run(ctx, s.Env, network.Checks(), engine.Options{Outage: true})
		ep.verdicts, ep.before = outageVerdicts(ep.done), ep.done
		if ctx.Err() == nil {
			s.Emit(s.hubReport(ep, wire.PhaseOpen, time.Time{}, false))
		}
	})
	return ep
}

// outageVerdicts never says "healthy" about an outage: a snapshot can come late.
func outageVerdicts(done []engine.Done) []engine.Verdict {
	vs := network.Verdicts(done)
	if vs[0].Code == "healthy" {
		vs[0] = engine.Verdict{Code: "short_drop", Status: wire.StatusWarn, Title: "Связь с Hub пропадала ненадолго", Detail: "К моменту подробной проверки она уже вернулась", Checks: vs[0].Checks}
	}
	return vs
}

func (s *Session) reshoot(ctx context.Context, ep *episode) {
	ep.shots.Go(func() {
		ep.shot.Lock()
		defer ep.shot.Unlock()
		done := engine.Run(ctx, s.Env, network.Checks(), engine.Options{Outage: true})
		vs := outageVerdicts(done)
		if ctx.Err() != nil {
			return
		}
		s.timeline.Add(time.Now(), "class_changed", "Сбой выглядит иначе. "+vs[0].Title)
		if vs[0].Code != "short_drop" {
			ep.done, ep.verdicts = done, vs
		}
	})
}

// lookAtSites notes whether other people's sites answer during the outage.
func (s *Session) lookAtSites(ctx context.Context) {
	i := slices.IndexFunc(network.Checks(), func(c engine.Check) bool { return c.Spec().Type == "net.controls" })
	done := engine.Run(ctx, s.Env, network.Checks()[i:i+1], engine.Options{Outage: true})
	r, _ := engine.Find[network.Reach](done, "net.controls")
	up := 0
	for _, p := range r {
		if p.OK {
			up++
		}
	}
	s.timeline.Add(time.Now(), "sites", fmt.Sprintf("Другие сайты: отвечают %d из %d", up, len(r)))
}

func (s *Session) close(ctx context.Context, ep *episode, ended time.Time) {
	s.timeline.Add(ended, "recovered", "Связь с Hub вернулась")
	s.update(func(st *State) { st.Outage = time.Time{} })
	ep.shots.Wait()
	after := engine.Run(ctx, s.Env, network.StateChecks(), engine.Options{})
	r := s.hubReport(ep, wire.PhaseClosed, ended, ep.gap)
	// The report stands on its own even when the opening one never got through.
	r.Snapshots = append(r.Snapshots, network.Snapshot("end", "После обрыва", ended, after))
	if ch := network.Diff(ep.before, after); len(ch) > 0 {
		r.Diffs = []wire.Diff{{From: "start", To: "end", Changes: ch}}
	}
	ep.release()
	if ctx.Err() == nil {
		s.Emit(r)
	}
	select {
	case s.netEvent <- struct{}{}:
	default:
	}
}

func (s *Session) hubReport(ep *episode, phase string, ended time.Time, slept bool) engine.Report {
	return engine.Report{
		Suite: "session", Trigger: wire.TriggerAuto, EpisodeID: ep.id, Phase: phase, StartedAt: ep.started, EndedAt: ended,
		Clock: engine.Clock{Gap: slept}, Done: ep.done, Verdicts: ep.verdicts,
		Snapshots: []wire.Snapshot{network.Snapshot("start", "В начале обрыва", ep.started, ep.before)},
		Events:    s.timeline.Since(ep.started.Add(-s.Timing.Ring)),
	}
}

// FaultNow records the state at the moment somebody says "it hangs". Windows may
// be perfectly healthy then, and that is an answer too.
func (s *Session) FaultNow(ctx context.Context) engine.Report {
	start := time.Now()
	s.timeline.Add(start, "fault_now", "Нажата кнопка «Сбой сейчас»")
	done := engine.Run(ctx, s.Env, network.Checks(), engine.Options{Outage: true})
	vs := network.Verdicts(done)
	light := s.light(ctx)
	switch {
	case light.Err != nil:
	case light.Series.Broken():
		vs = append(vs, engine.Verdict{Code: "preview_cut", Status: wire.StatusFail, Title: "Превью обрываются", Detail: fmt.Sprintf("Доходит %d КБ из %d", light.Series.Body/1000, light.Series.Expected/1000)})
	case light.Series.OK():
		vs = append(vs, engine.Verdict{Code: "preview_ok", Status: wire.StatusOK, Title: "Превью грузятся до конца", Detail: "Проверен один адрес системы"})
	}
	return engine.Report{
		Suite: "session", Trigger: wire.TriggerFault, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(),
		Done: done, Verdicts: vs, Snapshots: []wire.Snapshot{network.Snapshot("now", "Сейчас", start, done)}, Events: s.timeline.Since(start.Add(-s.Timing.Ring)),
	}
}

// --- Previews ---

func (s *Session) light(ctx context.Context) previews.LightResult {
	s.Heavy.Lock()
	defer s.Heavy.Unlock()
	return previews.Light(ctx, s.Env.Net)
}

func (s *Session) previewSuite(ctx context.Context) ([]engine.Done, []engine.Verdict) {
	s.Heavy.Lock()
	defer s.Heavy.Unlock()
	cctx, cancel := context.WithTimeout(ctx, previews.Limit)
	defer cancel()
	done := engine.Run(cctx, s.Env, previews.Checks(), engine.Options{})
	return done, previews.Verdicts(done)
}

func (s *Session) watchPreviews(ctx context.Context, baseline bool) {
	var (
		w     = &previewWatch{limit: maxPreviewEpisodes}
		ep    *episode
		start = time.Now()
	)
	if baseline {
		done, vs := s.previewSuite(ctx)
		if ctx.Err() != nil {
			return
		}
		s.note(vs)
		if confirmed(vs) {
			ep = s.openPreviews(start, done, vs)
			w.opened(start)
		} else {
			s.Emit(engine.Report{Suite: "previews", Trigger: wire.TriggerPreset, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(), Done: done, Verdicts: vs})
		}
		start = time.Now()
		net := engine.Run(ctx, s.Env, network.Checks(), engine.Options{Outage: s.inOutage()})
		if ctx.Err() != nil {
			return
		}
		s.Emit(engine.Report{Suite: "network", Trigger: wire.TriggerPreset, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(), Done: net,
			Verdicts: network.Verdicts(net), Snapshots: []wire.Snapshot{network.Snapshot("now", "При запуске", start, net)}})
	}
	for {
		pause := s.Timing.Previews
		if w.open {
			pause = s.Timing.PreviewsBad
		}
		t := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		case <-s.netEvent:
			t.Stop()
			if !sleep(ctx, s.Timing.Settle) {
				return
			}
			s.drain()
		}
		if s.inOutage() {
			continue // the network itself is down: previews have nothing to add
		}
		at := time.Now()
		r := s.light(ctx)
		if ctx.Err() != nil {
			return
		}
		if r.Pools != "" && r.Pools != s.pools {
			if s.pools != "" {
				s.timeline.Add(at, "preview_pool", "Превью: DNS перешёл на набор "+r.Pools)
			}
			s.pools = r.Pools
		}
		if r.Err != nil {
			continue
		}
		switch w.feed(r.Series.OK(), r.Series.Broken()) {
		case Opened:
			if w.exhausted(at) {
				continue
			}
			done, vs := s.previewSuite(ctx)
			if ctx.Err() != nil || s.inOutage() {
				continue
			}
			s.note(vs)
			if confirmed(vs) {
				ep = s.openPreviews(at, done, vs)
				w.opened(at)
			}
		case Closed:
			s.closePreviews(ep, at)
			ep = nil
		}
	}
}

func (s *Session) drain() {
	select {
	case <-s.netEvent:
	default:
	}
}

func (s *Session) note(vs []engine.Verdict) {
	s.update(func(st *State) { st.Previews, st.Broken = vs[0].Title, confirmed(vs) })
}

// confirmed: broken twice in a row on new connections, not a single hiccup.
func confirmed(vs []engine.Verdict) bool {
	return previews.IsCut(vs) && vs[0].Status == wire.StatusFail
}

func (s *Session) openPreviews(at time.Time, done []engine.Done, vs []engine.Verdict) *episode {
	ep := &episode{id: wire.NewEpisodeID(), started: at, done: done, verdicts: vs}
	s.timeline.Add(at, "previews_broken", vs[0].Title)
	ep.events = s.timeline.Since(at.Add(-s.Timing.Ring))
	s.Emit(engine.Report{Suite: "previews", Trigger: wire.TriggerAuto, EpisodeID: ep.id, Phase: wire.PhaseOpen, StartedAt: at, Done: done, Verdicts: vs, Events: ep.events})
	return ep
}

func (s *Session) closePreviews(ep *episode, at time.Time) {
	s.timeline.Add(at, "previews_ok", "Превью снова грузятся до конца")
	// The timeline has forgotten the middle by now: join the beginning and the end.
	events := slices.Clone(ep.events)
	for _, e := range s.timeline.Since(at.Add(-s.Timing.Ring)) {
		if len(events) == 0 || e.At.After(events[len(events)-1].At) {
			events = append(events, e)
		}
	}
	s.update(func(st *State) { st.Previews, st.Broken = "Превью грузятся до конца", false })
	s.Emit(engine.Report{Suite: "previews", Trigger: wire.TriggerAuto, EpisodeID: ep.id, Phase: wire.PhaseClosed, StartedAt: ep.started, EndedAt: at, Done: ep.done, Verdicts: ep.verdicts, Events: events})
}

// previewWatch opens an episode on a broken download and closes it after two
// good ones in a row.
type previewWatch struct {
	open  bool
	limit int
	good  int
	days  []time.Time
}

func (w *previewWatch) feed(ok, broken bool) Action {
	if !w.open {
		if broken {
			return Opened
		}
		return Nothing
	}
	switch {
	case broken:
		w.good = 0
	case ok:
		if w.good++; w.good >= 2 {
			w.open, w.good = false, 0
			return Closed
		}
	}
	return Nothing
}

func (w *previewWatch) opened(now time.Time) {
	w.open, w.good = true, 0
	w.days = append(w.days, now)
}

// exhausted limits the number of episodes in any 24 hours.
func (w *previewWatch) exhausted(now time.Time) bool {
	w.days = slices.DeleteFunc(w.days, func(t time.Time) bool { return now.Sub(t) > 24*time.Hour })
	return len(w.days) >= w.limit
}
