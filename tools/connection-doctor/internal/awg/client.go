package awg

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/device"
	"github.com/amnezia-vpn/amneziawg-go/v3/tun/netstack"
)

// Tunnel is a VPN client that no other program can see or use.
type Tunnel struct {
	dev    *device.Device
	net    *netstack.Net
	bind   *pinnedBind
	self   netip.Addr
	target netip.Addr
	mtu    int
}

// Options of Open.
type Options struct {
	// Allowed is what may be sent into the tunnel; the default is the responder alone.
	Allowed []netip.Prefix
	// Dial opens the UDP socket. Tests replace it.
	Dial func(netip.AddrPort) (net.Conn, error)
}

// Open builds the tunnel over one UDP socket to the given address.
func Open(g *Grant, to netip.AddrPort, o Options) (*Tunnel, error) {
	if o.Dial == nil {
		o.Dial = dialUDP
	}
	if len(o.Allowed) == 0 {
		o.Allowed = []netip.Prefix{netip.PrefixFrom(g.target, 32)}
	}
	link, stack, err := netstack.CreateNetTUN([]netip.Addr{g.self}, nil, g.MTU)
	if err != nil {
		return nil, err
	}
	t := &Tunnel{net: stack, bind: &pinnedBind{to: to, dial: o.Dial}, self: g.self, target: g.target, mtu: g.MTU}
	primed := Prime(link)
	t.dev = device.NewDevice(primed, t.bind, Silent)
	text := newSecretText()
	defer text.wipe()
	text.key("private_key", g.ClientPrivateKey)
	if err := g.AWGParams.settings(text); err != nil {
		t.dev.Close()
		return nil, err
	}
	text.key("public_key", g.ServerPublicKey)
	text.key("preshared_key", g.PresharedKey)
	text.line("endpoint", to.String())
	for _, p := range o.Allowed {
		text.line("allowed_ip", p.String())
	}
	if err := t.dev.IpcSetOperation(bytes.NewReader(text.b)); err != nil {
		t.dev.Close()
		return nil, err
	}
	primed.Ready()
	if err := t.dev.Up(); err != nil {
		t.dev.Close()
		return nil, err
	}
	return t, nil
}

// Close stops everything. The pause lets the last packets of the closed
// connections leave: the network stack must not be written to while it closes.
func (t *Tunnel) Close() {
	time.Sleep(100 * time.Millisecond)
	t.dev.Close()
}

func (t *Tunnel) Target() netip.Addr { return t.target }
func (t *Tunnel) Self() netip.Addr   { return t.self }

// BigPing is the largest echo that fits into one packet of the tunnel.
func (t *Tunnel) BigPing() int { return t.mtu - icmpHeader }

// Refused counts answers "nobody listens on this port".
func (t *Tunnel) Refused() int { return int(t.bind.refused.Load()) }

// Heard counts the packets that came from the server, understood or not.
func (t *Tunnel) Heard() int { return int(t.bind.heard.Load()) }

// Ping sends one echo request into the tunnel and waits for its answer.
func (t *Tunnel) Ping(ctx context.Context, to netip.Addr, payload int, patience time.Duration) (time.Duration, bool) {
	c, err := t.net.DialPingAddr(t.self, to)
	if err != nil {
		return 0, false
	}
	defer c.Close()
	payload = max(payload, 8)
	pkt := make([]byte, 8+payload)
	pkt[0] = 8 // echo request; the stack fills in the identifier and the checksum
	nonce := rand.Uint64()
	binary.BigEndian.PutUint64(pkt[8:], nonce)
	type reply struct {
		at time.Time
		ok bool
	}
	got := make(chan reply, 1)
	c.SetReadDeadline(time.Now().Add(patience))
	stop := context.AfterFunc(ctx, func() { c.SetReadDeadline(time.Now()) })
	defer stop()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, _, err := c.ReadFrom(buf)
			if err != nil {
				got <- reply{}
				return
			}
			if n == len(pkt) && binary.BigEndian.Uint64(buf[8:]) == nonce {
				got <- reply{time.Now(), true}
				return
			}
		}
	}()
	// The reader notices only what comes after it started waiting.
	time.Sleep(2 * time.Millisecond)
	start := time.Now()
	if _, err := c.Write(pkt); err != nil {
		c.SetReadDeadline(time.Now())
		<-got
		return 0, false
	}
	r := <-got
	return r.at.Sub(start), r.ok
}

// Dial opens a TCP connection inside the tunnel.
func (t *Tunnel) Dial(ctx context.Context, to netip.AddrPort) (net.Conn, error) {
	return t.net.DialContextTCPAddrPort(ctx, to)
}

// HTTP talks to the responder and to nobody else.
func (t *Tunnel) HTTP() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives: true, DisableCompression: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return t.Dial(ctx, netip.AddrPortFrom(t.target, Port))
			},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// URL of a path of the responder.
func (t *Tunnel) URL(path string) string { return "http://" + t.target.String() + path }

// Handshake is when the last handshake succeeded; zero means never.
func (t *Tunnel) Handshake() time.Time {
	// The answer holds the keys as well, so it goes into a buffer that is wiped.
	buf := bytes.NewBuffer(make([]byte, 0, 32<<10))
	defer func() { clear(buf.Bytes()[:buf.Cap()]) }()
	if t.dev.IpcGetOperation(buf) != nil {
		return time.Time{}
	}
	var sec, nsec int64
	for sc := bufio.NewScanner(bytes.NewReader(buf.Bytes())); sc.Scan(); {
		if v, ok := bytes.CutPrefix(sc.Bytes(), []byte("last_handshake_time_sec=")); ok {
			sec, _ = strconv.ParseInt(string(v), 10, 64)
		} else if v, ok := bytes.CutPrefix(sc.Bytes(), []byte("last_handshake_time_nsec=")); ok {
			nsec, _ = strconv.ParseInt(string(v), 10, 64)
		}
	}
	if sec == 0 {
		return time.Time{}
	}
	return time.Unix(sec, nsec)
}
