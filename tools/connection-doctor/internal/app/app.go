// Package app ties the suites, the ticket, the queue and the window together.
package app

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"connection-doctor/internal/checks/abdiff"
	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/session"
	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/checks/vpnprobe"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// Line is one entry of the journal in the window.
type Line struct {
	At   time.Time
	Text []string
}

// View is everything the window shows. It is a copy: windows never share state
// with the engine.
type View struct {
	Version  string
	Subject  string
	Ticket   string // only the beginning of the code
	Preset   string // what the link asks for
	Watch    session.State
	Busy     string // the running suite, in words
	Fault    bool   // the button "it hangs now" is at work, beside everything else
	Wizard   abdiff.Stage
	Delivery wire.SendState
	Held     int // reports waiting for a ticket
	Lines    []Line
	Reports  []Kept // of this window, the newest last
	Revoked  bool
	VPNNodes int // our servers this ticket may try
	// A newer version of Doctor and the page to get it from. The page's address
	// carries the whole ticket, so it goes to the browser and never on the screen.
	UpdateVersion string
	UpdateURL     string
}

type App struct {
	Version string
	UI      string
	Env     *engine.Env
	// Changed is called after every change of the view. It must not block.
	Changed func()

	ctx    context.Context
	wg     sync.WaitGroup
	heavy  sync.Mutex
	sess   *session.Session
	sender *wire.Sender
	client *wire.Client
	box    *wire.Outbox
	mu     sync.Mutex
	ticket string
	preset string
	newest release
	clock  engine.Clock
	view   View
	held   []held
	next   chan struct{} // the comparison goes on: past the offer, then to the second step
	tunnel chan struct{} // the offer of the comparison to try our VPN is taken
	flow   stream.Timing // these two are replaced in tests
	steps  abdiff.Timing

	window bool            // presets start by themselves only in a window
	own    *presetRun      // what the window does by itself now
	ran    map[string]bool // presets that have been started already
	duty   sync.Mutex      // one watch at a time
	onDuty string          // the preset the watch belongs to
}

// presetRun is one start of a preset.
type presetRun struct {
	name   string
	cancel context.CancelFunc // of its suites
	leave  chan struct{}      // closed: the watch ends too, but after an open episode
	done   chan struct{}
}

type held struct {
	env  *wire.Envelope
	body []byte
}

const heldMax = 20

type Config struct {
	Version  string
	UI       string
	Edge     string
	Ticket   string
	Preset   string
	Platform platform.Platform
	Net      *netx.Stack
}

func New(c Config) *App {
	if c.Net == nil {
		c.Net = netx.New(c.Version)
	}
	a := &App{Version: c.Version, UI: c.UI, Env: &engine.Env{Net: c.Net, Platform: c.Platform}, ticket: c.Ticket, preset: c.Preset, ran: map[string]bool{}, flow: stream.DefaultTiming(), steps: abdiff.DefaultTiming()}
	if a.preset == "" {
		a.preset = DefaultPreset
	}
	if e, ok := targets.Edge(c.Edge); ok {
		a.Env.Edge = e
	}
	a.view = View{Version: c.Version, Ticket: wire.TicketHint(c.Ticket)}
	a.client = &wire.Client{HTTP: c.Net.APIClient(), UserAgent: c.Net.UserAgent}
	return a
}

// Start opens the queue and begins delivery. watch is for a window: it also
// starts the preset and looks for a newer version.
func (a *App) Start(ctx context.Context, watch bool) {
	a.ctx, a.window = ctx, watch
	pending := "" // without a folder of our own the queue lives in memory
	if dir, err := a.Env.Platform.DataDir(); err == nil {
		pending = filepath.Join(dir, "pending")
	}
	a.box = wire.NewOutbox(pending)
	a.sender = wire.NewSender(a.box, a.client, a.Ticket, func(s wire.SendState) {
		a.edit(func(v *View) { v.Delivery, v.Revoked = s, s.State == wire.DeliveryRevoked })
	})
	a.sender.OnReport = func(e wire.Entry, d wire.Delivery) { a.delivered(reportID(e.EpisodeID, e.Phase), d) }
	if t := a.Ticket(); t != "" {
		a.keepPending(t)
	}
	a.wg.Go(func() { a.sender.Run(ctx) })
	if watch {
		a.wg.Go(func() { a.checkUpdate(ctx) })
	}
	a.meet(ctx)
}

