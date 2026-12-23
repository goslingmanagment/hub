package app

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"io"
	"maps"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/internal/checks/abdiff"
	"connection-doctor/internal/checks/firefox"
	"connection-doctor/internal/checks/session"
	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/checks/vpnprobe"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

const ticket = "CGD-A1B2-C3D4-E5F6"

type reports struct {
	mu     sync.Mutex
	bodies [][]byte
}

func (r *reports) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	b, _ := io.ReadAll(q.Body)
	switch q.URL.Path {
	case targets.PathSession:
		io.WriteString(w, `{"serverTime":"`+wire.Stamp(time.Now())+`","subject":{"kind":"user","name":"Тест"},"preset":"chatter","edgeIPv4":"198.51.100.77"}`)
	case targets.PathReports:
		r.mu.Lock()
		r.bodies = append(r.bodies, b)
		r.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	default:
		w.WriteHeader(http.StatusBadRequest)
	}
}

func (r *reports) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.bodies)
}

func newApp(t *testing.T, tk string) (*App, *reports, *platform.Fake) {
	hub, chat := testbed.Addrs("198.51.100.77"), testbed.Addrs("8.47.69.5")
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host: hub, targets.Get(targets.DiagCom).Host: hub, targets.Get(targets.DiagAgency).Host: hub,
		targets.Get(targets.Chat).Host: chat, targets.Get(targets.Previews).Host: chat,
	})
	h := &reports{}
	b.Handler = h
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows", OS: "10.0.26300"}, Dir: t.TempDir(), AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true, MTU: 1500}}}
	a := New(Config{Version: "0.1.0", UI: "headless", Ticket: tk, Platform: sys, Net: b.Stack()})
	ctx, cancel := context.WithCancel(context.Background())
	a.Start(ctx, false)
	t.Cleanup(func() { cancel(); a.Wait() })
	return a, h, sys
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

func TestReportShownIsReportSent(t *testing.T) {
	a, h, _ := newApp(t, ticket)
	eventually(t, "session", func() bool { return a.View().Subject == "Тест" })
	a.CheckNow()
	eventually(t, "two reports", func() bool {
		v := a.View()
		return h.count() == 2 && v.Busy == "" && !slices.ContainsFunc(v.Reports, func(k Kept) bool { return k.Delivery != wire.DeliverySent })
	})
	for i, k := range a.View().Reports {
		if !bytes.Equal(h.bodies[i], k.JSON) || k.SHA256 != wire.SHA256(h.bodies[i]) || k.Delivery != wire.DeliverySent {
			t.Errorf("Hub got other bytes than the window shows: %s, %s", k.Suite, k.Delivery)
		}
	}
	var env wire.Envelope
	json.Unmarshal(h.bodies[0], &env)
	if env.Preset != "chatter" || env.Verdicts[0].Code != "healthy" || env.Clock.Status != wire.ClockOK || env.App.UI != "headless" {
		t.Errorf("report: preset %s, %+v, clock %+v", env.Preset, env.Verdicts, env.Clock)
	}
	if a.Unsent() {
		t.Error("the queue must be empty")
	}
}

func TestWithoutTicketNothingLeavesTheComputer(t *testing.T) {
	a, h, sys := newApp(t, "")
	a.CheckNow()
	eventually(t, "local reports", func() bool { v := a.View(); return v.Held == 2 && v.Busy == "" })
	if files, _ := os.ReadDir(filepath.Join(sys.Dir, "pending")); h.count() != 0 || len(files) != 0 || a.Unsent() {
		t.Errorf("sent %d, stored %d", h.count(), len(files))
	}
	if a.UseTicket("hello") || !a.UseTicket("https://diag.gosling-agency.com/d/#"+ticket+"&suite=vpn") {
		t.Error("ticket parsing")
	}
	eventually(t, "held reports go out", func() bool { return h.count() == 2 })
	if a.View().Ticket != "CGD-A1B2-…" {
		t.Errorf("the window shows %q", a.View().Ticket)
	}
}

