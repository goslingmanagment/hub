package previews

import (
	"context"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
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
		{"every big download is cut", []netip.Addr{classic}, nil, func(b *testbed.Bed) {
			b.Rule = func(netip.Addr, string) testbed.Path { return testbed.Path{CutAfter: cut} }
		}, []string{"downloads_cut"}},
		{"most of Cloudflare, ChatSpace is spared", []netip.Addr{classic}, nil, func(b *testbed.Bed) {
			b.Rule = func(dst netip.Addr, sni string) testbed.Path {
				if targets.PoolOf(dst) == targets.PoolClassic && sni != targets.Get(targets.Chat).Host {
					return testbed.Path{CutAfter: cut}
				}
				return testbed.Path{}
			}
		}, []string{"preview_cut", "cloudflare_mostly_cut"}},
		{"the system finds no address, the spare one is fine", nil, []netip.Addr{classic}, nil, []string{"preview_unknown"}},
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
		s := download(context.Background(), env.Net, preview, classic, seriesOptions{http1: http1})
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
	if r := Light(context.Background(), env, Ask{}); r.Err != nil || !r.OK() || r.Pools != "cf_classic" || len(r.Tries) != 1 {
		t.Errorf("healthy: %+v", r)
	}
	b.Set(func(b *testbed.Bed) { b.Rule = volumeFilter(testbed.Path{CutAfter: 16 << 10}) })
	if r := Light(context.Background(), env, Ask{}); !r.Broken() || r.OK() || r.Trouble().Paths[0].Addr != classic {
		t.Errorf("cut: %+v", r.Tries)
	}
	if v := Light(context.Background(), env, Ask{Twice: true}).Verdict(); v.Code != "preview_cut" || v.Status != wire.StatusFail {
		t.Errorf("cut twice: %+v", v)
	}
}

// The report of 23.12: the spare pool is cut over HTTP/2 only. The probe of an open
// episode has to go there, whatever the first address of the system does.
func TestTroubleIsProbedWhereItIs(t *testing.T) {
	b, env := bed(t, good)
	env.Platform.(*platform.Fake).Hints = []netip.Addr{classic}
	b.Rule = volumeFilter(testbed.Path{CutAfter: 16 << 10, HTTP1Whole: true})
	done, vs := run(t, env)
	if vs[0].Code != "preview_unstable" {
		t.Fatalf("verdict %v", codes(vs))
	}
	trouble := TroubleOf(done)
	if len(trouble.Paths) != 1 || trouble.Paths[0].Addr != classic || trouble.Paths[0].HTTP1 {
		t.Fatalf("trouble %+v", trouble)
	}
	if r := Light(context.Background(), env, Ask{Trouble: trouble}); !r.Broken() || len(r.Gone) != 0 {
		t.Errorf("still cut: %+v", r)
	}
	// On an ordinary day the spare pool gets its turn too.
	if r := Light(context.Background(), env, Ask{}); !r.Broken() || len(r.Tries) != 2 {
		t.Errorf("the spare pool is not looked at: %+v", r)
	}
	// DNS stops naming the pool: nothing is known about it from then on.
	env.Platform.(*platform.Fake).Hints = nil
	r := Light(context.Background(), env, Ask{Trouble: trouble})
	if !r.OK() || !slices.Equal(r.Gone, []targets.Pool{targets.PoolClassic}) {
		t.Errorf("gone: %+v", r)
	}
	done, _ = run(t, env)
	if gone, all := trouble.Checked(done); !all || !slices.Equal(gone, []targets.Pool{targets.PoolClassic}) {
		t.Errorf("gone %v, everything else checked %v", gone, all)
	}
	// A resolver that keeps silent has not taken the address away.
	env.Platform.(*platform.Fake).HintsErr = context.DeadlineExceeded
	if r := Light(context.Background(), env, Ask{Trouble: trouble}); len(r.Gone) != 0 || r.Addrs()[0] != classic {
		t.Errorf("a silent resolver: %+v", r)
	}
}

func TestSeriesStaysWithinTheLimit(t *testing.T) {
	_, env := bed(t, good)
	var left atomic.Int64
	left.Store(60 << 10)
	s := download(context.Background(), env.Net, preview, good, seriesOptions{left: &left})
	if s.Outcome != OutcomeTooBig || s.Body > 60<<10 || stateOf(Attempt{Tries: []*Series{s}}) != Untested {
		t.Errorf("%+v", s)
	}
	if (seriesOptions{}).take(seriesBytes+1, 0) || (seriesOptions{}).take(1, seriesBytes) || !(seriesOptions{}).take(seriesBytes, 0) {
		t.Error("the limit of one connection")
	}
}

func TestStoppedIsNeitherCutNorPassed(t *testing.T) {
	s := func(o Outcome, body int64) *Series {
		return &Series{Proto: "h2", Outcome: o, Body: body, Expected: 77431, Total: seriesLimit}
	}
	for _, c := range []struct {
		name   string
		tries  []*Series
		state  State
		status string
		text   string
	}{
		{"time ran out with bytes still coming", []*Series{s(OutcomeTimeout, 16000)}, Broken, wire.StatusFail, "дошло только 16000 Б"},
		{"stopped after a cut", []*Series{s(OutcomeCut, 8192), s(OutcomeStopped, 0)}, Once, wire.StatusWarn, "повторить не удалось"},
		{"passed after a cut", []*Series{s(OutcomeCut, 8192), s(OutcomeOK, 77431)}, Flaky, wire.StatusWarn, "со второй попытки дошло"},
		{"stopped at once", []*Series{s(OutcomeStopped, 100)}, Untested, wire.StatusUnknown, "не закончена"},
		{"slow, but whole", []*Series{s(OutcomeOK, 77431)}, Slow, wire.StatusWarn, "77 КБ"},
	} {
		a := Attempt{Pick: Pick{Addr: good, Pool: targets.Pool8x}, Tries: c.tries}
		if r := seriesResult(a); stateOf(a) != c.state || r.Status != c.status || !strings.Contains(r.Summary, c.text) {
			t.Errorf("%s: state %d, %s %q", c.name, stateOf(a), r.Status, r.Summary)
		}
	}
}
