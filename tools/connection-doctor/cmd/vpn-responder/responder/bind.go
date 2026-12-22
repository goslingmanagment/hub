package responder

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"
)

// Bind is one IPv4 UDP socket. The stock one opens AF_NETLINK on Linux to follow
// routes (device/sticky_linux.go); this one does not, so systemd can forbid every
// address family except AF_INET.
type Bind struct {
	open func() (*net.UDPConn, error)

	mu sync.Mutex
	c  *net.UDPConn
}

// Listen binds the socket itself.
func Listen(addr netip.AddrPort) (*Bind, error) {
	if !addr.Addr().Is4() {
		return nil, fmt.Errorf("listenAddr %s is not IPv4", addr)
	}
	return &Bind{open: func() (*net.UDPConn, error) {
		return net.ListenUDP("udp4", net.UDPAddrFromAddrPort(addr))
	}}, nil
}

// Inherited takes the socket systemd has opened (cg-vpn-probe.socket): then the
// service needs no right to bind a port below 1024. ok is false without one.
func Inherited() (b *Bind, ok bool, err error) {
	if pid, _ := strconv.Atoi(os.Getenv("LISTEN_PID")); pid != os.Getpid() {
		return nil, false, nil
	}
	if n := os.Getenv("LISTEN_FDS"); n != "1" {
		return nil, true, fmt.Errorf("systemd passed %q sockets, one was expected", n)
	}
	f := os.NewFile(3, "udp")
	defer f.Close()
	pc, err := net.FilePacketConn(f) // makes a copy of the descriptor
	if err != nil {
		return nil, true, err
	}
	u, isUDP := pc.(*net.UDPConn)
	if !isUDP {
		pc.Close()
		return nil, true, errors.New("the inherited socket is not UDP")
	}
	used := false
	return &Bind{open: func() (*net.UDPConn, error) {
		if used {
			return nil, errors.New("the inherited socket is closed")
		}
		used = true
		return u, nil
	}}, true, nil
}

func (b *Bind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.c != nil {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	c, err := b.open()
	if err != nil {
		return nil, 0, err
	}
	b.c = c
	gate := newGate(floodRate, floodBurst)
	port := uint16(c.LocalAddr().(*net.UDPAddr).Port)
	return []conn.ReceiveFunc{func(bufs [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		for {
			n, from, err := c.ReadFromUDPAddrPort(bufs[0])
			if err != nil {
				if errors.Is(err, net.ErrClosed) {
					return 0, net.ErrClosed
				}
				time.Sleep(10 * time.Millisecond)
				continue
			}
			if !gate.pass(time.Now()) {
				continue // a flood must not eat the memory of the queues
			}
			sizes[0], eps[0] = n, endpoint(netip.AddrPortFrom(from.Addr().Unmap(), from.Port()))
			return 1, nil
		}
	}}, port, nil
}

func (b *Bind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.c == nil {
		return nil
	}
	err := b.c.Close()
	b.c = nil
	return err
}

// LocalAddr is where the socket really listens; tests ask for port 0.
func (b *Bind) LocalAddr() netip.AddrPort {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.c == nil {
		return netip.AddrPort{}
	}
	return b.c.LocalAddr().(*net.UDPAddr).AddrPort()
}

func (b *Bind) SetMark(uint32) error { return nil }
func (b *Bind) BatchSize() int       { return 1 }

func (b *Bind) Send(bufs [][]byte, ep conn.Endpoint) error {
	to, ok := ep.(endpoint)
	if !ok {
		return conn.ErrWrongEndpointType
	}
	b.mu.Lock()
	c := b.c
	b.mu.Unlock()
	if c == nil {
		return net.ErrClosed
	}
	for _, p := range bufs {
		if _, err := c.WriteToUDPAddrPort(p, netip.AddrPort(to)); err != nil {
			return err
		}
	}
	return nil
}

func (b *Bind) ParseEndpoint(s string) (conn.Endpoint, error) {
	a, err := netip.ParseAddrPort(s)
	if err != nil || !a.Addr().Is4() {
		return nil, errors.New("not an IPv4 endpoint")
	}
	return endpoint(a), nil
}

type endpoint netip.AddrPort

func (e endpoint) ClearSrc()           {}
func (e endpoint) SrcToString() string { return "" }
func (e endpoint) DstToString() string { return netip.AddrPort(e).String() }
func (e endpoint) DstToBytes() []byte  { b, _ := netip.AddrPort(e).MarshalBinary(); return b }
func (e endpoint) DstIP() netip.Addr   { return netip.AddrPort(e).Addr() }
func (e endpoint) SrcIP() netip.Addr   { return netip.Addr{} }