// Wait returns when every goroutine has stopped after ctx ended.
func (a *App) Wait() { a.wg.Wait() }

// hubPatience is how long a preset waits for Hub: its word wins over the file name.
const hubPatience = 4 * time.Second

// meet introduces the ticket to Hub and starts what the ticket was issued for.
func (a *App) meet(ctx context.Context) {
	answered := make(chan struct{})
	if t := a.Ticket(); t == "" {
		close(answered)
	} else {
		a.wg.Go(func() { defer close(answered); a.introduce(ctx, t) })
	}
	if !a.window {
		return
	}
	a.wg.Go(func() {
		late := false
		select {
		case <-ctx.Done():
			return
		case <-answered:
		case <-time.After(hubPatience):
			late = true
		}
		a.wg.Go(func() { a.follow(ctx) })
		if !late {
			return
		}
		select {
		case <-ctx.Done():
		case <-answered:
			a.follow(ctx) // Hub may have named another preset
		}
	})
}

// follow starts the preset of the ticket. What the window has been doing by itself
// gives way to it; what a person has started does not. Suites run once for each preset,
// and a watch that was stopped starts again.
func (a *App) follow(ctx context.Context) {
	a.mu.Lock()
	name, before := a.preset, a.own
	watches := presets[name].watch || presets[name].suites[0] == SuiteSession
	if before != nil && before.name == name || a.ran[name] && !watches {
		a.mu.Unlock()
		return
	}
	a.ran[name] = true
	work, cancel := context.WithCancel(ctx)
	me := &presetRun{name: name, cancel: cancel, leave: make(chan struct{}), done: make(chan struct{})}
	a.own = me
	a.mu.Unlock()
	defer close(me.done)
	defer cancel()

	if before != nil {
		before.cancel()
		close(before.leave)
		select {
		case <-before.done:
		case <-ctx.Done():
		case <-time.After(5 * time.Second): // it stays to see the end of an outage
		}
	}
	p := presets[name]
	switch p.suites[0] {
	case SuiteSession:
		a.stayOnDuty(ctx, me, name, true)
	case SuiteABVPN:
		if a.beginSoon(work, comparing) {
			a.compare(work, wire.TriggerPreset, false)
			a.end()
		}
	default:
		if a.beginSoon(work, "Начинаю") {
			for _, id := range p.suites {
				a.suite(work, id, wire.TriggerPreset)
			}
			a.end()
		}
		if p.watch && work.Err() == nil {
			a.stayOnDuty(ctx, me, name, false)
		}
	}
}

func (a *App) stayOnDuty(ctx context.Context, me *presetRun, preset string, baseline bool) {
	s := a.Session()
	a.duty.Lock() // the previous watch may be waiting for the end of an outage
	defer a.duty.Unlock()
	a.mu.Lock()
	a.onDuty = preset
	a.mu.Unlock()
	s.RunUntil(ctx, me.leave, baseline)
}

// Session returns the watchdog, creating it on first use.
func (a *App) Session() *session.Session {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sess == nil {
		a.sess = session.New(a.Env, session.DefaultTiming(), &a.heavy, func(r engine.Report) {
			a.mu.Lock()
			r.Preset = a.onDuty
			a.mu.Unlock()
			a.Publish(r)
		}, func(s session.State) {
			back := false
			a.edit(func(v *View) {
				back = !v.Watch.Outage.IsZero() && s.Outage.IsZero()
				v.Watch = s
			})
			if back && a.sender != nil {
				a.sender.Kick()
			}
		})
	}
	return a.sess
}