// quick shrinks the slow checks a hundred times.
func quick(b *testbed.Bed, a *App, next http.Handler) {
	const s = time.Second / 100
	b.Handler = &testbed.Diag{Drip: 40 * s, Hold: 40 * s, HoldLong: 60 * s, Blob: 10 * s, Next: next}
	a.flow = stream.Timing{
		DripMin: 20 * s, DripIdle: 30 * s, HoldMin: 30 * s, HoldMax: 90 * s, LongMin: 50 * s, LongMax: 100 * s,
		RuGap: s, Ping: 30 * s, PingGap: s / 2, LoadGap: s / 2, Down: 500 * s, Up: 500 * s,
	}
}

func latest(a *App) Kept {
	k, _ := a.View().Latest()
	return k
}

func suitesOf(a *App) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []string
	for _, h := range a.held {
		out = append(out, h.env.Suite+":"+h.env.Trigger)
	}
	return strings.Join(out, " ")
}

func TestPresets(t *testing.T) {
	for _, name := range wire.Presets() {
		list, ok := PresetSuites(name)
		if (View{Preset: name}).PresetTitle() == "" {
			t.Errorf("preset %s has no name for people", name)
		}
		if !ok || len(list) == 0 || slices.ContainsFunc(list, func(s string) bool { return !KnownSuite(s) }) {
			t.Errorf("preset %s: %v", name, list)
		}
	}
	if len(presets) != len(wire.Presets()) {
		t.Error("a preset that Hub does not know")
	}
	for name, want := range map[string]struct {
		reports string
		watch   bool
	}{
		"onboarding": {"onboarding:preset", false},
		"contentops": {"network:preset contentops:preset ecosystem:preset", false},
		"chatter":    {"network:preset previews:preset stream:preset ecosystem:preset", true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := everything(t)
			a := New(Config{Version: "1.0.0", UI: "headless", Preset: name, Platform: goodComputer(t.TempDir()), Net: b.Stack()})
			quick(b, a, ourServices(name))
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(func() { cancel(); a.Wait() })
			a.Start(ctx, true)
			last := want.reports[strings.LastIndex(want.reports, " ")+1:]
			eventually(t, "the last report", func() bool { return strings.HasSuffix(suitesOf(a), last) && a.View().Busy == "" })
			if got := suitesOf(a); got != want.reports {
				t.Errorf("reports %q, want %q", got, want.reports)
			}
			time.Sleep(100 * time.Millisecond)
			if on := !a.View().Watch.Since.IsZero(); on != want.watch {
				t.Errorf("on duty: %t", on)
			}
			a.mu.Lock()
			defer a.mu.Unlock()
			for _, h := range a.held {
				if v := h.env.Verdicts[0]; v.Status != wire.StatusOK {
					t.Errorf("%s: %+v", h.env.Suite, h.env.Verdicts)
				}
				if h.env.Suite == SuiteOnboarding && (h.env.Verdicts[0].Code != codeReady || len(h.env.Verdicts) != 1) {
					t.Errorf("onboarding: %+v", h.env.Verdicts)
				}
				if bytes.Contains(h.body, []byte("cgd-")) {
					t.Error("the request numbers got into a report")
				}
			}
			if name == "contentops" && !slices.ContainsFunc(a.view.Lines, func(l Line) bool { return strings.Contains(strings.Join(l.Text, "\n"), "cgd-") }) {
				t.Error("the journal must show the request numbers")
			}
		})
	}
}

func TestReadyAnswer(t *testing.T) {
	v := func(code, status string) engine.Verdict { return engine.NewVerdict(code, status, code, "", "net.http") }
	for _, c := range []struct {
		in           []engine.Verdict
		code, status string
		rest         int
	}{
		{[]engine.Verdict{v("healthy", "ok"), v("stream_ok", "ok")}, codeReady, "ok", 0},
		{[]engine.Verdict{v("healthy", "ok"), v("ram_low", "warn"), v("stream_unknown", "unknown")}, codeNotes, "warn", 2},
		{[]engine.Verdict{v("ram_low", "warn"), v("volume_cut", "fail")}, codeNotReady, "fail", 2},
		{[]engine.Verdict{v("healthy", "ok"), v("stream_unknown", "unknown")}, codeUnclear, "unknown", 1},
	} {
		got := ready(c.in)
		if got[0].Code != c.code || got[0].Status != c.status || len(got) != 1+c.rest || c.rest > 1 && got[1].Status != c.status {
			t.Errorf("%+v", got)
		}
	}
}

