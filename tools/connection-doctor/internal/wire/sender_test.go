package wire_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

const ticket = "CGD-A1B2-C3D4-E5F6"

type hub struct {
	mu     sync.Mutex
	status []int // answers in turn, the last one repeats
	retry  string
	seen   []*http.Request
	hosts  []string
	bodies [][]byte
}

func (h *hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.seen, h.hosts, h.bodies = append(h.seen, r), append(h.hosts, r.Host), append(h.bodies, b)
	st := h.status[0]
	if len(h.status) > 1 {
		h.status = h.status[1:]
	}
	if h.retry != "" {
		w.Header().Set("Retry-After", h.retry)
	}
	if st == http.StatusFound {
		w.Header().Set("Location", "https://example.com/")
	}
	w.WriteHeader(st)
}

type rig struct {
	*hub
	bed    *testbed.Bed
	box    *wire.Outbox
	sender *wire.Sender
	states chan wire.SendState
}

func newRig(t *testing.T, status ...int) *rig {
	addr := testbed.Addrs("198.51.100.10")
	h := &hub{status: status}
	b := testbed.New(t, map[string][]netip.Addr{
		targets.Get(targets.Hub).Host: addr, targets.Get(targets.DiagCom).Host: addr, targets.Get(targets.DiagAgency).Host: addr,
	})
	b.Handler = h
	box := wire.NewOutbox(t.TempDir())
	n := b.Stack()
	r := &rig{hub: h, bed: b, box: box, states: make(chan wire.SendState, 100)}
	r.sender = wire.NewSender(box, &wire.Client{HTTP: n.APIClient(), UserAgent: n.UserAgent}, func() string { return ticket }, func(s wire.SendState) { r.states <- s })
	return r
}

func (r *rig) put(t *testing.T, phase string) []byte {
	t.Helper()
	start := time.Now()
	end := wire.Stamp(start.Add(time.Second))
	env := &wire.Envelope{SchemaVersion: 1, Suite: "session", Preset: "outage", Trigger: "auto",
		Run: wire.Run{EpisodeID: wire.NewEpisodeID(), Phase: phase, StartedAt: wire.Stamp(start), EndedAt: &end},
		App: wire.App{Name: "ChatGoose Doctor", Version: "0.1.0", UI: "win32", Platform: "windows"}, Clock: wire.Clock{Status: "ok"}, Verdicts: []wire.Verdict{{Code: "ip_or_route", Status: "fail"}}}
	body, err := wire.SanitizeAndValidate(env)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.box.Put(wire.TicketHash(ticket), env, body); err != nil {
		t.Fatal(err)
	}
	return body
}

// run sends for a moment and returns the last state.
func (r *rig) run(t *testing.T, want wire.Delivery) wire.SendState {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.sender.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case s := <-r.states:
			if s.State == want {
				return s
			}
		case <-deadline:
			t.Fatalf("never reached %s", want)
		}
	}
}

func TestRequestIsExactlyTheReport(t *testing.T) {
	r := newRig(t, http.StatusCreated)
	body := r.put(t, wire.PhaseClosed)
	r.run(t, wire.DeliverySent)
	req := r.seen[0]
	if sha256.Sum256(r.bodies[0]) != sha256.Sum256(body) || !bytes.Equal(r.bodies[0], body) {
		t.Error("the body differs from the one on screen")
	}
	if req.Header.Get("Authorization") != "DiagTicket "+ticket || req.Header.Get("User-Agent") != "ChatGoose-Doctor/test" {
		t.Errorf("headers: %v", req.Header)
	}
	for _, h := range []string{"X-Client-Version", "Cookie", "Origin", "Referer"} {
		if req.Header.Get(h) != "" {
			t.Errorf("sends %s", h)
		}
	}
	if req.URL.RawQuery != "" || r.hosts[0] != "gosling-agency.ru" || len(r.box.Pending(wire.TicketHash(ticket))) != 0 {
		t.Errorf("sent to %s, query %q", r.hosts[0], req.URL.RawQuery)
	}
}

func TestOpenGoesThroughOtherNamesFirst(t *testing.T) {
	r := newRig(t, http.StatusCreated)
	r.bed.Rule = func(_ netip.Addr, sni string) testbed.Path {
		return testbed.Path{Silent: strings.HasSuffix(sni, ".ru")}
	}
	r.put(t, wire.PhaseOpen)
	if s := r.run(t, wire.DeliverySent); s.Host != "diag.gosling-agency.com" {
		t.Errorf("sent to %s", s.Host)
	}
}

