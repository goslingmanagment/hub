package app

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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
	eventually(t, "two reports", func() bool { return h.count() == 2 && a.View().Busy == "" })
	if !bytes.Equal(h.bodies[1], a.View().JSON) {
		t.Error("Hub got other bytes than the window shows")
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
	eventually(t, "the report", func() bool { return bytes.Contains(a.View().JSON, []byte("chatgoose_outdated")) && a.View().Busy == "" })
}

// TestVPNPreset: the probe of our servers comes before the switch and has its own
// report. Here Hub refuses to give a key, which must not stop the comparison.
func TestVPNPreset(t *testing.T) {
	b := everything(t)
	a := New(Config{Version: "1.2.0", UI: "headless", Ticket: ticket, Platform: goodComputer(t.TempDir()), Net: b.Stack()})
	h := &reports{}
	hub := ourServices("vpn")
	quick(b, a, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case targets.PathReports:
			h.ServeHTTP(w, r)
		case targets.PathVPNProbe:
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			hub.ServeHTTP(w, r)
		}
	}))
	a.steps = abdiff.Timing{Poll: 10 * time.Millisecond, Settle: 50 * time.Millisecond, Remind: time.Minute, PostWatch: 100 * time.Millisecond, PostEvery: 20 * time.Millisecond, ExitEvery: time.Minute}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); a.Wait() })
	a.Start(ctx, true)
	eventually(t, "the second step", func() bool { return a.View().Wizard == abdiff.StageWait })
	a.CompareVPN()
	want := []string{SuiteVPNProbe, SuiteABVPN}
	if !vpnprobe.Built {
		want = want[1:]
	}
	eventually(t, "the reports", func() bool { return h.count() == len(want) })
	for i, body := range h.bodies {
		var env wire.Envelope
		json.Unmarshal(body, &env)
		if env.Suite != want[i] || env.Preset != "vpn" {
			t.Errorf("report %d: %s, preset %s", i, env.Suite, env.Preset)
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