// TestExtras: the menu offers a probe only to a ticket that opens servers.
func TestExtras(t *testing.T) {
	b := everything(t)
	a := New(Config{Version: "1.0.0", UI: "headless", Ticket: ticket, Platform: goodComputer(t.TempDir()), Net: b.Stack()})
	quick(b, a, ourServices("chatter"))
	enabled := func(id string) bool {
		return slices.ContainsFunc(a.Extras(), func(e Extra) bool { return e.ID == id && e.Enabled })
	}
	if enabled(SuiteVPNProbe) {
		t.Error("nothing is known about the ticket yet")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); a.Wait() })
	a.Start(ctx, false)
	eventually(t, "session", func() bool { return a.View().Subject == "Гость" })
	if enabled(SuiteVPNProbe) != vpnprobe.Built || enabled(SuiteFirefox) != firefox.Built || !enabled(SuiteStream) {
		t.Errorf("%+v", a.Extras())
	}
	for _, e := range a.Extras() {
		if (e.ID == SuiteFirefox || e.ID == SuiteStreamLong) != (e.Ask != "") {
			t.Errorf("only Firefox and the long silence need a yes: %+v", e)
		}
	}
	a.RunExtra(SuiteEcosystem)
	eventually(t, "the report", func() bool {
		return bytes.Contains(latest(a).JSON, []byte("chatgoose_outdated")) && a.View().Busy == ""
	})
}

// TestVPNPreset: a link with the VPN preset compares, and asks Hub for no key of our
// servers until somebody presses the button. Here Hub refuses to give one, which must
// not stop the comparison.
func TestVPNPreset(t *testing.T) {
	for name, click := range map[string]bool{"the tunnel is tried": true, "skipped": false} {
		t.Run(name, func(t *testing.T) { t.Parallel(); vpnPreset(t, click) })
	}
}

func vpnPreset(t *testing.T, click bool) {
	b := everything(t)
	var keys atomic.Int32
	a := New(Config{Version: "1.2.0", UI: "headless", Ticket: ticket, Platform: goodComputer(t.TempDir()), Net: b.Stack()})
	h := &reports{}
	hub := ourServices("vpn")
	quick(b, a, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case targets.PathReports:
			h.ServeHTTP(w, r)
		case targets.PathVPNProbe:
			keys.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			hub.ServeHTTP(w, r)
		}
	}))
	a.steps = abdiff.Timing{Poll: 10 * time.Millisecond, Settle: 50 * time.Millisecond, Remind: time.Minute, PostWatch: 100 * time.Millisecond, PostEvery: 20 * time.Millisecond, ExitEvery: time.Minute}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); a.Wait() })
	a.Start(ctx, true)
	want := []string{SuiteABVPN}
	if vpnprobe.Built {
		eventually(t, "the offer", func() bool { return a.View().Wizard == abdiff.StageOffer })
		if a.View().TunnelButton() == "" || !a.View().AsksToGoOn() {
			t.Error("no button for the offer")
		}
		time.Sleep(100 * time.Millisecond)
		if n := keys.Load(); n != 0 {
			t.Fatalf("%d keys asked for without a click", n)
		}
		if click {
			want = []string{SuiteVPNProbe, SuiteABVPN}
			a.TryTunnel()
		} else {
			a.CompareVPN()
		}
	}
	eventually(t, "the second step", func() bool { return a.View().Wizard == abdiff.StageWait })
	time.Sleep(20 * time.Millisecond) // a double click on "skip" is not a step
	a.CompareVPN()
	eventually(t, "the reports", func() bool { return h.count() == len(want) })
	if n := keys.Load(); (n > 0) != (click && vpnprobe.Built) {
		t.Errorf("%d keys asked for", n)
	}
	for i, body := range h.bodies {
		var env wire.Envelope
		json.Unmarshal(body, &env)
		trigger := map[string]string{SuiteABVPN: wire.TriggerPreset, SuiteVPNProbe: wire.TriggerButton}[env.Suite]
		if env.Suite != want[i] || env.Preset != "vpn" || env.Trigger != trigger {
			t.Errorf("report %d: %s, preset %s, started by %s", i, env.Suite, env.Preset, env.Trigger)
		}
		if env.Suite == SuiteVPNProbe && (env.Verdicts[0].Code != vpnprobe.CodeUnknown || env.Verdicts[0].Status != wire.StatusUnknown) {
			t.Errorf("%+v", env.Verdicts)
		}
	}
}

