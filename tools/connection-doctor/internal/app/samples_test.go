package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/internal/checks/abdiff"
	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/previews"
	"connection-doctor/internal/checks/session"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

func write(t *testing.T, dir string, body []byte) {
	t.Helper()
	var env wire.Envelope
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatal(err)
	}
	env.App.Arch = "amd64" // not that of the computer the samples are made on
	body, err := wire.SanitizeAndValidate(&env)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, env.Suite+".json"), body, 0o644); err != nil {
		t.Fatal(err)
	}
}

// ourServices answers like Hub, ContentOps and the rest behind the probes of nginx.
func ourServices(chatgoose string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case targets.PathUpdates:
			io.WriteString(w, `{"addons":{"chat-extension@gosling.agency":{"updates":[{"version":"3.33.9"}]}}}`)
		case targets.PathCopsHealth:
			io.WriteString(w, `{"ok":true}`)
		case targets.PathCopsMethods:
			io.WriteString(w, `{"hub":true}`)
		case targets.PathCopsOpenAPI:
			io.WriteString(w, strings.Repeat("x", 296_028))
		case targets.PathSession:
			io.WriteString(w, `{"serverTime":"`+wire.Stamp(time.Now())+`","subject":{"kind":"guest","name":"Гость"},"preset":"`+chatgoose+`","edgeIPv4":"198.51.100.10","chatgooseSeen":{"version":"chat-extension/3.33.8"},"vpnProbes":[{"node":"vpn-test","modes":["wg"]}]}`)
		case targets.PathReports:
			io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusCreated)
		case targets.PathSite:
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
}

// everything is a bed where all of our names and the outside ones answer.
func everything(t *testing.T) *testbed.Bed {
	ours, dns := testbed.Addrs("198.51.100.10"), map[string][]netip.Addr{}
	for _, id := range []targets.ID{targets.Hub, targets.DiagCom, targets.DiagAgency, targets.ContentOps, targets.Updates, targets.Workboard, targets.Site} {
		dns[targets.Get(id).Host] = ours
	}
	dns[targets.Get(targets.Fansly).Host] = testbed.Addrs("203.0.113.80")
	dns[targets.Get(targets.FBuddy).Host] = testbed.Addrs("172.67.71.179")
	dns[targets.Get(targets.MozillaDoH).Host] = testbed.Addrs("104.16.1.1")
	dns[targets.Get(targets.Chat).Host], dns[targets.Get(targets.Previews).Host] = testbed.Addrs("8.47.69.5"), testbed.Addrs("8.47.69.5")
	return testbed.New(t, dns)
}

func goodComputer(dir string) *platform.Fake {
	return &platform.Fake{
		Sys: platform.Info{Platform: "windows", OS: "10.0.26300"}, Dir: dir, Disk: 118 << 30, RAM: platform.Memory{Free: 7 << 30, Total: 16 << 30}, FirefoxVer: "147.0.1", WebViewVer: "143.0.3650.80",
		AdapterList:  []platform.Adapter{{Index: 12, Driver: "Realtek PCIe GbE Family Controller", Type: platform.TypeEthernet, MTU: 1500, V4: true, DNS: testbed.Addrs("203.0.113.53")}},
		ServiceList:  []platform.Service{{Name: "WinDivert", State: "absent"}, {Name: "zapret", State: "absent"}},
		TCPInfoValue: platform.TCPInfo{MSS: 1460, RTT: 48 * time.Millisecond},
		PingFn:       func(int) (platform.Ping, error) { return platform.Ping{Reply: true, RTT: 47 * time.Millisecond}, nil },
	}
}

// writeSlowSamples takes as long as the real checks do, a few minutes: the
// durations in the samples have to look like those of a real computer.
func writeSlowSamples(t *testing.T, dir string) {
	for _, s := range []struct {
		suite, preset string
		rule          func(netip.Addr, string) testbed.Path
	}{
		// The provider forgets every connection after 35 seconds.
		{SuiteStream, "chatter", func(netip.Addr, string) testbed.Path { return testbed.Path{Life: 35 * time.Second} }},
		{SuiteOnboarding, "onboarding", nil},
		{SuiteEcosystem, "chatter", func(_ netip.Addr, sni string) testbed.Path {
			return testbed.Path{Silent: sni == targets.Get(targets.Workboard).Host}
		}},
		{SuiteContentOps, "contentops", nil},
	} {
		t.Run(s.suite, func(t *testing.T) {
			t.Parallel()
			b := everything(t)
			b.Rule = s.rule
			b.Handler = &testbed.Diag{Drip: 20 * time.Second, Hold: 60 * time.Second, HoldLong: 110 * time.Second, Blob: 3 * time.Second, Sink: 1500 * time.Millisecond, Next: ourServices(s.preset)}
			a := New(Config{Version: "1.0.0", UI: "win32", Preset: s.preset, Platform: goodComputer(t.TempDir()), Net: b.Stack()})
			a.Env.ChatGoose = "chat-extension/3.33.8"
			write(t, dir, a.suite(context.Background(), s.suite, wire.TriggerPreset))
		})
	}
}

