package contentops

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

var cops = targets.Get(targets.ContentOps).Host

type server struct {
	mu     sync.Mutex
	ids    []string
	health string
	delay  time.Duration
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.Header.Get("X-Request-Id")
	if id != "" {
		s.mu.Lock()
		s.ids = append(s.ids, r.TLS.ServerName+" "+id)
		s.mu.Unlock()
	}
	switch r.URL.Path {
	case targets.PathCopsHealth:
		io.WriteString(w, s.health)
	case targets.PathCopsMethods:
		time.Sleep(s.delay)
		io.WriteString(w, `{"hub":true}`)
	case targets.PathCopsOpenAPI:
		if r.Header.Get("Accept-Encoding") != "identity" {
			w.WriteHeader(http.StatusNotAcceptable)
			return
		}
		io.WriteString(w, strings.Repeat("x", 296_028))
	default:
		http.NotFound(w, r)
	}
}

func bed(t *testing.T) (*testbed.Bed, *server, *testbed.Diag, *engine.Env) {
	hub := testbed.Addrs("198.51.100.10")
	b := testbed.New(t, map[string][]netip.Addr{targets.Get(targets.Hub).Host: hub, targets.Get(targets.DiagCom).Host: hub, targets.Get(targets.DiagAgency).Host: hub, cops: hub})
	s := &server{health: `{"ok":true}`}
	d := &testbed.Diag{Next: s}
	b.Handler = d
	return b, s, d, &engine.Env{Net: b.Stack(), Platform: &platform.Fake{}}
}

var quick = stream.Timing{Ping: 500 * time.Millisecond, PingGap: 2 * time.Millisecond}

func run(env *engine.Env, tr *Trace) ([]engine.Done, map[string]string) {
	done := engine.Run(context.Background(), env, Checks(quick, tr), engine.Options{})
	out := map[string]string{}
	for _, v := range Verdicts(done) {
		out[v.Code] = v.Status
	}
	return done, out
}

func TestHealthy(t *testing.T) {
	b, s, _, env := bed(t)
	tr := NewTrace()
	done, got := run(env, tr)
	if got["cops_ok"] != wire.StatusOK {
		t.Error(got)
	}
	if n := b.Hits[cops+targets.PathCopsHealth]; n != 1 {
		t.Errorf("the health page was asked %d times", n)
	}
	if n := b.Hits[cops+targets.PathCopsMethods]; n != rttCount+1 {
		t.Errorf("%d small requests", n)
	}
	if n := b.Hits[targets.Get(targets.DiagCom).Host+targets.PathSink]; n != uploads {
		t.Errorf("%d uploads", n)
	}
	// Requests to the API are numbered, all of them and nothing else.
	re := regexp.MustCompile(`^` + regexp.QuoteMeta(cops) + ` cgd-[0-9a-f]{8}-\d+$`)
	if len(s.ids) != rttCount+2 {
		t.Errorf("%d numbered requests", len(s.ids))
	}
	seen := map[string]bool{}
	for _, id := range s.ids {
		if !re.MatchString(id) || seen[id] {
			t.Errorf("request number %q", id)
		}
		seen[id] = true
	}
	r := engine.Report{Suite: "contentops", Preset: "contentops", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: time.Now(), Done: done, Verdicts: Verdicts(done), Local: []string{tr.Line()}}
	r.App = engine.AppInfo("0.1.0", "headless", platform.Info{Platform: "windows", OS: "10"})
	body, err := wire.SanitizeAndValidate(r.Envelope())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "cgd-") || tr.Line() == "" {
		t.Error("the numbers belong to the journal, not to the report")
	}
	if !strings.Contains(string(body), Unmeasured) {
		t.Error("the report must say what was not measured")
	}
}

func TestTroubles(t *testing.T) {
	t.Run("unhealthy", func(t *testing.T) {
		t.Parallel()
		_, s, _, env := bed(t)
		s.health = `{"ok":false}`
		if _, got := run(env, NewTrace()); got["cops_unhealthy"] != wire.StatusFail {
			t.Error(got)
		}
	})
	t.Run("unreachable", func(t *testing.T) {
		t.Parallel()
		b, _, _, env := bed(t)
		b.Rule = func(_ netip.Addr, sni string) testbed.Path {
			return testbed.Path{MaxHello: map[bool]int64{true: 1}[sni == cops]}
		}
		b.DNS[cops] = nil
		if _, got := run(env, NewTrace()); got["cops_unreachable"] != wire.StatusFail {
			t.Error(got)
		}
	})
	t.Run("download is cut", func(t *testing.T) {
		t.Parallel()
		b, _, _, env := bed(t)
		b.Rule = func(_ netip.Addr, sni string) testbed.Path {
			return testbed.Path{CutAfter: map[bool]int64{true: 90_000}[sni == cops]}
		}
		if _, got := run(env, NewTrace()); got["cops_download_cut"] != wire.StatusFail {
			t.Error(got)
		}
	})
	t.Run("the tunnel is slow", func(t *testing.T) {
		t.Parallel()
		_, s, _, env := bed(t)
		s.delay = 260 * time.Millisecond
		if _, got := run(env, NewTrace()); got["cops_slow_link"] != wire.StatusWarn || len(got) != 1 {
			t.Error(got)
		}
	})
	t.Run("spare names are silent", func(t *testing.T) {
		t.Parallel()
		b, _, _, env := bed(t)
		b.Rule = func(_ netip.Addr, sni string) testbed.Path {
			return testbed.Path{Silent: sni != cops && sni != targets.Get(targets.Hub).Host}
		}
		done, got := run(env, NewTrace())
		if got["cops_unknown"] != wire.StatusUnknown {
			t.Error(got)
		}
		if r, _ := engine.Find[Response](done, "cops.rtt"); r.Base == 0 {
			t.Error("the comparison must fall back to .ru")
		}
	})
}

func TestEstimate(t *testing.T) {
	// 50 MiB in five minutes is 1.4 Mbit/s.
	for speed, code := range map[float64]string{1.39: "cops_upload_slow", 1.41: "cops_ok"} {
		yes := true
		f := Facts{Reach: &yes, Health: &Health{Reached: true, OK: true}, Upload: &Speed{State: stream.Fine, Mbps: speed, Files: 4}}
		if got := Judge(f)[0].Code; got != code {
			t.Errorf("%.2f: %s", speed, got)
		}
	}
}