func TestStatusTexts(t *testing.T) {
	now := time.Date(2026, 12, 22, 18, 5, 0, 0, time.Local)
	watch := session.State{Since: now.Add(-time.Hour), Outages: 1, Previews: "Превью обрываются"}
	out := watch
	out.Outage = now.Add(-83 * time.Second)
	for want, v := range map[string]View{
		"Связь есть. Дежурю с 17:05. Обрывов: 1. Превью обрываются": {Watch: watch},
		"Обрыв: Hub не отвечает 1 мин 23 с":                         {Watch: out, Busy: "Проверяю сеть"},
		"Проверяю сеть…":                                            {Watch: watch, Busy: "Проверяю сеть"},
		"Готов к проверке":                                          {},
	} {
		if got := v.Status(now); got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
	if (View{Wizard: abdiff.StageWait}).WizardButton() == (View{}).WizardButton() {
		t.Error("the button must offer the second step")
	}
}

var update = flag.Bool("update", false, "rewrite testdata")

// TestSamples keeps testdata/*.json in the exact wire format. Hub checks the same
// files against its own schema.
func TestSamples(t *testing.T) {
	const dir = "../../testdata"
	if *update {
		t.Run("write", func(t *testing.T) {
			writeSlowSamples(t, dir)
			writeSamples(t, dir)
		})
	}
	// vpnprobe.json and firefox.json are written by the tests of those packages.
	want := []string{"ab_vpn.json", "contentops.json", "ecosystem.json", "firefox.json", "network.json", "onboarding.json", "previews.json", "session.json", "stream.json", "vpnprobe.json"}
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	var names []string
	for _, f := range files {
		names = append(names, filepath.Base(f))
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var env wire.Envelope
		dec := json.NewDecoder(bytes.NewReader(b))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&env); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		if env.Suite != strings.TrimSuffix(filepath.Base(f), ".json") {
			t.Errorf("%s holds suite %s", f, env.Suite)
		}
		again, err := wire.SanitizeAndValidate(&env)
		if err != nil {
			t.Errorf("%s: %v", f, err)
		}
		if !bytes.Equal(again, b) {
			t.Errorf("%s is not in the form Doctor writes; run go test ./internal/app -run Samples -update", f)
		}
	}
	if !slices.Equal(names, want) {
		t.Errorf("samples: %v", names)
	}
}

