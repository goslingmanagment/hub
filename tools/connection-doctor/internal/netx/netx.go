// Package netx is the only network door of the checks: no system proxy, no
// cookies, no redirects, certificates always verified, every socket counted.
package netx

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"sync/atomic"
	"time"
)

const (
	StageDNS     = "dns"
	StageConnect = "connect"
	StageTLS     = "tls"
	StageHeaders = "headers"
	StageBody    = "body"

	ClassTimeout     = "timeout"
	ClassRefused     = "refused"
	ClassReset       = "reset"
	ClassDNS         = "dns"
	ClassTLS         = "tls"
	ClassHTTP        = "http"
	ClassFiltered    = "local_filter"
	ClassCanceled    = "canceled"
	ClassUnreachable = "unreachable"
	ClassEOF         = "eof"
	ClassOther       = "other"
)

type Stack struct {
	// Resolve asks the system resolver; network is "ip4", "ip6" or "ip".
	Resolve func(ctx context.Context, network, host string) ([]netip.Addr, error)
	// Dial opens a TCP or UDP socket to a literal address. Tests replace it.
	Dial      func(ctx context.Context, network string, to netip.AddrPort) (net.Conn, error)
	RootCAs   *x509.CertPool
	UserAgent string
	Idle      time.Duration // silence after which a transfer counts as stuck
}

func New(version string) *Stack {
	d := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: -1}
	return &Stack{
		Resolve: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			addrs, err := net.DefaultResolver.LookupNetIP(ctx, network, host)
			for i := range addrs {
				addrs[i] = addrs[i].Unmap()
			}
			return addrs, err
		},
		Dial: func(ctx context.Context, network string, to netip.AddrPort) (net.Conn, error) {
			return d.DialContext(ctx, network, to.String())
		},
		UserAgent: "ChatGoose-Doctor/" + version,
		Idle:      5 * time.Second,
	}
}

// StageError says at which step a connection failed.
type StageError struct {
	Stage string
	Err   error
}

func (e *StageError) Error() string { return e.Stage + ": " + e.Err.Error() }
func (e *StageError) Unwrap() error { return e.Err }

// Classify maps an error to a class of the report schema.
func Classify(err error) string {
	is := func(list []error) bool {
		for _, t := range list {
			if errors.Is(err, t) {
				return true
			}
		}
		return false
	}
	var (
		dnsErr  *net.DNSError
		netErr  net.Error
		certErr *tls.CertificateVerificationError
		alert   tls.AlertError
		rec     tls.RecordHeaderError
	)
	switch {
	case err == nil:
		return ""
	case errors.As(err, &dnsErr):
		if dnsErr.IsTimeout {
			return ClassTimeout
		}
		return ClassDNS
	case is(errFiltered):
		return ClassFiltered
	case is(errRefused):
		return ClassRefused
	case is(errReset):
		return ClassReset
	case is(errUnreachable):
		return ClassUnreachable
	case errors.Is(err, ErrStalled), errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return ClassTimeout
	case errors.As(err, &certErr), errors.As(err, &alert), errors.As(err, &rec):
		return ClassTLS
	case errors.Is(err, context.Canceled):
		return ClassCanceled
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return ClassEOF
	}
	return ClassOther
}

// StageOf returns the stage recorded in err, or fallback.
func StageOf(err error, fallback string) string {
	var se *StageError
	if errors.As(err, &se) {
		return se.Stage
	}
	return fallback
}

// Conn counts raw socket bytes: a volume filter counts them, not body bytes.
type Conn struct {
	net.Conn
	Addr      netip.Addr
	read      atomic.Int64
	written   atomic.Int64
	firstSend atomic.Int64
	lastRead  atomic.Int64 // monotonic offset from start
	lastWrite atomic.Int64
	start     time.Time
}

func Count(c net.Conn, a netip.Addr) *Conn { return &Conn{Conn: c, Addr: a, start: time.Now()} }

func (c *Conn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.read.Add(int64(n))
		c.lastRead.Store(int64(time.Since(c.start)))
	}
	return n, err
}

func (c *Conn) Write(p []byte) (int, error) {
	c.firstSend.CompareAndSwap(0, int64(len(p)))
	n, err := c.Conn.Write(p)
	c.written.Add(int64(n))
	c.lastWrite.Store(int64(time.Since(c.start)))
	return n, err
}

func (c *Conn) BytesRead() int64 { return c.read.Load() }

