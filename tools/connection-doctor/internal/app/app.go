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
	Wizard   abdiff.Stage
	Delivery wire.SendState
	Held     int // reports waiting for a ticket
	Lines    []Line
	JSON     []byte // the last report, byte for byte as it is sent
	Reports  int    // how many there were: another number means another JSON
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
	next   chan struct{} // second step of the VPN comparison
	flow   stream.Timing // these two are replaced in tests
	steps  abdiff.Timing

	introduced chan struct{} // closed after the first answer of Hub about the ticket
	answered   sync.Once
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
	a := &App{Version: c.Version, UI: c.UI, Env: &engine.Env{Net: c.Net, Platform: c.Platform}, ticket: c.Ticket, preset: c.Preset, introduced: make(chan struct{}), flow: stream.DefaultTiming(), steps: abdiff.DefaultTiming()}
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
	a.ctx = ctx
	if dir, err := a.Env.Platform.DataDir(); err == nil {
		a.box = wire.NewOutbox(filepath.Join(dir, "pending"))
	}
	if a.box != nil {
		a.sender = wire.NewSender(a.box, a.client, a.Ticket, func(s wire.SendState) {
			a.edit(func(v *View) { v.Delivery, v.Revoked = s, s.State == wire.DeliveryRevoked })
		})
		a.wg.Go(func() { a.sender.Run(ctx) })
	}
	if a.Ticket() != "" {
		a.wg.Go(func() { a.introduce(ctx) })
	}
	if watch {
		a.wg.Go(func() { a.checkUpdate(ctx) })
		a.wg.Go(func() { a.runPreset(ctx) })
	}
}

// Wait returns when every goroutine has stopped after ctx ended.
func (a *App) Wait() { a.wg.Wait() }

// runPreset starts what the ticket was issued for.
func (a *App) runPreset(ctx context.Context) {
	if a.Ticket() != "" {
		// The preset named by Hub wins over the file name, but nobody waits long.
		select {
		case <-ctx.Done():
			return
		case <-a.introduced:
		case <-time.After(4 * time.Second):
		}
	}
	a.mu.Lock()
	p := presets[a.preset]
	a.mu.Unlock()
	switch p.suites[0] {
	case SuiteSession:
		a.Session().Run(ctx, true)
	case SuiteABVPN:
		a.CompareVPN()
	default:
		if a.begin("Начинаю") {
			for _, id := range p.suites {
				a.suite(ctx, id, wire.TriggerPreset)
			}
			a.end()
		}
		if p.watch && ctx.Err() == nil {
			a.Session().Run(ctx, false)
		}
	}
}

// Session returns the watchdog, creating it on first use.
func (a *App) Session() *session.Session {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sess == nil {
		a.sess = session.New(a.Env, session.DefaultTiming(), &a.heavy, func(r engine.Report) { a.Publish(r) }, func(s session.State) {
			a.edit(func(v *View) { v.Watch = s })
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
	v.Lines = slices.Clone(v.Lines)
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
func (a *App) introduce(ctx context.Context) {
	delay := 5 * time.Second
	for ctx.Err() == nil {
		ticket := a.Ticket()
		s, err := a.client.OpenSession(ctx, ticket)
		if ctx.Err() != nil || ticket != a.Ticket() {
			return // a newer ticket has its own goroutine
		}
		if errors.Is(err, wire.ErrTicketRejected) {
			a.edit(func(v *View) { v.Revoked = true })
		} else if err == nil {
			a.accept(s)
		}
		a.answered.Do(func() { close(a.introduced) })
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

// UseTicket accepts a pasted code or a whole link. Reports made before that are
// sent under the new ticket.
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
	a.edit(func(v *View) { v.Ticket, v.Subject, v.Revoked, v.VPNNodes = wire.TicketHint(ticket), "", false, 0 })
	for _, h := range waiting {
		a.enqueue(h.env, h.body)
	}
	if a.sender != nil {
		a.sender.Kick()
	}
	a.wg.Go(func() { a.introduce(a.ctx) })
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

// FaultNow records the state right now.
func (a *App) FaultNow() {
	a.task("Записываю сбой", func() { a.Publish(a.Session().FaultNow(a.ctx)) })
}

// CompareVPN starts the comparison; pressed again while it waits, it takes the
// second step by hand.
func (a *App) CompareVPN() {
	a.mu.Lock()
	next := a.next
	a.mu.Unlock()
	if next != nil {
		select {
		case next <- struct{}{}:
		default:
		}
		return
	}
	a.task(comparing, func() { a.compare(a.ctx, false) })
}

const comparing = "Сравниваю сеть до и после VPN"

func (a *App) compare(ctx context.Context, unattended bool) (reports [][]byte) {
	next := make(chan struct{}, 1)
	w := &abdiff.Wizard{Env: a.Env, Timing: a.steps, Heavy: &a.heavy, Next: next, Unattended: unattended, OnStage: func(s abdiff.Stage) {
		a.mu.Lock()
		if s == abdiff.StageWait {
			a.next = next
		} else if s == abdiff.StageAfter {
			a.next = nil
		}
		a.mu.Unlock()
		a.edit(func(v *View) { v.Wizard = s })
	}}
	if vpnprobe.Built {
		w.Probe = func(ctx context.Context) bool {
			if a.View().VPNNodes == 0 { // the ticket opens none, or Hub has not answered: no key either way
				return false
			}
			reports = append(reports, a.probeVPN(ctx, wire.TriggerButton))
			a.progress(comparing)
			return true
		}
	}
	r, ok := w.Run(ctx)
	a.mu.Lock()
	a.next = nil
	a.mu.Unlock()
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
			add(a.compare(ctx, true)...)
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
	r.Preset = a.preset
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
	a.edit(func(v *View) { v.JSON, v.Reports = body, v.Reports+1 })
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
		return
	}
	if err := a.box.Put(wire.TicketHash(ticket), env, body); err != nil {
		a.log(time.Now(), "Отчёт не сохранён на диск, его можно скопировать вручную")
		return
	}
	a.sender.Kick()
}

// Unsent tells whether closing the window would postpone a delivery.
func (a *App) Unsent() bool {
	t := a.Ticket()
	return t != "" && a.box != nil && len(a.box.Pending(wire.TicketHash(t))) > 0
}
