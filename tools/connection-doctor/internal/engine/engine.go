// Package engine runs independent checks and turns their results into a report.
//
// A new check is one value of type Check, one line in its suite and one sample
// in testdata. Hub, its database and the report viewer stay as they are.
package engine

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

type (
	Field   = wire.Field
	Verdict = wire.Verdict
)

type Privacy string

const (
	PrivacyNet     Privacy = "net"
	PrivacyOS      Privacy = "os"
	PrivacyBrowser Privacy = "browser"
	PrivacyVPN     Privacy = "vpn"
)

type Spec struct {
	Type     string // goes into the report; meaning changed → V+1
	V        int
	Group    string // network | previews
	Title    string
	Privacy  Privacy
	Timeout  time.Duration
	Needs    []string     // types whose Data this check reads; without it the check is skipped
	Platform []string     // empty means every system
	OptIn    bool         // only behind its own button
	Traffic  int64        // upper bound in bytes, shown before the start
	Alone    bool         // moves enough data to disturb others: runs by itself, never during an outage
	Targets  []targets.ID // from the closed catalogue only
}

type CheckError struct{ Class, Stage, Code string }

type Result struct {
	Status  string
	Summary string
	Fields  []Field
	Err     *CheckError
	Target  targets.ID
	// Parts replaces the result by several report rows, e.g. one per address.
	Parts []Result
	// Data is what later checks and the verdicts read. It never leaves the process.
	Data any
}

type Check interface {
	Spec() Spec
	Run(ctx context.Context, env *Env) Result
}

// Func is a check made of a description and a function.
type Func struct {
	S Spec
	F func(ctx context.Context, env *Env) Result
}

func (f Func) Spec() Spec                               { return f.S }
func (f Func) Run(ctx context.Context, env *Env) Result { return f.F(ctx, env) }

// Env is everything a check may touch.
type Env struct {
	Net      *netx.Stack
	Platform platform.Platform
	Edge     netip.Addr // expected address of Hub; invalid when unknown
	Now      func() time.Time
	// ChatGoose is the version Hub last heard from this person's extension.
	ChatGoose string

	mu   sync.Mutex
	data map[string]Result
}

func (e *Env) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

// SetEdge changes the expected address for the runs that start later.
func (e *Env) SetEdge(a netip.Addr) {
	e.mu.Lock()
	e.Edge = a
	e.mu.Unlock()
}

// SetChatGoose changes the known version for the runs that start later.
func (e *Env) SetChatGoose(v string) {
	e.mu.Lock()
	e.ChatGoose = v
	e.mu.Unlock()
}

// fork gives one run its own result board over the same network and system.
func (e *Env) fork() *Env {
	e.mu.Lock()
	defer e.mu.Unlock()
	return &Env{Net: e.Net, Platform: e.Platform, Edge: e.Edge, Now: e.Now, ChatGoose: e.ChatGoose, data: map[string]Result{}}
}

// Dep returns the typed data of a finished check.
func Dep[T any](e *Env, typ string) (T, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	v, ok := e.data[typ].Data.(T)
	return v, ok
}

// Done is a finished check.
type Done struct {
	Spec      Spec
	Result    Result
	StartedAt time.Time
	Took      time.Duration
	Snapshot  string
}

// Find returns the typed data of a check among finished ones.
func Find[T any](done []Done, typ string) (T, bool) {
	for _, d := range done {
		if d.Spec.Type == typ {
			if v, ok := d.Result.Data.(T); ok {
				return v, true
			}
		}
	}
	var zero T
	return zero, false
}

type Options struct {
	Outage bool // skip everything marked Alone
	// Down is asked again before every check marked Alone: an outage may begin
	// while the suite is running.
	Down     func() bool
	Snapshot string
	OnDone   func(Done)
}

const (
	parallel = 4
	grace    = 2 * time.Second
)

