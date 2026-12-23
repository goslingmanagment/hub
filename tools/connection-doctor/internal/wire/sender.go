package wire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"connection-doctor/internal/targets"
)

var retryDelays = []time.Duration{5 * time.Second, 15 * time.Second, 30 * time.Second, 60 * time.Second, 120 * time.Second}

const (
	hostTimeout   = 15 * time.Second
	maxRetryAfter = 15 * time.Minute
)

// Client talks to the diagnostics API of Hub. HTTP must verify certificates and
// use neither cookies, nor redirects, nor the system proxy (see netx.Stack.APIClient).
type Client struct {
	HTTP      *http.Client
	UserAgent string
}

// Session is what Hub says about a ticket (diagSessionResponseSchema), without the
// parts Doctor has no use for.
type Session struct {
	ServerTime time.Time `json:"serverTime"`
	Subject    struct {
		Name string `json:"name"`
	} `json:"subject"`
	Preset   string `json:"preset"`
	EdgeIPv4 string `json:"edgeIPv4"`
	// ChatGooseSeen is the version this person's ChatGoose last reported to Hub.
	ChatGooseSeen *struct {
		Version string `json:"version"` // chat-extension/3.33.9
	} `json:"chatgooseSeen"`
	VPNProbes []struct {
		Node  string   `json:"node"`
		Modes []string `json:"modes"`
	} `json:"vpnProbes"`
	// VPNAgencyEgress names our VPN node when this very request came out of it.
	VPNAgencyEgress *string `json:"vpnAgencyEgress"`

	receivedAt time.Time
	roundTrip  time.Duration
}

// SubjectName is the name for the window title: an employee or a guest.
func (s *Session) SubjectName() string {
	return CleanText(s.Subject.Name, maxTitle)
}

// ClockOffset is server time minus local time, corrected by half the round trip.
func (s *Session) ClockOffset() (time.Duration, bool) {
	if s.ServerTime.IsZero() {
		return 0, false
	}
	return s.ServerTime.Add(s.roundTrip / 2).Sub(s.receivedAt), true
}

var ErrTicketRejected = errors.New("ticket is no longer valid")

// OpenSession introduces the ticket to Hub. It tries every name of Hub in order.
func (c *Client) OpenSession(ctx context.Context, ticket string) (*Session, error) {
	var last error
	for _, host := range hostsFor(PhaseClosed) {
		sent := time.Now()
		res, err := c.post(ctx, host, targets.PathSession, ticket, []byte("{}"))
		if err != nil {
			last = err
			continue
		}
		if res.status == http.StatusUnauthorized {
			return nil, ErrTicketRejected
		}
		if res.status != http.StatusOK {
			return nil, errors.New("hub answered " + strconv.Itoa(res.status))
		}
		var s Session
		if err := json.Unmarshal(res.body, &s); err != nil {
			return nil, err
		}
		s.receivedAt, s.roundTrip = time.Now(), time.Since(sent)
		return &s, nil
	}
	return nil, last
}

// Ask sends one more authorised request, over the first name of Hub that answers.
// The caller owns the answer: for a VPN probe it holds keys and has to be wiped.
func (c *Client) Ask(ctx context.Context, ticket, path string, body []byte) (status int, answer []byte, err error) {
	for _, host := range hostsFor(PhaseClosed) {
		res, perr := c.post(ctx, host, path, ticket, body)
		if perr == nil {
			return res.status, res.body, nil
		}
		err = perr
		if ctx.Err() != nil {
			break
		}
	}
	return 0, nil, err
}

type answer struct {
	status     int
	retryAfter time.Duration
	body       []byte
}

func (c *Client) post(ctx context.Context, host, path, ticket string, body []byte) (*answer, error) {
	ctx, cancel := context.WithTimeout(ctx, hostTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+host+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "DiagTicket "+ticket)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", c.UserAgent)
	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if err != nil && res.StatusCode/100 == 2 {
		// The status line is the acknowledgement; a lost body changes nothing.
		b = nil
	}
	return &answer{status: res.StatusCode, retryAfter: parseRetryAfter(res.Header.Get("Retry-After"), time.Now()), body: b}, nil
}