func (a *App) Ticket() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ticket
}

func (a *App) View() View {
	a.mu.Lock()
	defer a.mu.Unlock()
	v := a.view
	v.Lines, v.Reports = slices.Clone(v.Lines), slices.Clone(v.Reports)
	v.Held, v.Preset = len(a.held), a.preset
	if a.newest.version != "" {
		v.UpdateVersion, v.UpdateURL = a.newest.version, a.newest.page
		if a.ticket != "" {
			v.UpdateURL += "#" + a.ticket
		}
	}
	return v
}

func (a *App) edit(f func(*View)) {
	a.mu.Lock()
	f(&a.view)
	a.mu.Unlock()
	if a.Changed != nil {
		a.Changed()
	}
}

const maxLines = 200

func (a *App) log(at time.Time, text ...string) {
	a.edit(func(v *View) {
		v.Lines = append(v.Lines, Line{At: at, Text: text})
		if len(v.Lines) > maxLines {
			v.Lines = v.Lines[1:]
		}
	})
}

// introduce shows the ticket to Hub and repeats in the background while Hub is
// unreachable. The checks do not wait for the answer.
func (a *App) introduce(ctx context.Context, ticket string) {
	delay := 5 * time.Second
	for ctx.Err() == nil && ticket == a.Ticket() {
		s, err := a.client.OpenSession(ctx, ticket)
		if ctx.Err() != nil || ticket != a.Ticket() {
			return // a newer ticket has its own goroutine
		}
		if errors.Is(err, wire.ErrTicketRejected) {
			a.edit(func(v *View) { v.Revoked = true })
		} else if err == nil {
			a.accept(s)
		}
		if err == nil || errors.Is(err, wire.ErrTicketRejected) {
			return
		}
		t := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		delay = min(2*delay, 2*time.Minute)
	}
}

func (a *App) accept(s *wire.Session) {
	a.mu.Lock()
	if off, ok := s.ClockOffset(); ok {
		a.clock.Known, a.clock.Offset = true, off
	}
	if wire.KnownPreset(s.Preset) {
		a.preset = s.Preset
	}
	a.mu.Unlock()
	if e, ok := targets.Edge(s.EdgeIPv4); ok {
		a.Env.SetEdge(e)
	}
	if s.ChatGooseSeen != nil {
		a.Env.SetChatGoose(s.ChatGooseSeen.Version)
	}
	a.edit(func(v *View) { v.Subject, v.Revoked, v.VPNNodes = s.SubjectName(), false, len(s.VPNProbes) })
}

// UseTicket accepts a pasted code or a whole link. Reports made without any code are
// sent under it; those of an older code are not. In a window it also starts what the
// code was issued for: on a Mac this is the only way a code gets in.
func (a *App) UseTicket(text string) bool {
	ticket, preset := wire.ParseTicket(text)
	if ticket == "" {
		return false
	}
	a.mu.Lock()
	a.ticket = ticket
	if preset != "" {
		a.preset = preset
	}
	waiting := a.held
	a.held = nil
	a.mu.Unlock()
	a.edit(func(v *View) {
		v.Ticket, v.Subject, v.Revoked, v.VPNNodes = wire.TicketHint(ticket), "", false, 0
		v.Delivery.State, v.Delivery.Daily = wire.DeliveryIdle, false
	})
	for _, h := range waiting {
		a.delivered(reportID(h.env.Run.EpisodeID, h.env.Run.Phase), wire.DeliveryIdle)
		a.enqueue(h.env, h.body)
	}
	if a.box != nil {
		a.keepPending(ticket)
		a.sender.Kick()
		a.meet(a.ctx)
	}
	return true
}

// --- Buttons ---