// Two reports come within seconds of each other: previews/open and then network/manual.
// Both stay in the list with their own bytes.
func TestEveryReportOfTheWindowStays(t *testing.T) {
	a := New(Config{Version: "1.4.0", UI: "headless", Platform: goodComputer(t.TempDir()), Net: everything(t).Stack()})
	report := func(suite, phase, code, status string) []byte {
		return a.Publish(engine.Report{Suite: suite, Trigger: wire.TriggerAuto, EpisodeID: wire.NewEpisodeID(), Phase: phase, StartedAt: time.Now(),
			Verdicts: []engine.Verdict{engine.NewVerdict(code, status, code, "")}})
	}
	bodies := [][]byte{report(SuitePreviews, wire.PhaseOpen, "preview_cut", wire.StatusFail), report(SuiteNetwork, wire.PhaseManual, "healthy", wire.StatusOK)}
	v := a.View()
	if len(v.Reports) != 2 || latest(a).Suite != SuiteNetwork {
		t.Fatalf("%+v", v.Reports)
	}
	for i, k := range v.Reports {
		got, ok := a.View().Report(k.ID)
		if !ok || !bytes.Equal(got.JSON, bodies[i]) || got.SHA256 != wire.SHA256(bodies[i]) || got.Delivery != wire.DeliveryNoTicket {
			t.Errorf("%s: %+v", k.ID, got)
		}
	}
	if k := v.Reports[0]; k.Phase != wire.PhaseOpen || k.Status != wire.StatusFail || k.Verdict != "preview_cut" || !strings.HasPrefix(k.ID, k.EpisodeID) {
		t.Errorf("%+v", k)
	}
	for range keptMax {
		report(SuiteNetwork, wire.PhaseManual, "healthy", wire.StatusOK)
	}
	if v := a.View(); len(v.Reports) != keptMax {
		t.Errorf("%d reports in memory", len(v.Reports))
	} else if _, ok := v.Report(v.Reports[0].ID); !ok {
		t.Error("the list and the search disagree")
	}
}

// What an earlier window left in the queue goes out now, so it must be in sight. And a
// report that Hub refuses stays in the list after its file is gone.
func TestQueuedAndRefusedReportsAreInTheList(t *testing.T) {
	b := everything(t)
	var refuse atomic.Bool
	hub := ourServices("outage")
	b.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == targets.PathReports && refuse.Load() {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		hub.ServeHTTP(w, r)
	})
	sys := goodComputer(t.TempDir())
	old := New(Config{Version: "1.4.0", UI: "headless", Ticket: ticket, Platform: sys, Net: b.Stack()})
	env := old.sample(t)
	if err := wire.NewOutbox(filepath.Join(sys.Dir, "pending")).Put(wire.TicketHash(ticket), env.env, env.body); err != nil {
		t.Fatal(err)
	}
	refuse.Store(true)
	a := New(Config{Version: "1.4.0", UI: "headless", Ticket: ticket, Platform: sys, Net: b.Stack()})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); a.Wait() })
	a.Start(ctx, false)
	eventually(t, "the refusal", func() bool { return latest(a).Delivery == wire.DeliveryRejected })
	if !bytes.Equal(latest(a).JSON, env.body) || a.Unsent() {
		t.Error("the refused report is gone")
	}
	refuse.Store(false)
	a.RunExtra(SuiteEcosystem)
	eventually(t, "the next one goes out", func() bool { return len(a.View().Reports) == 2 && latest(a).Delivery == wire.DeliverySent })
	eventually(t, "the line about both", func() bool {
		line := a.View().DeliveryLine()
		return strings.Contains(line, "Hub не принял отчётов: 1") && strings.Contains(line, "Отправлено")
	})
}

func (a *App) sample(t *testing.T) held {
	r := engine.Report{Suite: SuiteNetwork, Preset: "outage", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: time.Now(),
		App: engine.AppInfo(a.Version, a.UI, a.Env.Platform.Info()), Verdicts: []engine.Verdict{engine.NewVerdict("healthy", wire.StatusOK, "Связь с Hub в порядке", "")}}
	env := r.Envelope()
	body, err := wire.SanitizeAndValidate(env)
	if err != nil {
		t.Fatal(err)
	}
	return held{env, body}
}