func parseRetryAfter(v string, now time.Time) time.Duration {
	d := time.Duration(0)
	if n, err := strconv.Atoi(v); err == nil {
		d = time.Duration(n) * time.Second
	} else if t, err := http.ParseTime(v); err == nil {
		d = t.Sub(now)
	}
	return min(max(d, 0), maxRetryAfter)
}

// hostsFor orders the names of Hub. When .ru has just gone down the report goes
// through the other names first; afterwards .ru is the shortest way again.
func hostsFor(phase string) []string {
	ru, com, agency := targets.Get(targets.Hub).Host, targets.Get(targets.DiagCom).Host, targets.Get(targets.DiagAgency).Host
	if phase == PhaseOpen {
		return []string{com, agency, ru}
	}
	return []string{ru, com, agency}
}

type Delivery string

const (
	DeliveryIdle     Delivery = "idle"
	DeliverySent     Delivery = "sent"
	DeliveryRetry    Delivery = "retry"
	DeliveryRevoked  Delivery = "revoked"  // 401: checks go on, sending stops
	DeliveryRejected Delivery = "rejected" // 400, 409 or 413: only "Save" is left
	DeliverySpent    Delivery = "spent"    // the ticket takes no more reports, ever: a new one is needed
	DeliveryNoTicket Delivery = "no_ticket"
)

// Error codes of Hub (docs/error-handling.md) that change what happens next. Both
// come with 429.
const (
	codeSpent = "diag_ticket_spent"
	codeDaily = "diag_ticket_daily_limit"
)

type SendState struct {
	State   Delivery
	Pending int
	SentAt  time.Time
	Host    string
	Code    int
	// Daily: Hub takes no more reports today, the rest goes later.
	Daily bool
	// Rejected counts the reports Hub refused for good since the window opened.
	Rejected int
}

// Sender moves reports from the outbox to Hub while the window is open.
type Sender struct {
	Box     *Outbox
	Client  *Client
	Ticket  func() string
	OnState func(SendState)
	// OnReport tells how one report did: sent, retry, rejected, spent or revoked.
	OnReport func(Entry, Delivery)

	kick  chan struct{}
	mu    sync.Mutex
	state SendState
	now   func() time.Time
	retry map[string]*attempt
	// revoked remembers the ticket Hub refused, so a newly pasted one starts afresh.
	revoked string
	spent   string // the same for a ticket without reports left
}

type attempt struct {
	n     int
	next  time.Time
	asked bool // Hub itself asked to wait
	daily bool // until tomorrow
	spent bool // refused for good under this ticket
}

func NewSender(box *Outbox, client *Client, ticket func() string, onState func(SendState)) *Sender {
	return &Sender{Box: box, Client: client, Ticket: ticket, OnState: onState, kick: make(chan struct{}, 1), now: time.Now, retry: map[string]*attempt{}}
}

// Kick asks for a delivery round now, e.g. after Put or when the link is back.
// Reports waiting for a retry become due unless Hub itself asked to wait.
func (s *Sender) Kick() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// due makes the waiting reports try again now, unless Hub asked for the pause.
func (s *Sender) due() {
	for _, a := range s.retry {
		if !a.asked {
			a.next = time.Time{}
		}
	}
}

func (s *Sender) State() SendState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *Sender) set(st SendState) {
	s.mu.Lock()
	if st.SentAt.IsZero() {
		st.SentAt, st.Host = s.state.SentAt, s.state.Host
	}
	st.Rejected += s.state.Rejected
	s.state = st
	s.mu.Unlock()
	if s.OnState != nil {
		s.OnState(st)
	}
}

func (s *Sender) Run(ctx context.Context) {
	for {
		wait := s.round(ctx)
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-s.kick:
			s.due()
		case <-t.C:
		}
		t.Stop()
	}
}