// FirstWrite is the size of the first send: for TLS, the ClientHello record.
func (c *Conn) FirstWrite() int64 { return c.firstSend.Load() }

// LastRead is when the last byte arrived.
func (c *Conn) LastRead() time.Time { return c.start.Add(time.Duration(c.lastRead.Load())) }

// LastWrite is when the system last took bytes from us: while it does, an upload
// is still moving.
func (c *Conn) LastWrite() time.Time { return c.start.Add(time.Duration(c.lastWrite.Load())) }

// DialPinned connects to a literal address.
func (s *Stack) DialPinned(ctx context.Context, a netip.Addr) (*Conn, error) {
	c, err := s.Dial(ctx, "tcp", netip.AddrPortFrom(a, 443))
	if err != nil {
		return nil, &StageError{StageConnect, err}
	}
	return Count(c, a), nil
}

// DialHost resolves a name with the system resolver and tries its addresses,
// IPv4 first, splitting the remaining time between them.
func (s *Stack) DialHost(ctx context.Context, host string) (*Conn, netip.Addr, error) {
	addrs, err := s.Resolve(ctx, "ip", host)
	if err != nil {
		return nil, netip.Addr{}, &StageError{StageDNS, err}
	}
	order := make([]netip.Addr, 0, len(addrs))
	for _, v4 := range []bool{true, false} {
		for _, a := range addrs {
			if a.Is4() == v4 {
				order = append(order, a)
			}
		}
	}
	if len(order) == 0 {
		return nil, netip.Addr{}, &StageError{StageDNS, &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}}
	}
	order = order[:min(len(order), 3)]
	var last error
	for i, a := range order {
		try, cancel := ctx, context.CancelFunc(func() {})
		if dl, ok := ctx.Deadline(); ok && i < len(order)-1 {
			try, cancel = context.WithTimeout(ctx, time.Until(dl)/time.Duration(len(order)-i))
		}
		c, err := s.DialPinned(try, a)
		cancel()
		if err == nil {
			return c, a, nil
		}
		last = err
	}
	return nil, order[0], last
}

// Options of a single-purpose HTTP client. Every check builds its own, so two
// measurements never share a connection.
type Options struct {
	Pin       netip.Addr // connect here instead of resolving the name
	HTTP1     bool       // refuse HTTP/2
	KeepAlive bool
	OnConn    func(*Conn)
}

func (s *Stack) Transport(o Options) *http.Transport {
	var p http.Protocols
	p.SetHTTP1(true)
	next := []string{"http/1.1"}
	if !o.HTTP1 {
		p.SetHTTP2(true)
		next = []string{"h2", "http/1.1"}
	}
	return &http.Transport{
		Proxy:              nil,
		Protocols:          &p,
		DisableCompression: true,
		DisableKeepAlives:  !o.KeepAlive,
		MaxConnsPerHost:    1,
		TLSClientConfig:    &tls.Config{RootCAs: s.RootCAs, NextProtos: next},
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			var (
				c   *Conn
				err error
			)
			if o.Pin.IsValid() {
				c, err = s.DialPinned(ctx, o.Pin)
			} else {
				host, _, _ := net.SplitHostPort(addr)
				c, _, err = s.DialHost(ctx, host)
			}
			if err != nil {
				return nil, err
			}
			if o.OnConn != nil {
				o.OnConn(c)
			}
			return c, nil
		},
	}
}

