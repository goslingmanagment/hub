package previews

import (
	"context"
	"net/netip"
	"slices"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

var (
	classic = netip.MustParseAddr("104.26.8.144")
	good    = netip.MustParseAddr("8.47.69.5")
	hubAddr = netip.MustParseAddr("198.51.100.10")
	preview = targets.Get(targets.Previews).Host
)

func bed(t *testing.T, system ...netip.Addr) (*testbed.Bed, *engine.Env) {
	b := testbed.New(t, map[string][]netip.Addr{
		preview:                              system,
		targets.Get(targets.Chat).Host:       {good},
		targets.Get(targets.FBuddy).Host:     testbed.Addrs("172.67.1.1"),
		targets.Get(targets.Hub).Host:        {hubAddr},
		targets.Get(targets.DiagCom).Host:    {hubAddr},
		targets.Get(targets.MozillaDoH).Host: testbed.Addrs("104.16.1.1"),
	})
	return b, &engine.Env{Net: b.Stack(), Platform: &platform.Fake{
		Sys: platform.Info{Platform: "windows", OS: "10.0.26300"}, AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true}},
	}}
}

// volumeFilter reproduces what was measured live: only the preview name on the
// classic Cloudflare range stops, and it stops per connection.
func volumeFilter(p testbed.Path) func(netip.Addr, string) testbed.Path {
	return func(dst netip.Addr, sni string) testbed.Path {
		if sni == preview && targets.PoolOf(dst) == targets.PoolClassic {
			return p
		}
		return testbed.Path{}
	}
}

func run(t *testing.T, env *engine.Env) ([]engine.Done, []engine.Verdict) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), Limit)
	defer cancel()
	done := engine.Run(ctx, env, Checks(), engine.Options{})
	return done, Verdicts(done)
}

func TestSuiteVerdicts(t *testing.T) {
	const cut = 16 << 10
	for _, c := range []struct {
		name   string
		system []netip.Addr
		hints  []netip.Addr
		setup  func(*testbed.Bed)
		want   []string
	}{
		{"healthy", []netip.Addr{good}, []netip.Addr{classic}, nil, []string{"preview_ok"}},
		{"system pool cut at 16 KB", []netip.Addr{classic}, nil, func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: cut}) }, []string{"preview_cut", "preview_sni_keyed"}},
		{"cut on the spare pool only", []netip.Addr{good}, []netip.Addr{classic}, func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: cut}) }, []string{"preview_unstable", "preview_sni_keyed"}},
		{"second file of one connection is cut", []netip.Addr{classic}, nil, func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: 60 << 10}) }, []string{"preview_cut", "preview_sni_keyed"}},
		{"http2 only", []netip.Addr{classic}, nil, func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: cut, HTTP1Whole: true}) }, []string{"preview_h2_only", "preview_sni_keyed"}},
		{"whole Cloudflare", []netip.Addr{classic}, nil, func(b *testbed.Bed) {
			b.Rule = func(dst netip.Addr, _ string) testbed.Path {
				if targets.PoolOf(dst) == targets.PoolClassic {
					return testbed.Path{CutAfter: cut}
				}
				return testbed.Path{}
			}
		}, []string{"cloudflare_cut"}},
		{"handshake never answered", []netip.Addr{classic}, nil, func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{Silent: true}) }, []string{"preview_blocked", "preview_sni_keyed"}},
		{"first plan gone", []netip.Addr{good}, nil, func(b *testbed.Bed) { b.Missing[svg.path] = true }, []string{"preview_ok"}},
		{"only the small file left", []netip.Addr{good}, nil, func(b *testbed.Bed) { b.Missing[css.path] = true }, []string{"preview_ok"}},
		{"test files gone", []netip.Addr{good}, nil, func(b *testbed.Bed) {
			b.Missing[svg.path], b.Missing[css.path], b.Missing[maincs.path] = true, true, true
		}, []string{"preview_unknown"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			b, env := bed(t, c.system...)
			env.Platform.(*platform.Fake).Hints = c.hints
			if c.setup != nil {
				b.Set(c.setup)
			}
			done, vs := run(t, env)
			if !slices.Equal(codes(vs), c.want) {
				t.Fatalf("verdicts %v, want %v", codes(vs), c.want)
			}
			checkEnvelope(t, done, vs)
		})
	}
}

// checkEnvelope makes sure a real run fits the wire format and leaks nothing.
func checkEnvelope(t *testing.T, done []engine.Done, vs []engine.Verdict) {
	t.Helper()
	r := engine.Report{Suite: "previews", Preset: "outage", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual,
		StartedAt: time.Now(), App: engine.AppInfo("0.1.0", "headless", platform.Info{Platform: "windows"}), Done: done, Verdicts: vs}
	env := r.Envelope()
	if _, err := wire.SanitizeAndValidate(env); err != nil {
		t.Error(err)
	}
	for _, c := range env.Checks {
		for _, f := range c.Fields {
			if f.Value == "203.0.113.7" {
				t.Errorf("%s keeps the exit address", c.Type)
			}
		}
	}
	for _, v := range env.Verdicts {
		if len(v.Checks) == 0 {
			t.Errorf("%s names no checks", v.Code)
		}
	}
}

// The Go client silently repeats a GET on a new socket when the old one died.
// Such a series must never pass for a healthy one.
func TestConnectionSwitchIsNotOK(t *testing.T) {
	b, env := bed(t, good)
	b.Rule = func(netip.Addr, string) testbed.Path { return testbed.Path{DropIdle: true} }
	s := download(context.Background(), env.Net, preview, good, seriesOptions{http1: true})
	if s.Outcome != OutcomeSwitched || s.SameConn || s.Files != 1 {
		t.Fatalf("series %+v", s)
	}
	if _, vs := run(t, env); vs[0].Code == "preview_ok" {
		t.Errorf("verdict %v", codes(vs))
	}
}

func TestSeriesCountsBothBodyAndSocket(t *testing.T) {
	b, env := bed(t, classic)
	b.Rule = volumeFilter(testbed.Path{CutAfter: 16 << 10})
	for _, http1 := range []bool{false, true} {
		s := download(context.Background(), env.Net, preview, classic, seriesOptions{http1})
		if s.Outcome != OutcomeCut || s.Stage != "body" || s.Class != "timeout" || s.Expected != 77431 || !s.SameConn {
			t.Errorf("http1=%v: %+v", http1, s)
		}
		if s.Raw != 16<<10 || s.Body <= 0 && http1 || s.Body >= s.Raw {
			t.Errorf("http1=%v: body %d, socket %d", http1, s.Body, s.Raw)
		}
		if s.Silence < env.Net.Idle {
			t.Errorf("silence %v", s.Silence)
		}
	}
	s := download(context.Background(), env.Net, preview, good, seriesOptions{})
	if !s.OK() || s.Body != 77431 || s.Files != 2 {
		t.Errorf("healthy series: %+v", s)
	}
}

func TestLight(t *testing.T) {
	b, env := bed(t, classic)
	if r := Light(context.Background(), env.Net); r.Err != nil || !r.Series.OK() || r.Pools != "cf_classic" {
		t.Errorf("healthy: %+v", r)
	}
	b.Set(func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: 16 << 10}) })
	if r := Light(context.Background(), env.Net); !r.Series.Broken() {
		t.Errorf("cut: %+v", r.Series)
	}
}
