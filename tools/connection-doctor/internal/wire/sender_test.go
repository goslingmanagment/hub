package wire_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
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

	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

const ticket = "CGD-A1B2-C3D4-E5F6"

type hub struct {
	mu     sync.Mutex
	status []int // answers in turn, the last one repeats
	retry  string
	answer func(body []byte) string // of the server, for the body it got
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
	if h.answer != nil {
		io.WriteString(w, h.answer(b))
	}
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
		{http.StatusConflict, wire.DeliveryRejected, 0},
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
		io.WriteString(w, `{"serverTime":"`+wire.Stamp(time.Now().Add(-40*time.Second))+`","subject":{"kind":"user","name":"Сотрудник"},"preset":"vpn","suites":["network"],"edgeIPv4":"203.0.113.9","chatgooseSeen":null,"vpnNodes":[],"reportsLeft":200,"expiresAt":"2026-12-30T00:00:00.000Z"}`)
	})
	s, err := r.sender.Client.OpenSession(context.Background(), ticket)
	if err != nil {
		t.Fatal(err)
	}
	off, ok := s.ClockOffset()
	if s.SubjectName() != "Сотрудник" || s.Preset != "vpn" || s.EdgeIPv4 != "203.0.113.9" || !ok || (off+40*time.Second).Abs() > 2*time.Second {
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

func refusal(code string) func([]byte) string {
	return func([]byte) string { return `{"error":"` + code + `","message":"x","statusCode":429}` }
}

// 409 is "another report of this phase is kept". Only the same hash means that these
// very bytes are there, and a receipt with another hash means that they are not.
func TestReceiptNamesTheBytes(t *testing.T) {
	same := func(b []byte) string { return `{"reportSha256":"` + wire.SHA256(b) + `"}` }
	other := func([]byte) string { return `{"reportSha256":"` + wire.SHA256([]byte("x")) + `"}` }
	for _, c := range []struct {
		status int
		answer func([]byte) string
		want   wire.Delivery
	}{
		{http.StatusCreated, same, wire.DeliverySent}, {http.StatusOK, same, wire.DeliverySent}, {http.StatusConflict, same, wire.DeliverySent},
		{http.StatusOK, other, wire.DeliveryRejected}, {http.StatusConflict, other, wire.DeliveryRejected}, {http.StatusConflict, refusal("conflict"), wire.DeliveryRejected},
	} {
		r := newRig(t, c.status)
		r.answer = c.answer
		r.put(t, wire.PhaseManual)
		r.run(t, c.want)
	}
}

// A spent ticket never comes back: every report gets one try, and then it is quiet.
func TestSpentTicketStopsTheRetries(t *testing.T) {
	r := newRig(t, http.StatusTooManyRequests)
	r.answer = refusal("diag_ticket_spent")
	told := map[wire.Delivery]int{}
	r.sender.OnReport = func(_ wire.Entry, d wire.Delivery) { told[d]++ }
	r.put(t, wire.PhaseManual)
	r.put(t, wire.PhaseManual)
	for i, d := range wire.Delays(r.sender, 5) {
		if d < time.Hour {
			t.Errorf("round %d: again in %v", i, d)
		}
	}
	if len(r.seen) != 2 || told[wire.DeliverySpent] != 2 || r.sender.State().State != wire.DeliverySpent {
		t.Errorf("%d requests, %v, %+v", len(r.seen), told, r.sender.State())
	}
	// A new ticket does not take the old named reports over.
	r.sender.Ticket = func() string { return "CGD-A1B2-ZZZZ-ZZZZ" }
	wire.Delays(r.sender, 1)
	if len(r.seen) != 2 || len(r.box.Pending(wire.TicketHash(ticket))) != 2 || r.sender.State().State != wire.DeliveryIdle {
		t.Errorf("%d requests, %+v", len(r.seen), r.sender.State())
	}
}

func TestDailyLimitIsOnlyAPause(t *testing.T) {
	r := newRig(t, http.StatusTooManyRequests)
	r.answer = refusal("diag_ticket_daily_limit")
	r.put(t, wire.PhaseManual)
	got := wire.Delays(r.sender, 3)
	if s := r.sender.State(); !slices.Equal(got, []time.Duration{15 * time.Minute, 15 * time.Minute, 15 * time.Minute}) || s.State != wire.DeliveryRetry || !s.Daily || s.Pending != 1 {
		t.Errorf("pauses %v, %+v", got, s)
	}
}

// The next round must not wipe the refusal off the window.
func TestRefusalIsRemembered(t *testing.T) {
	r := newRig(t, http.StatusBadRequest, http.StatusCreated)
	r.put(t, wire.PhaseManual)
	wire.Delays(r.sender, 1)
	r.put(t, wire.PhaseManual)
	wire.Delays(r.sender, 3)
	if s := r.sender.State(); s.Rejected != 1 || s.SentAt.IsZero() || s.Pending != 0 {
		t.Errorf("%+v", s)
	}
}

// Kick makes a report due at once after a lost link, but not before the time Hub named.
func TestKick(t *testing.T) {
	for _, c := range []struct {
		name  string
		setup func(*rig)
		again bool
	}{
		{"the link is back", func(r *rig) {
			r.bed.Set(func(b *testbed.Bed) {
				b.Rule = func(netip.Addr, string) testbed.Path { return testbed.Path{Refuse: true} }
			})
		}, true},
		{"Hub asked to wait", func(r *rig) { r.status, r.retry = []int{http.StatusTooManyRequests}, "60" }, false},
	} {
		r := newRig(t, http.StatusCreated)
		c.setup(r)
		r.put(t, wire.PhaseManual)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { r.sender.Run(ctx); close(done) }()
		for s := range r.states {
			if s.State == wire.DeliveryRetry {
				break
			}
		}
		r.bed.Set(func(b *testbed.Bed) { b.Rule = nil })
		r.mu.Lock()
		r.status, r.retry = []int{http.StatusCreated}, ""
		r.mu.Unlock()
		start := time.Now()
		r.sender.Kick()
		sent := false
		for deadline := time.After(2 * time.Second); !sent; {
			select {
			case s := <-r.states:
				sent = s.State == wire.DeliverySent
				continue
			case <-deadline:
			}
			break
		}
		if sent != c.again {
			t.Errorf("%s: sent %v after %v", c.name, sent, time.Since(start))
		}
		cancel()
		<-done
	}
}

// A full or closed disk does not stand between a report and Hub.
func TestDiskRefusesTheReport(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	os.WriteFile(file, nil, 0o600)
	for _, dir := range []string{"", filepath.Join(file, "pending")} {
		r := newRig(t, http.StatusCreated)
		box := wire.NewOutbox(dir)
		r.sender.Box = box
		start := time.Now()
		env := &wire.Envelope{SchemaVersion: 1, Suite: "network", Preset: "outage", Trigger: "button", Run: wire.Run{EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: wire.Stamp(start)},
			App: wire.App{Name: "ChatGoose Doctor", Version: "0.1.0", UI: "win32", Platform: "windows"}, Clock: wire.Clock{Status: "ok"}, Verdicts: []wire.Verdict{{Code: "healthy", Status: "ok"}}}
		body, err := wire.SanitizeAndValidate(env)
		if err != nil {
			t.Fatal(err)
		}
		hash := wire.TicketHash(ticket)
		if err := box.Put(hash, env, body); !errors.Is(err, wire.ErrNotStored) || !box.OnlyInMemory(hash) || len(box.Pending(hash)) != 1 {
			t.Fatalf("%q: %v", dir, err)
		}
		r.run(t, wire.DeliverySent)
		if !bytes.Equal(r.bodies[0], body) || len(box.Pending(hash)) != 0 || box.OnlyInMemory(hash) {
			t.Errorf("%q: the report is still in the queue", dir)
		}
	}
}