// APIClient is used for talking to Hub with a ticket: a fresh connection per
// request, no redirects, no cookie jar.
func (s *Stack) APIClient() *http.Client {
	return &http.Client{
		Transport:     s.Transport(Options{}),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// ErrStalled: the peer went silent for longer than the idle limit.
var ErrStalled = errors.New("no bytes from the peer")

// Fetch is the outcome of one request.
type Fetch struct {
	Status  int
	Proto   string
	Header  http.Header
	Body    []byte // first KeepBody bytes
	Bytes   int64
	Length  int64 // Content-Length, -1 when absent
	Raw     int64
	Addr    netip.Addr
	TTFB    time.Duration
	Total   time.Duration
	Err     error
	Stage   string // where it failed
	Class   string
	Stalled bool
	Reused  bool // the connection was already open: the time has no handshake in it
	Moved   bool // on a Line: the request went out on another connection than the first one
	Closing bool // the server announced that it closes the connection
	Conn    *Conn
}

// OK means a complete answer with the expected status.
func (f *Fetch) OK() bool { return f.Err == nil && f.Status/100 == 2 }

// Reached means the server sent response headers, whatever the status.
func (f *Fetch) Reached() bool { return f.Status != 0 }

// Busy means nginx refused the measurement because too many people are measuring.
func (f *Fetch) Busy() bool { return f.Status == http.StatusTooManyRequests }

type FetchOptions struct {
	Options
	Method   string        // default is GET
	Idle     time.Duration // default is Stack.Idle
	Header   http.Header
	KeepBody int
	OnBody   func([]byte) // sees every piece of the answer as it arrives
	// Body of BodySize bytes is sent with an explicit Content-Length.
	Body     io.Reader
	BodySize int64
}

// Get fetches https://host/path to the last byte over a connection of its own.
func (s *Stack) Get(ctx context.Context, host, path string, o FetchOptions) *Fetch {
	l := s.Line(host, o.Options)
	defer l.Close()
	return l.Do(ctx, path, o)
}

// Line is one connection for several requests in a row. Go quietly opens a new
// one when the old one has died, so every answer says whether it moved.
type Line struct {
	s     *Stack
	host  string
	pin   netip.Addr
	tr    *http.Transport
	conn  atomic.Pointer[Conn]
	first net.Conn
}

// Line prepares a connection; it opens with the first request. The requests must
// come one after another.
func (s *Stack) Line(host string, o Options) *Line {
	l := &Line{s: s, host: host, pin: o.Pin}
	outer := o.OnConn
	o.OnConn = func(c *Conn) {
		l.conn.Store(c)
		if outer != nil {
			outer(c)
		}
	}
	l.tr = s.Transport(o)
	return l
}

func (l *Line) Close() {
	if c := l.conn.Load(); c != nil {
		c.Close()
	}
	l.tr.CloseIdleConnections()
}

// Do sends one request and reads the answer to the end. Options.Options is taken
// from Line, not from here.
func (l *Line) Do(ctx context.Context, path string, o FetchOptions) *Fetch {
	f := &Fetch{Length: -1, Addr: l.pin}
	start := time.Now()
	idle := o.Idle
	if idle == 0 {
		idle = l.s.Idle
	}
	var (
		stage  atomic.Value
		got    atomic.Pointer[net.Conn]
		reused atomic.Bool
	)
	stage.Store(StageConnect)
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeStart: func() { stage.Store(StageTLS) },
		GotConn: func(i httptrace.GotConnInfo) {
			stage.Store(StageHeaders)
			got.Store(&i.Conn)
			reused.Store(i.Reused)
		},
	})
	stop := WatchIdle(idle, start, l.conn.Load, func() { cancel(ErrStalled) })
	defer stop()
	defer func() {
		f.Total = time.Since(start)
		if c := l.conn.Load(); c != nil {
			f.Conn, f.Raw, f.Addr = c, c.BytesRead(), c.Addr
		}
		if c := got.Load(); c != nil {
			if l.first == nil {
				l.first = *c
			}
			f.Moved, f.Reused = l.first != *c, reused.Load()
		}
	}()
	fail := func(err error, at string) *Fetch {
		if cause := context.Cause(ctx); errors.Is(cause, ErrStalled) {
			err, f.Stalled = &StageError{StageOf(err, at), ErrStalled}, true
		}
		f.Err, f.Stage, f.Class = err, StageOf(err, at), Classify(err)
		return f
	}
	method := o.Method
	if method == "" {
		method = http.MethodGet
	}
	req, err := http.NewRequestWithContext(ctx, method, "https://"+l.host+path, o.Body)
	if err != nil {
		return fail(err, StageDNS)
	}
	if o.Body != nil {
		req.ContentLength = o.BodySize
	}
	for k, v := range o.Header {
		req.Header[k] = v
	}
	req.Header.Set("User-Agent", l.s.UserAgent)
	if req.Header.Get("Accept-Encoding") == "" {
		req.Header.Set("Accept-Encoding", "identity")
	}
	res, err := l.tr.RoundTrip(req)
	if err != nil {
		return fail(err, stage.Load().(string))
	}
	defer res.Body.Close()
	f.TTFB = time.Since(start)
	f.Status, f.Proto, f.Header, f.Length, f.Closing = res.StatusCode, res.Proto, res.Header, res.ContentLength, res.Close
	buf := make([]byte, 16<<10)
	for {
		n, err := res.Body.Read(buf)
		f.Bytes += int64(n)
		if n > 0 && o.OnBody != nil {
			o.OnBody(buf[:n])
		}
		if room := o.KeepBody - len(f.Body); room > 0 {
			f.Body = append(f.Body, buf[:min(n, room)]...)
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return fail(err, StageBody)
		}
	}
	if f.Length >= 0 && f.Bytes != f.Length && method != http.MethodHead {
		return fail(io.ErrUnexpectedEOF, StageBody)
	}
	f.Stage = ""
	return f
}