// On a Mac the code is always pasted, when the watch is already on. The newcomer still
// gets the answer, and ContentOps its suites.
func TestPastedCodeStartsItsPreset(t *testing.T) {
	for name, want := range map[string]string{
		"onboarding": "onboarding",
		"contentops": "network contentops ecosystem",
		"outage":     "previews network",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := everything(t)
			a := New(Config{Version: "1.4.0", UI: "headless", Platform: goodComputer(t.TempDir()), Net: b.Stack()})
			quick(b, a, ourServices(name))
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(func() { cancel(); a.Wait() })
			a.Start(ctx, true)
			eventually(t, "the watch by default", func() bool { return !a.View().Watch.Since.IsZero() })
			if !a.UseTicket(ticket) { // the bare code: only Hub knows the preset
				t.Fatal("the code is refused")
			}
			mine := func() string {
				var out []string
				for _, k := range a.View().Reports {
					var env wire.Envelope
					json.Unmarshal(k.JSON, &env)
					if env.Preset == name && env.Trigger == wire.TriggerPreset {
						out = append(out, k.Suite)
					}
				}
				return strings.Join(out, " ")
			}
			eventually(t, "the suites", func() bool { return mine() == want && a.View().Busy == "" })
			if on := !a.View().Watch.Since.IsZero(); on != (name == "outage") {
				t.Errorf("on duty: %v", on)
			}
			// Here ChatGoose is a version behind, so the answer comes with a note.
			if name == "onboarding" && !bytes.Contains(latest(a).JSON, []byte(`"`+codeNotes+`"`)) {
				t.Error("no answer for the newcomer")
			}
			// The same code again changes nothing.
			n := len(a.View().Reports)
			a.UseTicket(ticket)
			time.Sleep(300 * time.Millisecond)
			if a.View().Busy != "" || len(a.View().Reports) != n {
				t.Error("the preset has started twice")
			}
		})
	}
}

// "It hangs now" is pressed in the middle of a long check. It is not lost and does not
// wait for the end.
func TestFaultNowDuringAnotherCheck(t *testing.T) {
	b := everything(t)
	a := New(Config{Version: "1.4.0", UI: "headless", Platform: goodComputer(t.TempDir()), Net: b.Stack()})
	quick(b, a, ourServices("outage"))
	b.Set(func(b *testbed.Bed) { b.Handler.(*testbed.Diag).HoldLong = 30 * time.Second })
	a.flow.LongMax = time.Minute
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); a.Wait() })
	a.Start(ctx, false)
	a.RunExtra(SuiteStreamLong)
	eventually(t, "the long check", func() bool { return a.View().Busy != "" })
	a.FaultNow()
	a.FaultNow() // the second press adds nothing
	eventually(t, "the record", func() bool { return len(a.View().Reports) > 0 && !a.View().Fault })
	var env wire.Envelope
	json.Unmarshal(latest(a).JSON, &env)
	if env.Trigger != wire.TriggerFault || a.View().Busy == "" || len(a.View().Reports) != 1 {
		t.Errorf("%s, busy %q, %d reports", env.Trigger, a.View().Busy, len(a.View().Reports))
	}
}

// routes-connectivity.ts of Hub lists the reports of every preset for the console and
// the command line. Both lists live in this repository, so they are compared here.
func TestPresetsMatchHub(t *testing.T) {
	src, err := os.ReadFile("../../../../packages/contracts/src/routes-connectivity.ts")
	if err != nil {
		t.Fatal(err)
	}
	table := regexp.MustCompile(`(?s)DIAG_PRESET_SUITES = \{(.*?)\n\}`).FindSubmatch(src)
	if table == nil {
		t.Fatal("no DIAG_PRESET_SUITES")
	}
	hub := map[string][]string{}
	for _, m := range regexp.MustCompile(`(\w+): \[([^\]]*)\]`).FindAllStringSubmatch(string(table[1]), -1) {
		for _, s := range strings.Split(m[2], ",") {
			hub[m[1]] = append(hub[m[1]], strings.Trim(strings.TrimSpace(s), `"`))
		}
	}
	doctor := map[string][]string{}
	for name, p := range presets {
		for _, s := range p.suites {
			if s == SuiteSession { // it begins with two reports of its own
				doctor[name] = append(doctor[name], SuitePreviews, SuiteNetwork)
			}
			doctor[name] = append(doctor[name], s)
			if s == SuiteABVPN { // offered in the middle of the comparison
				doctor[name] = append(doctor[name], SuiteVPNProbe)
			}
		}
		if p.watch {
			doctor[name] = append(doctor[name], SuiteSession)
		}
	}
	if !maps.EqualFunc(hub, doctor, slices.Equal) {
		t.Errorf("Hub says %v, Doctor does %v", hub, doctor)
	}
}
