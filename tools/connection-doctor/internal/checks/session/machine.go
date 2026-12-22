package session

import (
	"slices"
	"sync"
	"time"

	"connection-doctor/internal/engine"
)

// Timing of the watchdog. Tests shrink it.
type Timing struct {
	Probe        time.Duration // between probes
	ProbeTimeout time.Duration
	Confirm      time.Duration // pause before repeating a failed probe
	Window       time.Duration // two failures within it open an outage
	Recover      time.Duration // two successes at least this far apart close it
	Sites        time.Duration // between looks at other sites during an outage
	Reshoot      time.Duration // between full snapshots during an outage
	WakeGrace    time.Duration // failures right after sleep do not count
	Ring         time.Duration // how much history before an outage is kept
	Poll         time.Duration // fallback look at adapters and routes
	Settle       time.Duration // pause after a network change before testing previews
	Previews     time.Duration // between light preview downloads
	PreviewsBad  time.Duration // the same while previews are broken
}

func DefaultTiming() Timing {
	return Timing{
		Probe: 10 * time.Second, ProbeTimeout: 4 * time.Second, Confirm: 2 * time.Second, Window: 20 * time.Second,
		Recover: 5 * time.Second, Sites: 30 * time.Second, Reshoot: time.Minute, WakeGrace: 20 * time.Second,
		Ring: 120 * time.Second, Poll: 2 * time.Second, Settle: 5 * time.Second,
		Previews: 10 * time.Minute, PreviewsBad: 2 * time.Minute,
	}
}

// Probe is one light request to Hub on a new connection.
type Probe struct {
	Start, End time.Time
	OK         bool // response headers arrived, whatever the status
	Class      string
	Stage      string
}

type Action int

const (
	Nothing Action = iota
	Opened         // an outage has begun
	Closed         // it is over
	Changed        // it goes on, but fails in another way now
)

// Machine decides when an outage starts and ends. It has no clock and no I/O.
type Machine struct {
	T Timing

	Open      bool
	StartedAt time.Time // start of the first failed probe
	EndedAt   time.Time // end of the first successful one

	fails   []Probe
	okSince time.Time
	kind    string
	shotAt  time.Time
	mute    time.Time
	lastOK  bool
}

// Feed takes the next probe.
func (m *Machine) Feed(p Probe) Action {
	m.lastOK = p.OK
	if m.Open {
		return m.feedOpen(p)
	}
	if p.OK || p.Start.Before(m.mute) {
		return Nothing
	}
	m.fails = append(m.fails, p)
	for len(m.fails) > 0 && p.Start.Sub(m.fails[0].Start) > m.T.Window {
		m.fails = m.fails[1:]
	}
	if len(m.fails) < 2 {
		return Nothing
	}
	m.Open, m.StartedAt, m.EndedAt = true, m.fails[0].Start, time.Time{}
	m.kind, m.shotAt, m.okSince, m.fails = p.Stage+"/"+p.Class, p.End, time.Time{}, nil
	return Opened
}

func (m *Machine) feedOpen(p Probe) Action {
	if !p.OK {
		m.okSince = time.Time{}
		if k := p.Stage + "/" + p.Class; k != m.kind && p.End.Sub(m.shotAt) >= m.T.Reshoot {
			m.kind, m.shotAt = k, p.End
			return Changed
		}
		return Nothing
	}
	if m.okSince.IsZero() {
		m.okSince = p.End
		return Nothing
	}
	if p.End.Sub(m.okSince) < m.T.Recover {
		return Nothing
	}
	m.Open, m.EndedAt = false, m.okSince
	return Closed
}

// Woke tells the machine that the computer slept: whatever failed meanwhile is
// not an outage, and the network gets a moment to come back.
func (m *Machine) Woke(now time.Time) {
	m.fails, m.okSince = nil, time.Time{}
	m.mute = now.Add(m.T.WakeGrace)
}

// Next is the pause before the next probe.
func (m *Machine) Next() time.Duration {
	switch {
	case !m.Open && !m.lastOK && len(m.fails) > 0:
		return m.T.Confirm
	case m.Open && m.lastOK:
		return m.T.Recover
	}
	return m.T.Probe
}

// Timeline keeps recent events. Until an outage it forgets everything older than
// the ring; from then on it keeps all, so the cause stays in the report.
type Timeline struct {
	Ring time.Duration

	mu     sync.Mutex
	events []engine.Event
	held   int
}

const timelineMax = 3000

func (t *Timeline) Add(at time.Time, kind, text string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events = append(t.events, engine.Event{At: at, Kind: kind, Text: text})
	if t.held == 0 {
		for len(t.events) > 0 && at.Sub(t.events[0].At) > t.Ring {
			t.events = t.events[1:]
		}
	}
	if len(t.events) > timelineMax {
		// A day-long outage: thin out the middle, keep the beginning and the end.
		t.events = append(t.events[:timelineMax/3:timelineMax/3], t.events[timelineMax/3+100:]...)
	}
}

// Hold stops forgetting until the matching release.
func (t *Timeline) Hold() (release func()) {
	t.mu.Lock()
	t.held++
	t.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			t.held--
			t.mu.Unlock()
		})
	}
}

// Since returns the events from the given moment on.
func (t *Timeline) Since(from time.Time) []engine.Event {
	t.mu.Lock()
	defer t.mu.Unlock()
	var out []engine.Event
	for _, e := range t.events {
		if !e.At.Before(from) {
			out = append(out, e)
		}
	}
	// A recovery is noted later than it happened.
	slices.SortStableFunc(out, func(a, b engine.Event) int { return a.At.Compare(b.At) })
	return out
}