// Run executes the checks: up to four light ones at a time, then those marked
// Alone one by one. A check must come after everything it needs. The order of the answer is the order of the input.
func Run(ctx context.Context, env *Env, checks []Check, o Options) []Done {
	env = env.fork()
	out := make([]Done, len(checks))
	finished := make(map[string]chan struct{}, len(checks))
	for _, c := range checks {
		finished[c.Spec().Type] = make(chan struct{})
	}
	exec := func(i int) {
		s := checks[i].Spec()
		d := Done{Spec: s, StartedAt: env.now(), Snapshot: o.Snapshot}
		d.Result = runOne(ctx, env, checks[i], o)
		d.Took = env.now().Sub(d.StartedAt)
		env.mu.Lock()
		env.data[s.Type] = d.Result
		env.mu.Unlock()
		out[i] = d
		close(finished[s.Type])
		if o.OnDone != nil {
			o.OnDone(d)
		}
	}
	// Whatever depends on a check that runs alone waits for the serial phase too.
	serial := make(map[string]bool, len(checks))
	for _, c := range checks {
		s := c.Spec()
		serial[s.Type] = s.Alone || slices.ContainsFunc(s.Needs, func(n string) bool { return serial[n] })
	}
	sem := make(chan struct{}, parallel)
	var wg sync.WaitGroup
	for i, c := range checks {
		s := c.Spec()
		if serial[s.Type] {
			continue
		}
		wg.Go(func() {
			for _, n := range s.Needs {
				if ch := finished[n]; ch != nil {
					<-ch
				}
			}
			sem <- struct{}{}
			defer func() { <-sem }()
			exec(i)
		})
	}
	wg.Wait()
	for i, c := range checks {
		if serial[c.Spec().Type] {
			exec(i)
		}
	}
	return out
}

func runOne(ctx context.Context, env *Env, c Check, o Options) Result {
	s := c.Spec()
	if ctx.Err() != nil {
		return Skip("Проверка остановлена")
	}
	if len(s.Platform) > 0 && !slices.Contains(s.Platform, env.Platform.Info().Platform) {
		return Skip("Не нужна на этой системе")
	}
	if s.Alone && (o.Outage || o.Down != nil && o.Down()) {
		return Skip("Не запускаем во время обрыва")
	}
	for _, n := range s.Needs {
		env.mu.Lock()
		dep, ok := env.data[n]
		env.mu.Unlock()
		if !ok || dep.Status == wire.StatusSkip || dep.Data == nil {
			return Skip("Нет данных предыдущей проверки")
		}
	}
	cctx, cancel := context.WithTimeout(ctx, s.Timeout)
	defer cancel()
	ch := make(chan Result, 1)
	go func() { ch <- Guard(func() Result { return c.Run(cctx, env) }) }()
	select {
	case r := <-ch:
		return r
	case <-cctx.Done():
	}
	// A check that respects its context still gets to report what it measured.
	select {
	case r := <-ch:
		return r
	case <-time.After(grace):
		return Result{Status: wire.StatusUnknown, Summary: "Проверка не уложилась в срок", Err: &CheckError{Class: netx.ClassTimeout, Stage: "run"}}
	}
}

// Guard turns a panic of f into a row of the report. A panic in any goroutine
// would otherwise close the window together with the watch.
func Guard(f func() Result) (r Result) {
	defer func() {
		if p := recover(); p != nil {
			r = Result{Status: wire.StatusUnknown, Summary: "Проверка не сработала", Err: &CheckError{Class: "panic", Stage: "run", Code: fmt.Sprint(p)}}
		}
	}()
	return f()
}

// Group runs the parts of one check at once. A panic in a part comes out of Wait,
// in the goroutine of the check itself, where Guard catches it.
type Group struct {
	wg    sync.WaitGroup
	mu    sync.Mutex
	fault any
}

func (g *Group) Go(f func()) {
	g.wg.Go(func() {
		defer func() {
			if p := recover(); p != nil {
				g.mu.Lock()
				g.fault = p
				g.mu.Unlock()
			}
		}()
		f()
	})
}

