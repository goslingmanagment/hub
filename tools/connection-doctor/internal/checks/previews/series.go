package previews

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"sync/atomic"
	"time"

	"connection-doctor/internal/netx"
)

// Service files of the Cloudflare edge. Every site behind Cloudflare serves them
// under its own name without a signature, so the download uses the same name,
// address and connection as a real preview, and no fan media is ever requested.
type asset struct {
	name string
	path string
	size int64
}

var (
	svg    = asset{"opensans-300.svg", "/cdn-cgi/styles/fonts/opensans-300.svg", 53380}
	css    = asset{"cf.errors.css", "/cdn-cgi/styles/cf.errors.css", 24051}
	maincs = asset{"main.css", "/cdn-cgi/styles/main.css", 8013}

	// A filter counts bytes per connection, so one connection has to carry well
	// over 64 KiB. The next plan is used when a file of the previous one is gone.
	plans = [][]asset{{svg, css}, repeat(css, 4), repeat(maincs, 12)}
)

func repeat(a asset, n int) []asset {
	out := make([]asset, n)
	for i := range out {
		out[i] = a
	}
	return out
}

func planBytes(p []asset) int64 {
	n := int64(0)
	for _, a := range p {
		n += a.size
	}
	return n
}

type Outcome string

const (
	OutcomeOK       Outcome = "ok"
	OutcomeCut      Outcome = "cut"      // the body stopped or broke off
	OutcomeSwitched Outcome = "switched" // the series moved to another connection
	OutcomeNoAnswer Outcome = "no_answer"
	OutcomeTimeout  Outcome = "timeout"  // bytes kept coming, but the last one did not arrive in time
	OutcomeClosed   Outcome = "closed"   // the server announced "Connection: close", nothing to conclude
	OutcomeNoAsset  Outcome = "no_asset" // the files are missing or smaller than known
	OutcomeTooBig   Outcome = "too_big"  // the files have grown over the traffic limit
	OutcomeProto    Outcome = "protocol" // HTTP/2 was asked for but not negotiated
	OutcomeStopped  Outcome = "stopped"
)

// Series is one connection that downloaded several files in a row.
type Series struct {
	Host     string
	Addr     netip.Addr
	Proto    string // h2 or http/1.1
	Outcome  Outcome
	Class    string
	Stage    string
	Body     int64 // bytes of files on this connection
	Expected int64
	Raw      int64 // bytes the socket received
	Files    int   // completed files
	Planned  int
	File     string // the file it stopped on
	TTFB     time.Duration
	Total    time.Duration
	Silence  time.Duration // how long the peer had been silent at the end
	SameConn bool
	conn     *netx.Conn
	closing  bool
}

func (s *Series) OK() bool { return s.Outcome == OutcomeOK }

// Broken is a failure of the path, as opposed to a missing test file.
func (s *Series) Broken() bool {
	return s.Outcome == OutcomeCut || s.Outcome == OutcomeSwitched || s.Outcome == OutcomeNoAnswer || s.Outcome == OutcomeTimeout
}

const (
	seriesLimit = 20 * time.Second
	// seriesBytes is the most one connection brings: enough for every plan above.
	seriesBytes = 96 << 10
)

type seriesOptions struct {
	http1 bool
	// left is the traffic the whole suite may still spend; nil: only the limit of
	// one connection counts.
	left *atomic.Int64
}

// take reserves n bytes for one file, or refuses and reserves nothing.
func (o seriesOptions) take(n, spent int64) bool {
	if n > seriesBytes-spent {
		return false
	}
	if o.left != nil && o.left.Add(-n) < 0 {
		o.left.Add(n)
		return false
	}
	return true
}

// download walks the plans until one has all its files and fits the limit.
func download(ctx context.Context, n *netx.Stack, host string, a netip.Addr, o seriesOptions) *Series {
	var s *Series
	for _, p := range plans {
		if s = runSeries(ctx, n, host, a, p, o); s.Outcome != OutcomeNoAsset && s.Outcome != OutcomeTooBig {
			break
		}
	}
	return s
}

func runSeries(ctx context.Context, n *netx.Stack, host string, a netip.Addr, plan []asset, o seriesOptions) *Series {
	s := &Series{Host: host, Addr: a, Proto: "h2", Expected: planBytes(plan), Planned: len(plan), SameConn: true}
	if o.http1 {
		s.Proto = "http/1.1"
	}
	start := time.Now()
	ctx, cancel := context.WithTimeoutCause(ctx, seriesLimit, errLate)
	defer cancel()
	var current atomic.Pointer[netx.Conn]
	tr := n.Transport(netx.Options{Pin: a, HTTP1: o.http1, KeepAlive: true, OnConn: func(c *netx.Conn) { current.Store(c) }})
	var first net.Conn // the connection the whole series must stay on
	defer func() {
		s.Total = time.Since(start)
		if c := current.Load(); c != nil {
			s.Raw, s.Silence, s.conn = c.BytesRead(), time.Since(c.LastRead()), c
			c.Close()
		}
		tr.CloseIdleConnections()
	}()
	for _, file := range plan {
		if !s.one(ctx, n, tr, file, o, &first, &current) {
			s.File = file.name
			return s
		}
		s.Files++
	}
	s.Outcome = OutcomeOK
	return s
}