// round tries every due report once and returns the pause before the next round.
func (s *Sender) round(ctx context.Context) time.Duration {
	const idle = time.Hour
	ticket := s.Ticket()
	if ticket == "" {
		s.set(SendState{State: DeliveryNoTicket})
		return idle
	}
	if s.revoked == ticket {
		return idle
	}
	hash := TicketHash(ticket)
	wait, waiting := idle, false
	last := SendState{State: DeliveryIdle}
	tell := func(e Entry, d Delivery) {
		if s.OnReport != nil {
			s.OnReport(e, d)
		}
	}
	for _, e := range s.Box.Pending(hash) {
		if ctx.Err() != nil {
			return idle
		}
		a := s.retry[e.ID()]
		if a == nil {
			a = &attempt{}
			s.retry[e.ID()] = a
		}
		if a.spent {
			continue
		}
		if left := a.next.Sub(s.now()); left > 0 {
			wait, waiting = min(wait, left), true
			last.Daily = last.Daily || a.daily
			continue
		}
		res, host := s.deliver(ctx, ticket, e)
		if ctx.Err() != nil {
			return idle
		}
		code, reason := 0, ""
		if res != nil {
			code, reason = res.status, res.reason()
		}
		switch {
		case res != nil && res.confirms(e.Body):
			s.forget(e)
			last.State, last.SentAt, last.Host, last.Code = DeliverySent, s.now(), host, code
			tell(e, DeliverySent)
		case code == http.StatusUnauthorized:
			s.revoked = ticket
			left := s.Box.Pending(hash)
			for _, e := range left {
				tell(e, DeliveryRevoked)
			}
			last.State, last.Pending, last.Code = DeliveryRevoked, len(left), code
			s.set(last)
			return idle
		case code == http.StatusBadRequest, code == http.StatusRequestEntityTooLarge, code == http.StatusConflict, code/100 == 2:
			// 409, or a receipt with another hash: Hub holds another report of this
			// phase, and these bytes never got in.
			s.forget(e)
			last.State, last.Code = DeliveryRejected, code
			last.Rejected++
			tell(e, DeliveryRejected)
		case code == http.StatusTooManyRequests && reason == codeSpent:
			// The rest still gets its one try: Hub answers a repeat of a kept report
			// even now. The files stay, but no new ticket takes them over by itself.
			a.spent, s.spent = true, ticket
			last.Code = code
			tell(e, DeliverySpent)
		default:
			delay := retryDelays[min(a.n, len(retryDelays)-1)]
			a.asked, a.daily = false, reason == codeDaily
			if res != nil {
				delay = max(delay, res.retryAfter)
				a.asked = res.retryAfter > 0 || code == http.StatusTooManyRequests || code == http.StatusServiceUnavailable
			}
			if a.daily {
				delay, last.Daily = max(delay, maxRetryAfter), true
			}
			a.n++
			a.next = s.now().Add(delay)
			wait, waiting = min(wait, delay), true
			last.Code = code
			tell(e, DeliveryRetry)
		}
	}
	switch {
	case s.spent == ticket:
		last.State = DeliverySpent
	case waiting:
		last.State = DeliveryRetry
	}
	last.Pending = len(s.Box.Pending(hash))
	s.set(last)
	return wait
}

// receipt holds what matters in an answer about a report, good or bad.
type receipt struct {
	Error        string `json:"error"`
	ReportSHA256 string `json:"reportSha256"`
}

func (a *answer) receipt() (r receipt) {
	json.Unmarshal(a.body, &r)
	return r
}

func (a *answer) reason() string { return a.receipt().Error }

// confirms tells whether Hub keeps exactly these bytes. A success with a lost body is
// a success; a conflict is one only when Hub names the very same hash.
func (a *answer) confirms(body string) bool {
	theirs := a.receipt().ReportSHA256
	switch {
	case a.status != http.StatusOK && a.status != http.StatusCreated && a.status != http.StatusConflict:
		return false
	case theirs == "":
		return a.status != http.StatusConflict
	}
	return theirs == SHA256([]byte(body))
}

func (s *Sender) forget(e Entry) {
	s.Box.Remove(e.ID())
	delete(s.retry, e.ID())
}

// deliver walks the names of Hub until one of them answers. Any HTTP answer is
// final for this attempt: all names lead to the same server.
func (s *Sender) deliver(ctx context.Context, ticket string, e Entry) (*answer, string) {
	for _, host := range hostsFor(e.Phase) {
		if res, err := s.Client.post(ctx, host, targets.PathReports, ticket, []byte(e.Body)); err == nil {
			return res, host
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, ""
}

// SHA256 is how Hub names a report: the hash of its exact bytes.
func SHA256(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}
