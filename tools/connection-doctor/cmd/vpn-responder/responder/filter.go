package responder

import (
	"encoding/binary"
	"net/netip"
	"sync"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/tun"

	"connection-doctor/internal/awg"
)

const (
	slotBudget = 4 << 20 // bytes a slot may move in a minute, both ways together
	window     = time.Minute

	floodRate  = 3000 // packets per second from the whole internet
	floodBurst = 1500

	protoICMP = 1
	protoTCP  = 6
	echoAsk   = 8
)

// filter stands between the peers and the network stack. It lets through only
// echo requests and TCP to port 80 of the responder's own address of the same
// hour, and counts every byte of every slot. The stack behind it has no route to
// anywhere, so this is the second lock on the same door.
type filter struct {
	tun.Device
	now func() time.Time

	mu    sync.Mutex
	start time.Time
	used  map[netip.Addr]int
}

func newFilter(d tun.Device, now func() time.Time) *filter {
	return &filter{Device: d, now: now, used: map[netip.Addr]int{}}
}

type packet struct {
	src, dst netip.Addr
	proto    byte
	body     []byte // after the IP header
	size     int
}

// parse accepts whole IPv4 packets only: a fragment could hide its ports.
func parse(b []byte) (packet, bool) {
	if len(b) < 20 || b[0]>>4 != 4 {
		return packet{}, false
	}
	head := int(b[0]&0x0f) * 4
	if head < 20 || len(b) < head || binary.BigEndian.Uint16(b[6:])&0x3fff != 0 {
		return packet{}, false
	}
	return packet{
		src: netip.AddrFrom4([4]byte(b[12:16])), dst: netip.AddrFrom4([4]byte(b[16:20])),
		proto: b[9], body: b[head:], size: len(b),
	}, true
}

func sameHour(a, b netip.Addr) bool { return a.As4()[2] == b.As4()[2] }

func isTarget(a netip.Addr) bool { return a == awg.Target(0) || a == awg.Target(1) }

func (p packet) welcome() bool {
	if !isTarget(p.dst) || !awg.Network.Contains(p.src) || !sameHour(p.src, p.dst) {
		return false
	}
	switch p.proto {
	case protoICMP:
		return len(p.body) >= 8 && p.body[0] == echoAsk
	case protoTCP:
		return len(p.body) >= 20 && binary.BigEndian.Uint16(p.body[2:]) == awg.Port
	}
	return false
}

// Write is called with packets that came out of the tunnel.
func (f *filter) Write(bufs [][]byte, offset int) (int, error) {
	keep := make([][]byte, 0, len(bufs))
	for _, b := range bufs {
		if p, ok := parse(b[offset:]); ok && p.welcome() && f.spend(p.src, p.size) {
			keep = append(keep, b)
		}
	}
	if len(keep) > 0 {
		if _, err := f.Device.Write(keep, offset); err != nil {
			return 0, err
		}
	}
	return len(bufs), nil
}

// Read hands the answers of the stack to the tunnel. An empty packet is skipped
// by the device.
func (f *filter) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	n, err := f.Device.Read(bufs, sizes, offset)
	for i := range n {
		p, ok := parse(bufs[i][offset : offset+sizes[i]])
		if !ok || !isTarget(p.src) || !f.spend(p.dst, p.size) {
			sizes[i] = 0
		}
	}
	return n, err
}

func (f *filter) spend(slot netip.Addr, n int) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.roll()
	if f.used[slot]+n > slotBudget {
		return false
	}
	f.used[slot] += n
	return true
}

// left is the rest of this minute's budget.
func (f *filter) left(slot netip.Addr) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.roll()
	return slotBudget - f.used[slot]
}

func (f *filter) roll() {
	if now := f.now(); now.Sub(f.start) >= window {
		f.start = now
		clear(f.used)
	}
}

// gate is a token bucket.
type gate struct {
	rate, burst float64
	tokens      float64
	last        time.Time
}

func newGate(rate, burst float64) *gate { return &gate{rate: rate, burst: burst, tokens: burst} }

func (g *gate) pass(now time.Time) bool {
	if !g.last.IsZero() {
		g.tokens = min(g.burst, g.tokens+now.Sub(g.last).Seconds()*g.rate)
	}
	g.last = now
	if g.tokens < 1 {
		return false
	}
	g.tokens--
	return true
}
