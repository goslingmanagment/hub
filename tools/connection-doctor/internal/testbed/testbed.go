// Package testbed is a small internet on loopback for tests: one TLS server per
// destination address, with filters that act the way real ones do. Doctor itself
// never imports it (internal/guard_test.go checks that).
package testbed

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
)

// Path describes what happens to one connection.
type Path struct {
	Refuse     bool
	Silent     bool  // TCP opens, then nothing ever comes back
	CutAfter   int64 // the server's bytes after this many vanish; 0 means no limit
	MaxHello   int64 // a larger ClientHello is swallowed
	DropIdle   bool  // the server closes the connection after every answer without saying so
	OnlyHTTP1  bool
	HTTP1Whole bool // CutAfter spares HTTP/1.1
	// Life is how long a connection carries data; after that everything vanishes.
	Life time.Duration
}

type Bed struct {
	T *testing.T

	mu      sync.Mutex
	DNS     map[string][]netip.Addr
	Rule    func(dst netip.Addr, sni string) Path
	Handler http.Handler // answers after the built-in files
	Missing map[string]bool
	Issuer  string // organisation of the certificate authority

	roots   *x509.CertPool
	cert    tls.Certificate
	servers map[netip.Addr]net.Listener
	Hits    map[string]int
}

func New(t *testing.T, dns map[string][]netip.Addr) *Bed {
	b := &Bed{T: t, DNS: dns, Missing: map[string]bool{}, servers: map[netip.Addr]net.Listener{}, Hits: map[string]int{}, Issuer: "Let's Encrypt"}
	return b
}

// Set changes the bed while requests are running.
func (b *Bed) Set(edit func(*Bed)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	edit(b)
}

func (b *Bed) path(dst netip.Addr, sni string) Path {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.Rule == nil {
		return Path{}
	}
	return b.Rule(dst, sni)
}

// Stack returns a network that leads into the bed.
func (b *Bed) Stack() *netx.Stack {
	b.issue()
	s := netx.New("test")
	s.RootCAs, s.Idle = b.roots, 250*time.Millisecond
	s.Resolve = func(_ context.Context, network, host string) ([]netip.Addr, error) {
		b.mu.Lock()
		defer b.mu.Unlock()
		var out []netip.Addr
		for _, a := range b.DNS[host] {
			if network == "ip" || (network == "ip4") == a.Is4() {
				out = append(out, a)
			}
		}
		if len(out) == 0 {
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		}
		return out, nil
	}
	s.Dial = func(ctx context.Context, network string, to netip.AddrPort) (net.Conn, error) {
		if network == "udp" {
			return blackhole(ctx)
		}
		if b.path(to.Addr(), "").Refuse {
			return nil, &net.OpError{Op: "dial", Net: network, Err: syscall.ECONNREFUSED}
		}
		var d net.Dialer
		return d.DialContext(ctx, "tcp", b.server(to.Addr()))
	}
	return s
}

// blackhole is a UDP socket to a port where nobody answers.
func blackhole(ctx context.Context) (net.Conn, error) {
	pc, err := net.ListenPacket("udp", "localhost:0")
	if err != nil {
		return nil, err
	}
	context.AfterFunc(ctx, func() { pc.Close() })
	return net.Dial("udp", pc.LocalAddr().String())
}

func (b *Bed) issue() {
	if b.roots != nil {
		return
	}
	now := time.Now()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{Organization: []string{b.Issuer}, CommonName: "Test CA"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		b.T.Fatal(err)
	}
	ca, _ = x509.ParseCertificate(caDER)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "test"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	for _, t := range targets.All() {
		leaf.DNSNames = append(leaf.DNSNames, t.Host)
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, caKey)
	if err != nil {
		b.T.Fatal(err)
	}
	b.cert = tls.Certificate{Certificate: [][]byte{der, caDER}, PrivateKey: key}
	b.roots = x509.NewCertPool()
	b.roots.AddCert(ca)
}