// writeSamples records real runs against the test servers: previews cut on the
// classic Cloudflare pool, an outage when the VPN comes up, and a comparison.
func writeSamples(t *testing.T, dir string) {
	hub, chat, prev := netip.MustParseAddr("198.51.100.10"), netip.MustParseAddr("8.47.69.5"), netip.MustParseAddr("104.26.8.144")
	wifi := platform.Adapter{Index: 12, Driver: "Intel(R) Wi-Fi 6 AX201 160MHz", Type: platform.TypeWiFi, MTU: 1500, V4: true, DNS: testbed.Addrs("203.0.113.53")}
	vpn := platform.Adapter{Index: 31, Driver: "WireGuard Tunnel", Type: platform.TypeTunnel, MTU: 1280, V4: true, VPN: true, DNS: testbed.Addrs("203.0.113.1")}
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host: {hub}, targets.Get(targets.DiagCom).Host: {hub}, targets.Get(targets.DiagAgency).Host: {hub},
		targets.Get(targets.ContentOps).Host: {hub}, targets.Get(targets.Fansly).Host: testbed.Addrs("203.0.113.80"), targets.Get(targets.FBuddy).Host: testbed.Addrs("172.67.71.179"),
		targets.Get(targets.Chat).Host: {chat}, targets.Get(targets.Previews).Host: append(testbed.Addrs("172.67.73.13"), prev), targets.Get(targets.MozillaDoH).Host: testbed.Addrs("104.16.1.1"),
	})
	var on, dead atomic.Bool
	b.Rule = func(dst netip.Addr, sni string) testbed.Path {
		switch {
		case dst == hub && dead.Load():
			return testbed.Path{Refuse: true, Silent: true}
		case sni == targets.Get(targets.Previews).Host && targets.PoolOf(dst) == targets.PoolClassic && !on.Load():
			return testbed.Path{CutAfter: 21_000}
		}
		return testbed.Path{}
	}
	sys := &platform.Fake{
		Sys: platform.Info{Platform: "windows", OS: "10.0.26300"}, AdapterList: []platform.Adapter{wifi}, Hints: append(testbed.Addrs("8.6.112.5"), prev),
		ServiceList:  []platform.Service{{Name: "WinDivert", State: "absent"}, {Name: "WinDivert14", State: "absent"}, {Name: "WinDivert1.4", State: "absent"}, {Name: "zapret", State: "stopped"}, {Name: "GoodbyeDPI", State: "absent"}},
		TCPInfoValue: platform.TCPInfo{MSS: 1460, RTT: 61 * time.Millisecond, SynRetrans: 0},
		PingFn:       func(int) (platform.Ping, error) { return platform.Ping{Reply: true, RTT: 60 * time.Millisecond}, nil },
	}
	setVPN := func(v bool) {
		on.Store(v)
		sys.Change(func(f *platform.Fake) {
			f.AdapterList, f.RouteIndex = []platform.Adapter{wifi}, nil
			if v {
				f.AdapterList = append(f.AdapterList, vpn)
				f.RouteIndex = func(netip.Addr) int { return vpn.Index }
			}
		})
	}
	env := &engine.Env{Net: b.Stack(), Platform: sys, Edge: hub}
	save := func(r engine.Report) {
		r.Preset, r.App, r.Clock.Known, r.Clock.Offset = "outage", engine.AppInfo("0.1.0", "win32", sys.Info()), true, -420*time.Millisecond
		r.App.Arch = "amd64"
		body, err := wire.SanitizeAndValidate(r.Envelope())
		if err != nil {
			t.Fatal(err)
		}
		write(t, dir, body)
	}
	ctx := context.Background()
	manual := func(suite string, checks []engine.Check, judge func([]engine.Done) []engine.Verdict) {
		start := time.Now()
		done := engine.Run(ctx, env, checks, engine.Options{})
		r := engine.Report{Suite: suite, Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(), Done: done, Verdicts: judge(done)}
		if suite == SuiteNetwork {
			r.Snapshots = []wire.Snapshot{network.Snapshot("now", "Сейчас", start, done)}
		}
		save(r)
	}
	manual(SuiteNetwork, network.Checks(), network.Verdicts)
	manual(SuitePreviews, previews.Checks(), previews.Verdicts)

	w := &abdiff.Wizard{Env: env, Heavy: &sync.Mutex{}, Timing: abdiff.Timing{Poll: 10 * time.Millisecond, Settle: 100 * time.Millisecond, Remind: time.Minute, PostWatch: 300 * time.Millisecond, PostEvery: 50 * time.Millisecond, ExitEvery: time.Minute}}
	w.OnStage = func(s abdiff.Stage) {
		switch s {
		case abdiff.StageWait:
			time.AfterFunc(50*time.Millisecond, func() { setVPN(true) })
		case abdiff.StagePost:
			dead.Store(true) // the link dies some time after the VPN came up
		}
	}
	r, _ := w.Run(ctx)
	save(r)
	dead.Store(false)
	setVPN(false)

	tm := session.Timing{Probe: 200 * time.Millisecond, ProbeTimeout: time.Second, Confirm: 100 * time.Millisecond, Window: 5 * time.Second, Recover: 100 * time.Millisecond, Sites: 300 * time.Millisecond,
		Reshoot: time.Minute, WakeGrace: time.Millisecond, Ring: time.Minute, Poll: 20 * time.Millisecond, Settle: time.Hour, Previews: time.Hour, PreviewsBad: time.Hour}
	sctx, stop := context.WithCancel(ctx)
	closed := make(chan engine.Report, 1)
	s := session.New(env, tm, &sync.Mutex{}, func(r engine.Report) {
		if r.Phase == wire.PhaseClosed {
			closed <- r
		}
	}, nil)
	finished := make(chan struct{})
	go func() { s.Run(sctx, false); close(finished) }()
	time.Sleep(700 * time.Millisecond)
	setVPN(true)
	time.Sleep(300 * time.Millisecond)
	dead.Store(true)
	time.Sleep(3 * time.Second)
	dead.Store(false)
	save(<-closed)
	stop()
	<-finished
}
