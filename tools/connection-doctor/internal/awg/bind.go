package awg

import (
	"errors"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"

	"connection-doctor/internal/netx"
)

// pinnedBind talks to one address and hears only it: the socket is connected, so
// it is not a listening one and no firewall question appears.
type pinnedBind struct {
	to   netip.AddrPort
	dial func(netip.AddrPort) (net.Conn, error)

	mu      sync.Mutex
	c       net.Conn
	refused atomic.Int64 // "port unreachable" answers
	heard   atomic.Int64 // packets from the server
}

var errPinned = errors.New("this tunnel has one fixed server")

func dialUDP(to netip.AddrPort) (net.Conn, error) {
	return net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(to))
}

func (b *pinnedBind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.c != nil {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	c, err := b.dial(b.to)
	if err != nil {
		return nil, 0, err
	}
	b.c = c
	return []conn.ReceiveFunc{func(bufs [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		for {
			n, err := c.Read(bufs[0])
			switch {
			case err == nil:
				b.heard.Add(1)
				sizes[0], eps[0] = n, pinned(b.to)
				return 1, nil
			case errors.Is(err, net.ErrClosed):
				return 0, net.ErrClosed
			}
			b.note(err)
			time.Sleep(20 * time.Millisecond) // the socket survives such errors
		}
	}}, 0, nil
}

// note counts the answers "nobody listens on this port". A connected socket gets
// them as an error of the next call.
func (b *pinnedBind) note(err error) {
	if c := netx.Classify(err); c == netx.ClassRefused || c == netx.ClassReset {
		b.refused.Add(1)
	}
}

func (b *pinnedBind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.c == nil {
		return nil
	}
	err := b.c.Close()
	b.c = nil
	return err
}

func (b *pinnedBind) SetMark(uint32) error { return nil }
func (b *pinnedBind) BatchSize() int       { return 1 }

func (b *pinnedBind) Send(bufs [][]byte, ep conn.Endpoint) error {
	if to, ok := ep.(pinned); !ok || netip.AddrPort(to) != b.to {
		return errPinned
	}
	b.mu.Lock()
	c := b.c
	b.mu.Unlock()
	if c == nil {
		return net.ErrClosed
	}
	for _, p := range bufs {
		if _, err := c.Write(p); err != nil {
			b.note(err)
			if _, err = c.Write(p); err != nil { // the first error was about an earlier packet
				b.note(err)
				return err
			}
		}
	}
	return nil
}

func (b *pinnedBind) ParseEndpoint(s string) (conn.Endpoint, error) {
	a, err := netip.ParseAddrPort(s)
	if err != nil || a != b.to {
		return nil, errPinned
	}
	return pinned(a), nil
}

// pinned is the address of the server.
type pinned netip.AddrPort

func (p pinned) ClearSrc()           {}
func (p pinned) SrcToString() string { return "" }
func (p pinned) DstToString() string { return netip.AddrPort(p).String() }
func (p pinned) DstToBytes() []byte  { b, _ := netip.AddrPort(p).MarshalBinary(); return b }
func (p pinned) DstIP() netip.Addr   { return netip.AddrPort(p).Addr() }
func (p pinned) SrcIP() netip.Addr   { return netip.Addr{} }