func (g *Group) Wait() {
	g.wg.Wait()
	if g.fault != nil {
		panic(g.fault)
	}
}

// Each runs f for every target at once and keeps the order. A part that panics
// spoils its own row and no other.
func Each(ids []targets.ID, f func(targets.Target) Result) []Result {
	out := make([]Result, len(ids))
	var g Group
	for i, id := range ids {
		g.Go(func() {
			out[i] = Guard(func() Result { return f(targets.Get(id)) })
			if out[i].Target == "" {
				out[i].Target = id
			}
		})
	}
	g.Wait()
	return out
}

// FromParts makes one result of several rows; the worst row names the status.
func FromParts(parts []Result, data any) Result {
	status := wire.StatusSkip
	for _, s := range []string{wire.StatusFail, wire.StatusWarn, wire.StatusUnknown, wire.StatusOK, wire.StatusInfo} {
		if slices.ContainsFunc(parts, func(r Result) bool { return r.Status == s }) {
			status = s
			break
		}
	}
	return Result{Status: status, Parts: parts, Data: data}
}

// NewVerdict names a finding and the types of the checks it follows from.
func NewVerdict(code, status, title, detail string, checks ...string) Verdict {
	return Verdict{Code: code, Status: status, Title: title, Detail: detail, Checks: checks}
}

// BySeverity puts the worst verdicts first and keeps the order among equals.
func BySeverity(vs []Verdict) []Verdict {
	order := []string{wire.StatusFail, wire.StatusWarn, wire.StatusUnknown, wire.StatusOK}
	slices.SortStableFunc(vs, func(a, b Verdict) int {
		return slices.Index(order, a.Status) - slices.Index(order, b.Status)
	})
	return vs
}

func Skip(why string) Result { return Result{Status: wire.StatusSkip, Summary: why} }

// Fail builds a failed result from a network error.
func Fail(summary string, err error, stage string) Result {
	return Result{Status: wire.StatusFail, Summary: summary, Err: &CheckError{Class: netx.Classify(err), Stage: netx.StageOf(err, stage)}}
}

// Decimal writes a number the way people read it in Russian: 11,1.
func Decimal(x float64) string {
	return strings.Replace(strconv.FormatFloat(x, 'f', 1, 64), ".", ",", 1)
}

// Field constructors.

func Text(key, label, v string) Field { return Field{Key: key, Label: label, Kind: "text", Value: v} }
func Bool(key, label string, v bool) Field {
	return Field{Key: key, Label: label, Kind: "bool", Value: v}
}
func Number(key, label string, v int64) Field {
	return Field{Key: key, Label: label, Kind: "number", Value: v}
}
func Bytes(key, label string, v int64) Field {
	return Field{Key: key, Label: label, Kind: "bytes", Value: v}
}
func IP(key, label string, v netip.Addr) Field {
	return Field{Key: key, Label: label, Kind: "ip", Value: v.String()}
}
func IPs(key, label string, v []netip.Addr) Field {
	list := make([]string, len(v))
	for i, a := range v {
		list[i] = a.String()
	}
	return Field{Key: key, Label: label, Kind: "ip", Value: list}
}
func Millis(key, label string, d time.Duration) Field {
	return Field{Key: key, Label: label, Kind: "duration_ms", Value: d.Milliseconds()}
}

// Tone colours a field: good, warn, bad, muted.
func Tone(f Field, tone string) Field { f.Tone = tone; return f }

// GapDetector notices that the computer slept. macOS stops the monotonic clock
// during sleep and Windows does not, so both clocks are compared.
type GapDetector struct{ last time.Time }

const gapLimit = 45 * time.Second

// Tick reports whether more than 45 seconds passed since the previous tick.
func (g *GapDetector) Tick(now time.Time) bool {
	last := g.last
	g.last = now
	if last.IsZero() {
		return false
	}
	return now.Sub(last) > gapLimit || now.Round(0).Sub(last.Round(0)) > gapLimit
}
