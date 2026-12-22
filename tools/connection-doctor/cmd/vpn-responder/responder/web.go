package responder

import (
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/tun/netstack"

	"connection-doctor/internal/awg"
)

const (
	perSlot   = 2  // connections of one slot at a time
	perServer = 24 // of all of them: buffers of the stack are the largest use of memory
	overhead  = awg.BlobBytes / 8
)

// web answers inside the tunnel. There is no log: who probed and when is nobody's
// business.
type web struct {
	srv  *http.Server
	link *filter
	prod string

	mu    sync.Mutex
	open  int
	slots map[netip.Addr]int
}

func serve(stack *netstack.Net, link *filter, prod string) (*web, error) {
	w := &web{link: link, prod: prod, slots: map[netip.Addr]int{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+awg.PathBlob, w.blob)
	mux.HandleFunc("POST "+awg.PathSink, w.sink)
	mux.HandleFunc("GET "+awg.PathProd, w.status)
	w.srv = &http.Server{
		Handler: mux, ErrorLog: log.New(io.Discard, "", 0), MaxHeaderBytes: 4 << 10,
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 45 * time.Second, WriteTimeout: 45 * time.Second, IdleTimeout: 5 * time.Second,
	}
	w.srv.SetKeepAlivesEnabled(false)
	for _, a := range []netip.Addr{awg.Target(0), awg.Target(1)} {
		l, err := stack.ListenTCPAddrPort(netip.AddrPortFrom(a, awg.Port))
		if err != nil {
			w.srv.Close()
			return nil, err
		}
		go w.srv.Serve(limited{l, w})
	}
	return w, nil
}

func (w *web) close() { w.srv.Close() }

func (w *web) enter(a netip.Addr) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.open >= perServer || w.slots[a] >= perSlot {
		return false
	}
	w.open++
	w.slots[a]++
	return true
}

func (w *web) leave(a netip.Addr) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.open--
	if w.slots[a]--; w.slots[a] == 0 {
		delete(w.slots, a)
	}
}

// limited closes the connections above the limits at once.
type limited struct {
	net.Listener
	w *web
}

func (l limited) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		a := peerOf(c.RemoteAddr().String())
		if !l.w.enter(a) {
			c.Close()
			continue
		}
		return &counted{Conn: c, leave: sync.OnceFunc(func() { l.w.leave(a) })}, nil
	}
}

type counted struct {
	net.Conn
	leave func()
}

func (c *counted) Close() error {
	c.leave()
	return c.Conn.Close()
}

func peerOf(s string) netip.Addr {
	a, _ := netip.ParseAddrPort(s)
	return a.Addr().Unmap()
}

// afford refuses a transfer that would run dry in the middle and look like a cut.
func (w *web) afford(rw http.ResponseWriter, r *http.Request) bool {
	if w.link.left(peerOf(r.RemoteAddr)) >= awg.BlobBytes+overhead {
		return true
	}
	rw.Header().Set("Retry-After", "60")
	http.Error(rw, "try again in a minute", http.StatusTooManyRequests)
	return false
}

func (w *web) blob(rw http.ResponseWriter, r *http.Request) {
	if !w.afford(rw, r) {
		return
	}
	b := awg.Blob()
	rw.Header().Set("Content-Type", "application/octet-stream")
	rw.Header().Set("Content-Length", strconv.Itoa(len(b)))
	rw.Write(b)
}

func (w *web) sink(rw http.ResponseWriter, r *http.Request) {
	switch {
	case r.ContentLength < 0:
		http.Error(rw, "length required", http.StatusLengthRequired)
		return
	case r.ContentLength > awg.BlobBytes:
		http.Error(rw, "too large", http.StatusRequestEntityTooLarge)
		return
	case !w.afford(rw, r):
		return
	}
	n, err := io.Copy(io.Discard, r.Body)
	if err != nil {
		return
	}
	reply(rw, map[string]int64{"bytes": n})
}

// status repeats only the four known fields of the file, whatever else is in it.
func (w *web) status(rw http.ResponseWriter, _ *http.Request) {
	var p awg.Prod
	if w.prod == "" {
		http.NotFound(rw, nil)
		return
	}
	f, err := os.Open(w.prod)
	if err == nil {
		err = json.NewDecoder(io.LimitReader(f, 4<<10)).Decode(&p)
		f.Close()
	}
	if err != nil {
		http.Error(rw, "no data", http.StatusServiceUnavailable)
		return
	}
	reply(rw, p)
}

func reply(rw http.ResponseWriter, v any) {
	rw.Header().Set("Content-Type", "application/json")
	json.NewEncoder(rw).Encode(v)
}