func TestFallsBackToTheNextName(t *testing.T) {
	r := newRig(t, http.StatusOK)
	r.bed.DNS[targets.Get(targets.DiagCom).Host] = nil
	r.put(t, wire.PhaseOpen)
	if s := r.run(t, wire.DeliverySent); s.Host != "diag.gosling.agency" {
		t.Errorf("sent to %s", s.Host)
	}
}

func TestAnswers(t *testing.T) {
	for _, c := range []struct {
		status int
		want   wire.Delivery
		left   int
	}{
		{http.StatusOK, wire.DeliverySent, 0},
		{http.StatusConflict, wire.DeliverySent, 0},
		{http.StatusBadRequest, wire.DeliveryRejected, 0},
		{http.StatusRequestEntityTooLarge, wire.DeliveryRejected, 0},
		{http.StatusUnauthorized, wire.DeliveryRevoked, 2},
		{http.StatusTooManyRequests, wire.DeliveryRetry, 2},
		{http.StatusServiceUnavailable, wire.DeliveryRetry, 2},
		{http.StatusFound, wire.DeliveryRetry, 2}, // redirects are never followed
	} {
		r := newRig(t, c.status)
		r.put(t, wire.PhaseManual)
		r.put(t, wire.PhaseManual)
		s := r.run(t, c.want)
		if s.Pending != c.left || len(r.box.Pending(wire.TicketHash(ticket))) != c.left {
			t.Errorf("%d: %d left, want %d", c.status, s.Pending, c.left)
		}
		if n := len(r.seen); c.status == http.StatusUnauthorized && n != 1 || c.status != http.StatusUnauthorized && n != 2 {
			t.Errorf("%d: %d requests", c.status, n)
		}
	}
}

func TestReportsOfAnotherTicketStay(t *testing.T) {
	r := newRig(t, http.StatusCreated)
	r.put(t, wire.PhaseManual)
	r.sender.Ticket = func() string { return "CGD-A1B2-ZZZZ-ZZZZ" } // same visible beginning
	r.run(t, wire.DeliveryIdle)
	if len(r.seen) != 0 || len(r.box.Pending(wire.TicketHash(ticket))) != 1 {
		t.Error("a report went out under a foreign ticket")
	}
}

func TestSession(t *testing.T) {
	r := newRig(t, http.StatusOK)
	r.bed.Handler = http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if q.URL.Path != targets.PathSession || q.Method != http.MethodPost {
			t.Errorf("%s %s", q.Method, q.URL.Path)
		}
		io.WriteString(w, `{"serverTime":"`+wire.Stamp(time.Now().Add(-40*time.Second))+`","subject":{"kind":"user","name":"Макс"},"preset":"vpn","suites":["network"],"edgeIPv4":"203.0.113.9","chatgooseSeen":null,"vpnNodes":[],"reportsLeft":200,"expiresAt":"2026-12-30T00:00:00.000Z"}`)
	})
	s, err := r.sender.Client.OpenSession(context.Background(), ticket)
	if err != nil {
		t.Fatal(err)
	}
	off, ok := s.ClockOffset()
	if s.SubjectName() != "Макс" || s.Preset != "vpn" || s.EdgeIPv4 != "203.0.113.9" || !ok || (off+40*time.Second).Abs() > 2*time.Second {
		t.Errorf("session %+v, offset %v", s, off)
	}
}

func TestRetryDelays(t *testing.T) {
	r := newRig(t, http.StatusServiceUnavailable)
	r.put(t, wire.PhaseManual)
	if got := wire.Delays(r.sender, 7); !slices.Equal(got, []time.Duration{5 * time.Second, 15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute, 2 * time.Minute, 2 * time.Minute}) {
		t.Errorf("pauses %v", got)
	}
	r = newRig(t, http.StatusTooManyRequests)
	r.retry = "90"
	r.put(t, wire.PhaseManual)
	if got := wire.Delays(r.sender, 2); got[0] != 90*time.Second || got[1] != 90*time.Second {
		t.Errorf("Retry-After ignored: %v", got)
	}
}