// WatchIdle calls onStall once when the connection has been silent for idle.
// The clock starts at since and restarts with every received byte.
func WatchIdle(idle time.Duration, since time.Time, conn func() *Conn, onStall func()) (stop func()) {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(max(idle/50, 5*time.Millisecond))
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
			}
			last := since
			if c := conn(); c != nil && c.LastRead().After(last) {
				last = c.LastRead()
			}
			if time.Since(last) > idle {
				onStall()
				return
			}
		}
	}()
	var once atomic.Bool
	return func() {
		if once.CompareAndSwap(false, true) {
			close(done)
		}
	}
}

// Handshake is the outcome of a TCP+TLS attempt without any HTTP on top.
type Handshake struct {
	Addr      netip.Addr
	TCP       time.Duration
	TLS       time.Duration
	HelloSize int64
	Version   string
	Curve     string
	IssuerOrg string
	Trusted   bool
	Alert     bool // the server answered with a TLS alert: the packets got through
	Err       error
	Stage     string
	Class     string
}

func (h *Handshake) OK() bool { return h.Err == nil }

type HandshakeOptions struct {
	Pin    netip.Addr
	SNI    string // defaults to host
	Curves []tls.CurveID
	// Inspect completes the handshake whatever the certificate and reports who
	// issued it. No request ever follows such a handshake.
	Inspect bool
}

// Small and big ClientHello: about 310 and 1540 bytes. The post-quantum key
// share alone pushes the hello over one packet, without any custom TLS stack.
var (
	SmallHello = []tls.CurveID{tls.X25519}
	BigHello   = []tls.CurveID{tls.X25519MLKEM768, tls.X25519}
)

func (s *Stack) Handshake(ctx context.Context, host string, o HandshakeOptions) *Handshake {
	h := &Handshake{}
	fail := func(err error, at string) *Handshake {
		var alert tls.AlertError
		h.Alert = errors.As(err, &alert) || isRemoteAlert(err)
		h.Err, h.Stage, h.Class = err, StageOf(err, at), Classify(err)
		if h.Alert {
			h.Class = ClassTLS
		}
		return h
	}
	start := time.Now()
	var (
		c   *Conn
		err error
	)
	if o.Pin.IsValid() {
		h.Addr = o.Pin
		c, err = s.DialPinned(ctx, o.Pin)
	} else {
		c, h.Addr, err = s.DialHost(ctx, host)
	}
	if err != nil {
		return fail(err, StageConnect)
	}
	defer c.Close()
	h.TCP = time.Since(start)
	sni := o.SNI
	if sni == "" {
		sni = host
	}
	cfg := &tls.Config{ServerName: sni, RootCAs: s.RootCAs, CurvePreferences: o.Curves, NextProtos: []string{"h2", "http/1.1"}, InsecureSkipVerify: o.Inspect}
	t := tls.Client(c, cfg)
	start = time.Now()
	err = t.HandshakeContext(ctx)
	h.TLS, h.HelloSize = time.Since(start), c.FirstWrite()
	if err != nil {
		return fail(err, StageTLS)
	}
	st := t.ConnectionState()
	h.Version, h.Curve = tls.VersionName(st.Version), st.CurveID.String()
	if len(st.PeerCertificates) > 0 {
		leaf := st.PeerCertificates[0]
		if org := leaf.Issuer.Organization; len(org) > 0 {
			h.IssuerOrg = org[0]
		} else {
			h.IssuerOrg = leaf.Issuer.CommonName
		}
		inter := x509.NewCertPool()
		for _, ic := range st.PeerCertificates[1:] {
			inter.AddCert(ic)
		}
		_, verr := leaf.Verify(x509.VerifyOptions{DNSName: sni, Roots: s.RootCAs, Intermediates: inter})
		h.Trusted = verr == nil
	}
	return h
}

// isRemoteAlert recognises an alert sent by the server: crypto/tls reports it as
// a net.OpError with Op "remote error".
func isRemoteAlert(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "remote error"
}
