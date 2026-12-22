package wire

import (
	"bytes"
	"context"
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
	DeliveryRejected Delivery = "rejected" // 400 or 413: only "Save" is left
	DeliveryNoTicket Delivery = "no_ticket"
)

type SendState struct {
	State   Delivery
	Pending int
	SentAt  time.Time
	Host    string
	Code    int
}

// Sender moves reports from the outbox to Hub while the window is open.
type Sender struct {
	Box     *Outbox
	Client  *Client
	Ticket  func() string
	OnState func(SendState)

	kick  chan struct{}
	mu    sync.Mutex
	state SendState
	now   func() time.Time
	retry map[string]*attempt
	// revoked remembers the ticket Hub refused, so a newly pasted one starts afresh.
	revoked string
}

type attempt struct {
	n    int
	next time.Time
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
	wait := idle
	last := SendState{State: DeliveryIdle}
	for _, e := range s.Box.Pending(hash) {
		if ctx.Err() != nil {
			return idle
		}
		a := s.retry[e.ID()]
		if a == nil {
			a = &attempt{}
			s.retry[e.ID()] = a
		}
		if left := a.next.Sub(s.now()); left > 0 {
			wait = min(wait, left)
			last.State = DeliveryRetry
			continue
		}
		res, host := s.deliver(ctx, ticket, e)
		if ctx.Err() != nil {
			return idle
		}
		code := 0
		if res != nil {
			code = res.status
		}
		switch code {
		case http.StatusOK, http.StatusCreated, http.StatusConflict:
			// 409: Hub already holds another version of this phase.
			s.forget(e)
			last = SendState{State: DeliverySent, SentAt: s.now(), Host: host, Code: code}
		case http.StatusUnauthorized:
			s.revoked = ticket
			s.set(SendState{State: DeliveryRevoked, Pending: len(s.Box.Pending(hash)), Code: code})
			return idle
		case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
			s.forget(e)
			last = SendState{State: DeliveryRejected, Code: code}
		default:
			delay := retryDelays[min(a.n, len(retryDelays)-1)]
			if res != nil {
				delay = max(delay, res.retryAfter)
			}
			a.n++
			a.next = s.now().Add(delay)
			wait = min(wait, delay)
			last = SendState{State: DeliveryRetry, Code: code}
		}
	}
	last.Pending = len(s.Box.Pending(hash))
	s.set(last)
	return wait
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