// server starts the listener of one destination address on first use.
func (b *Bed) server(dst netip.Addr) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if l := b.servers[dst]; l != nil {
		return l.Addr().String()
	}
	l, err := net.Listen("tcp", "localhost:0")
	if err != nil {
		b.T.Fatal(err)
	}
	b.servers[dst] = l
	cfg := &tls.Config{Certificates: []tls.Certificate{b.cert}, NextProtos: []string{"h2", "http/1.1"}}
	cfg.GetConfigForClient = func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		c := h.Conn.(*filtered)
		p := b.path(dst, h.ServerName)
		if p.HTTP1Whole && !slices.Contains(h.SupportedProtos, "h2") {
			p.CutAfter = 0
		}
		c.apply(p)
		if p.OnlyHTTP1 {
			own := cfg.Clone()
			own.NextProtos, own.GetConfigForClient = []string{"http/1.1"}, nil
			return own, nil
		}
		if h.ServerName == targets.NeutralName {
			return nil, tls.AlertError(112)
		}
		return nil, nil
	}
	srv := &http.Server{
		Handler:   http.HandlerFunc(b.serve),
		TLSConfig: cfg,
		ErrorLog:  log.New(io.Discard, "", 0),
		ConnState: func(c net.Conn, st http.ConnState) {
			if st != http.StateIdle {
				return
			}
			if t, ok := c.(*tls.Conn); ok {
				if f := t.NetConn().(*filtered); f.dropsIdle() {
					f.Conn.Close()
				}
			}
		},
	}
	go srv.ServeTLS(wrap{l}, "", "")
	b.T.Cleanup(func() { srv.Close() })
	return l.Addr().String()
}

func (b *Bed) serve(w http.ResponseWriter, r *http.Request) {
	host := r.TLS.ServerName
	b.mu.Lock()
	b.Hits[host+r.URL.Path]++
	missing, next := b.Missing[r.URL.Path], b.Handler
	b.mu.Unlock()
	if size, ok := files[r.URL.Path]; ok && !missing {
		if r.Header.Get("Accept-Encoding") != "identity" {
			size /= 5
		}
		w.Header().Set("Content-Length", strconv.Itoa(size))
		io.WriteString(w, strings.Repeat("x", size))
		return
	}
	switch r.URL.Path {
	case targets.PathRobots:
		io.WriteString(w, "User-agent: *\n")
	case targets.PathHealth:
		if missing { // nginx is up, and the API behind it is not
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		io.WriteString(w, `{"ok":true}`)
	case targets.PathPing:
		io.WriteString(w, `{"ok":true,"ip":"203.0.113.7"}`)
	case targets.PathTrace:
		io.WriteString(w, "fl=1\nip=203.0.113.7\ncolo=AMS\nloc=NL\nhttp=http/2\ntls=TLSv1.3\n")
	case "/dns-query":
		io.WriteString(w, `{"Status":0,"Answer":[]}`)
	default:
		if next != nil {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cf-Ray", "0123456789abcdef-AMS")
		w.Header().Set("Server", "cloudflare")
		http.Error(w, "Bad Request", http.StatusBadRequest)
	}
}

var files = map[string]int{
	"/cdn-cgi/styles/fonts/opensans-300.svg": 53380,
	"/cdn-cgi/styles/cf.errors.css":          24051,
	"/cdn-cgi/styles/main.css":               8013,
	targets.PathOG:                           66193,
	targets.PathBlock:                        65536,
}

type wrap struct{ net.Listener }

func (w wrap) Accept() (net.Conn, error) {
	c, err := w.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &filtered{Conn: c, born: time.Now()}, nil
}

// filtered swallows the server's bytes the way a volume filter does: the sender
// sees success, the receiver sees silence.
type filtered struct {
	net.Conn
	born    time.Time
	mu      sync.Mutex
	path    Path
	in, out int64
}

func (c *filtered) apply(p Path) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if p.MaxHello > 0 && c.in > p.MaxHello {
		p.Silent = true
	}
	c.path = p
}

func (c *filtered) dropsIdle() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.path.DropIdle
}

func (c *filtered) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.mu.Lock()
	c.in += int64(n)
	c.mu.Unlock()
	return n, err
}

func (c *filtered) Write(p []byte) (int, error) {
	c.mu.Lock()
	pass := int64(len(p))
	switch {
	case c.path.Silent, c.path.Life > 0 && time.Since(c.born) > c.path.Life:
		pass = 0
	case c.path.CutAfter > 0:
		pass = min(pass, max(0, c.path.CutAfter-c.out))
	}
	c.out += int64(len(p))
	c.mu.Unlock()
	if pass > 0 {
		if n, err := c.Conn.Write(p[:pass]); err != nil {
			return n, err
		}
	}
	return len(p), nil
}

// Addrs parses literals.
func Addrs(in ...string) []netip.Addr {
	out := make([]netip.Addr, len(in))
	for i, s := range in {
		out[i] = netip.MustParseAddr(s)
	}
	return out
}