// one downloads a file and reports whether the series may go on.
func (s *Series) one(ctx context.Context, n *netx.Stack, tr *http.Transport, file asset, o seriesOptions, first *net.Conn, current *atomic.Pointer[netx.Conn]) bool {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	start := time.Now()
	stop := netx.WatchIdle(n.Idle, start, current.Load, func() { cancel(netx.ErrStalled) })
	defer stop()

	stage := atomic.Value{}
	stage.Store(netx.StageConnect)
	var got atomic.Pointer[net.Conn]
	tctx := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeStart: func() { stage.Store(netx.StageTLS) },
		GotConn: func(i httptrace.GotConnInfo) {
			stage.Store(netx.StageHeaders)
			got.Store(&i.Conn)
		},
	})
	end := func(o Outcome, err error, at string) bool {
		if cause := context.Cause(ctx); errors.Is(cause, netx.ErrStalled) {
			err = netx.ErrStalled
		}
		s.Outcome, s.Stage, s.Class = o, netx.StageOf(err, at), netx.Classify(err)
		switch cause := context.Cause(ctx); {
		case cause == errLate && s.Body > 0:
			s.Outcome = OutcomeTimeout
		case errors.Is(cause, context.Canceled), cause != errLate && errors.Is(cause, context.DeadlineExceeded):
			s.Outcome = OutcomeStopped // by the window or by the time of the whole suite
		}
		return false
	}
	// net/http quietly repeats a GET on a new socket when the old one died, which
	// would hide the very cut this check looks for.
	moved := func() bool {
		c := got.Load()
		if c == nil {
			return false
		}
		if *first == nil {
			*first = *c
		}
		return *first != *c
	}

	req, err := http.NewRequestWithContext(tctx, http.MethodGet, "https://"+s.Host+file.path, nil)
	if err != nil {
		return end(OutcomeNoAnswer, err, netx.StageConnect)
	}
	req.Header.Set("Accept-Encoding", "identity") // a compressed file would be too small to notice a cut
	req.Header.Set("User-Agent", n.UserAgent)
	res, err := tr.RoundTrip(req)
	if moved() {
		s.SameConn = false
		if res != nil {
			res.Body.Close()
		}
		if s.closing {
			return end(OutcomeClosed, errMoved, netx.StageHeaders)
		}
		return end(OutcomeSwitched, errMoved, netx.StageHeaders)
	}
	if err != nil {
		// Without headers on the first file the path never opened; later it is a cut.
		if s.Files > 0 {
			return end(OutcomeCut, err, stage.Load().(string))
		}
		return end(OutcomeNoAnswer, err, stage.Load().(string))
	}
	defer res.Body.Close()
	if s.TTFB == 0 {
		s.TTFB = time.Since(start)
	}
	if want := map[string]int{"h2": 2, "http/1.1": 1}[s.Proto]; res.ProtoMajor != want {
		return end(OutcomeProto, errProtocol, netx.StageHeaders)
	}
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Encoding") != "" || res.ContentLength < file.size {
		return end(OutcomeNoAsset, errAsset, netx.StageHeaders)
	}
	if !o.take(res.ContentLength, s.Body) {
		return end(OutcomeTooBig, errTooBig, netx.StageHeaders)
	}
	// The extra byte lets the end of the file be seen, so the connection stays usable.
	body := io.LimitReader(res.Body, res.ContentLength+1)
	buf := make([]byte, 16<<10)
	read := int64(0)
	for {
		k, err := body.Read(buf)
		read += int64(k)
		s.Body += int64(k)
		if err == io.EOF {
			break
		}
		if err != nil {
			return end(OutcomeCut, err, netx.StageBody)
		}
	}
	if read != res.ContentLength {
		return end(OutcomeCut, io.ErrUnexpectedEOF, netx.StageBody)
	}
	s.closing = res.Close
	return true
}

var (
	errProtocol = errors.New("unexpected protocol")
	errMoved    = errors.New("the series moved to another connection")
	errAsset    = errors.New("test file is missing or smaller than expected")
	errTooBig   = errors.New("test file is over the traffic limit")
	errLate     = fmt.Errorf("no last byte in %s: %w", seriesLimit, context.DeadlineExceeded)
)