func (a *App) begin(what string) bool {
	a.mu.Lock()
	busy := a.view.Busy != ""
	if !busy {
		a.view.Busy = what
	}
	a.mu.Unlock()
	if !busy && a.Changed != nil {
		a.Changed()
	}
	return !busy
}

// beginSoon waits until the running button is done.
func (a *App) beginSoon(ctx context.Context, what string) bool {
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for ctx.Err() == nil {
		if a.begin(what) {
			return true
		}
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
	return false
}

// progress changes the words about the running button.
func (a *App) progress(text string) { a.edit(func(v *View) { v.Busy = text }) }

func (a *App) end() { a.edit(func(v *View) { v.Busy, v.Wizard = "", "" }) }

// CheckNow runs the network and preview suites. It does nothing while another
// button is still at work.
func (a *App) CheckNow() {
	a.task("Проверяю сеть", func() {
		a.suite(a.ctx, SuiteNetwork, wire.TriggerButton)
		a.suite(a.ctx, SuitePreviews, wire.TriggerButton)
	})
}

// FaultNow records the state right now. It waits for nobody: by the end of another
// check the fault would be gone.
func (a *App) FaultNow() {
	if a.ctx == nil || a.ctx.Err() != nil {
		return
	}
	already := false
	a.edit(func(v *View) { already, v.Fault = v.Fault, true })
	if already {
		return
	}
	a.wg.Go(func() {
		defer a.edit(func(v *View) { v.Fault = false })
		if r := a.Session().FaultNow(a.ctx); a.ctx.Err() == nil {
			a.Publish(r)
		}
	})
}

// CompareVPN starts the comparison. Pressed again, it skips the offer to try our VPN
// or takes the second step by hand.
func (a *App) CompareVPN() {
	a.mu.Lock()
	next := a.next
	a.mu.Unlock()
	if next != nil {
		press(next)
		return
	}
	a.task(comparing, func() { a.compare(a.ctx, wire.TriggerButton, false) })
}

// TryTunnel takes the offer of the comparison. Our VPN servers are tried after this
// button or the one in "Другие проверки", and never otherwise.
func (a *App) TryTunnel() {
	a.mu.Lock()
	tunnel := a.tunnel
	a.mu.Unlock()
	press(tunnel)
}

func press(button chan struct{}) {
	select {
	case button <- struct{}{}:
	default:
	}
}

const comparing = "Сравниваю сеть до и после VPN"

func (a *App) compare(ctx context.Context, trigger string, unattended bool) (reports [][]byte) {
	next, tunnel := make(chan struct{}, 1), make(chan struct{}, 1)
	buttons := func(s abdiff.Stage) {
		a.mu.Lock()
		a.next, a.tunnel = nil, nil
		switch s {
		case abdiff.StageOffer:
			a.next, a.tunnel = next, tunnel
		case abdiff.StageWait, abdiff.StageRemind:
			a.next = next
		}
		a.mu.Unlock()
	}
	w := &abdiff.Wizard{Env: a.Env, Timing: a.steps, Heavy: &a.heavy, Next: next, ProbeNow: tunnel, Trigger: trigger, Unattended: unattended, OnStage: func(s abdiff.Stage) {
		buttons(s)
		a.edit(func(v *View) { v.Wizard = s })
	}}
	if vpnprobe.Built {
		// The ticket may open none, or Hub has not answered: there is no key either way.
		w.CanProbe = func() bool { return a.View().VPNNodes > 0 }
		w.Probe = func(ctx context.Context) bool {
			reports = append(reports, a.probeVPN(ctx, wire.TriggerButton))
			a.progress(comparing)
			return true
		}
	}
	r, ok := w.Run(ctx)
	buttons("")
	if ok {
		reports = append(reports, a.Publish(r))
	}
	return reports
}

func (a *App) task(what string, f func()) {
	if a.ctx == nil || a.ctx.Err() != nil || !a.begin(what) {
		return
	}
	a.wg.Go(func() {
		defer a.end()
		f()
	})
}

// Headless runs the named suites one after another and returns their reports as
// the bytes that would be sent. The watchdog runs for the given time.
func (a *App) Headless(ctx context.Context, suites []string, watch time.Duration) [][]byte {
	var (
		out [][]byte
		mu  sync.Mutex
	)
	add := func(bodies ...[]byte) {
		mu.Lock()
		defer mu.Unlock()
		for _, b := range bodies {
			if b != nil {
				out = append(out, b)
			}
		}
	}
	for _, id := range suites {
		switch id {
		case SuiteSession:
			sctx, cancel := context.WithTimeout(ctx, watch)
			session.New(a.Env, session.DefaultTiming(), &a.heavy, func(r engine.Report) { add(a.Publish(r)) }, nil).Run(sctx, true)
			cancel()
		case SuiteABVPN:
			add(a.compare(ctx, wire.TriggerButton, true)...)
		default:
			add(a.suite(ctx, id, wire.TriggerButton))
		}
	}
	return out
}

// Publish turns a report into bytes, shows it and hands it over for delivery.
func (a *App) Publish(r engine.Report) []byte {
	a.mu.Lock()
	if off, ok := network.ClockOffset(r.Done); ok && !a.clock.Known {
		a.clock.Known, a.clock.Offset = true, off
	}
	r.Clock.Known, r.Clock.Offset = a.clock.Known, a.clock.Offset
	if r.Preset == "" {
		r.Preset = a.preset
	}
	a.mu.Unlock()
	r.App = engine.AppInfo(a.Version, a.UI, a.Env.Platform.Info())

	env := r.Envelope()
	body, err := wire.SanitizeAndValidate(env)
	if err != nil {
		a.log(time.Now(), "Отчёт не собран: "+wire.CleanText(err.Error(), 200))
		return nil
	}
	lines := append(r.Lines(), r.Local...)
	if d := r.EndedAt.Sub(r.StartedAt); r.Phase == wire.PhaseClosed {
		lines = append([]string{"Закончилось. Длилось " + duration(d)}, lines...)
	}
	a.keep(newKept(env, body, time.Now()))
	a.log(r.StartedAt, lines...)
	a.enqueue(env, body)
	return body
}

// enqueue stores the report for delivery, or keeps it in memory until there is a
// ticket: without one nothing is written to disk.
func (a *App) enqueue(env *wire.Envelope, body []byte) {
	ticket := a.Ticket()
	if ticket == "" || a.box == nil {
		a.mu.Lock()
		a.held = append(a.held, held{env, body})
		if len(a.held) > heldMax {
			a.held = a.held[1:]
		}
		a.mu.Unlock()
		a.delivered(reportID(env.Run.EpisodeID, env.Run.Phase), wire.DeliveryNoTicket)
		return
	}
	switch err := a.box.Put(wire.TicketHash(ticket), env, body); {
	case errors.Is(err, wire.ErrNotStored):
		a.log(time.Now(), "Отчёт не сохранился на диск. Отправлю его, пока окно открыто")
	case err != nil:
		a.log(time.Now(), "Отчёт не встал в очередь, его можно скопировать вручную")
		return
	}
	a.sender.Kick()
}

// hopeless: Hub takes nothing under this ticket any more.
func (v View) hopeless() bool { return v.Revoked || v.Delivery.State == wire.DeliverySpent }

// Unsent tells whether something has not reached Hub yet.
func (a *App) Unsent() bool {
	t := a.Ticket()
	return t != "" && a.box != nil && len(a.box.Pending(wire.TicketHash(t))) > 0
}

// CloseQuestion is asked when the window closes with something unsent.
func (a *App) CloseQuestion() string {
	switch {
	case a.View().hopeless():
		return closeHopeless
	case a.box != nil && a.box.OnlyInMemory(wire.TicketHash(a.Ticket())):
		return closeMemory
	}
	return closeQuestion
}
