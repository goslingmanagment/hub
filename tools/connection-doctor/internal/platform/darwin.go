//go:build darwin

package platform

import (
	"context"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

func New() Platform { return darwin{} }

type darwin struct{}

func (darwin) Info() Info {
	v, _ := syscall.Sysctl("kern.osproductversion")
	return Info{Platform: "macos", OS: v}
}

func (darwin) Adapters() ([]Adapter, error) {
	ifs, err := net.Interfaces() // getifaddrs data through the routing sysctl
	if err != nil {
		return nil, err
	}
	dns := scDNS()
	if dns == nil {
		dns = resolvConf()
	}
	var out []Adapter
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagRunning == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		a := Adapter{Index: i.Index, Driver: i.Name, MTU: i.MTU, Type: darwinType(i.Name)}
		// Idle utunN and awdl0 interfaces of the system carry only link-local addresses.
		if a.V4, a.V6 = families(i); !a.V4 && !a.V6 {
			continue
		}
		a.VPN = a.Type == TypeTunnel
		out = append(out, a)
	}
	if len(out) > 0 {
		out[0].DNS = dns // macOS keeps one resolver list for the whole system
	}
	return out, nil
}

func darwinType(name string) AdapterType {
	switch base := strings.TrimRight(name, "0123456789"); base {
	case "utun", "ipsec", "ppp", "tun", "tap", "wg":
		return TypeTunnel
	case "bridge", "vmenet", "feth":
		return TypeVirtual
	case "pdp_ip":
		return TypeMobile
	case "en":
		return scInterfaceType(name)
	}
	return TypeOther
}

// Route asks the BSD routing table (RTM_GET), the same source as `route get`.
func (p darwin) Route(to netip.Addr) (Route, error) {
	list, err := p.Adapters()
	if err != nil {
		return Route{}, err
	}
	if r, err := routeByRTM(to, list); err == nil {
		return r, nil
	}
	return routeByConnect(to, list)
}

func routeByRTM(to netip.Addr, list []Adapter) (Route, error) {
	fd, err := unix.Socket(unix.AF_ROUTE, unix.SOCK_RAW, unix.AF_UNSPEC)
	if err != nil {
		return Route{}, err
	}
	defer unix.Close(fd)
	var dst route.Addr
	if to = to.Unmap(); to.Is4() {
		dst = &route.Inet4Addr{IP: to.As4()}
	} else {
		dst = &route.Inet6Addr{IP: to.As16()}
	}
	id, seq := uintptr(os.Getpid()), int(rand.Int32())
	m := route.RouteMessage{Version: unix.RTM_VERSION, Type: unix.RTM_GET, Flags: unix.RTF_UP | unix.RTF_HOST, ID: id, Seq: seq, Addrs: []route.Addr{dst, nil, nil, nil, &route.LinkAddr{}}}
	b, err := m.Marshal()
	if err != nil {
		return Route{}, err
	}
	tv := unix.NsecToTimeval(int64(time.Second))
	unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv)
	if _, err := unix.Write(fd, b); err != nil {
		return Route{}, err
	}
	buf := make([]byte, 4096)
	for range 50 { // other processes' answers arrive here too
		n, err := unix.Read(fd, buf)
		if err != nil {
			return Route{}, err
		}
		msgs, err := route.ParseRIB(route.RIBTypeRoute, buf[:n])
		if err != nil {
			continue
		}
		for _, raw := range msgs {
			r, ok := raw.(*route.RouteMessage)
			if !ok || r.Seq != seq || r.ID != id {
				continue
			}
			if r.Err != nil {
				return Route{}, r.Err
			}
			a, ok := findAdapter(list, r.Index)
			if !ok {
				return Route{}, ErrUnsupported
			}
			return Route{Adapter: a, Gateway: r.Flags&unix.RTF_GATEWAY != 0}, nil
		}
	}
	return Route{}, ErrUnsupported
}

func (darwin) Proxy() (Proxy, error)        { return scProxy() }
func (darwin) Services() ([]Service, error) { return nil, ErrUnsupported }

func (darwin) TCPInfo(c net.Conn) (TCPInfo, error) {
	t, ok := rawTCP(c)
	if !ok {
		return TCPInfo{}, ErrUnsupported
	}
	raw, err := t.SyscallConn()
	if err != nil {
		return TCPInfo{}, err
	}
	var info *unix.TCPConnectionInfo
	cerr := raw.Control(func(fd uintptr) {
		info, err = unix.GetsockoptTCPConnectionInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_CONNECTION_INFO)
	})
	if err = errors.Join(cerr, err); err != nil {
		return TCPInfo{}, err
	}
	return TCPInfo{
		MSS: int(info.Maxseg), RTT: time.Duration(info.Srtt) * time.Millisecond,
		SynRetrans: -1, BytesRetransmit: int64(info.Txretransmitbytes),
	}, nil
}

// PingDF uses an unprivileged ICMP datagram socket with the "don't fragment" bit.
func (darwin) PingDF(ctx context.Context, to netip.Addr, payload int) (Ping, error) {
	if !to.Is4() {
		return Ping{}, ErrUnsupported
	}
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, unix.IPPROTO_ICMP)
	if err != nil {
		return Ping{}, err
	}
	defer unix.Close(fd)
	if err := unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_DONTFRAG, 1); err != nil {
		return Ping{}, err
	}
	pkt := make([]byte, 8+payload)
	pkt[0] = 8 // echo request
	binary.BigEndian.PutUint16(pkt[4:], uint16(rand.Uint32()))
	binary.BigEndian.PutUint16(pkt[6:], uint16(payload))
	nonce := rand.Uint64()
	binary.BigEndian.PutUint64(pkt[8:], nonce)
	binary.BigEndian.PutUint16(pkt[2:], icmpChecksum(pkt))
	start := time.Now()
	if err := unix.Sendto(fd, pkt, 0, &unix.SockaddrInet4{Addr: to.As4()}); err != nil {
		if errors.Is(err, unix.EMSGSIZE) {
			return Ping{TooBig: true}, nil
		}
		return Ping{}, err
	}
	deadline := start.Add(2 * time.Second)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	buf := make([]byte, 4096)
	for {
		left := time.Until(deadline)
		if left <= 0 || ctx.Err() != nil {
			return Ping{}, nil // silence proves nothing: many routers drop echo
		}
		tv := unix.NsecToTimeval(int64(min(left, 200*time.Millisecond)))
		unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv)
		n, _, err := unix.Recvfrom(fd, buf, 0)
		if err != nil {
			continue
		}
		b := buf[:n]
		if len(b) > 20 && b[0]>>4 == 4 { // macOS returns the IP header as well
			b = b[int(b[0]&0x0f)*4:]
		}
		if len(b) >= 16 && b[0] == 0 && binary.BigEndian.Uint64(b[8:]) == nonce {
			return Ping{Reply: true, RTT: time.Since(start)}, nil
		}
	}
}

// Hop would need the answers of strangers, and macOS gives those only to root.
func (darwin) Hop(context.Context, netip.Addr, int) (Hop, error) { return Hop{}, ErrUnsupported }

func (darwin) DiskFree() (int64, error) { return homeFree() }

// Memory uses the share of memory the kernel itself considers available: it is
// what drives "memory pressure" and counts the caches that can be dropped.
func (darwin) Memory() (Memory, error) {
	total, err := unix.SysctlUint64("hw.memsize")
	if err != nil {
		return Memory{}, err
	}
	level, err := unix.SysctlUint32("kern.memorystatus_level")
	if err != nil || level > 100 {
		return Memory{}, ErrUnsupported
	}
	return Memory{Free: int64(total / 100 * uint64(level)), Total: int64(total)}, nil
}

func (darwin) FirefoxHome() (string, error) { return "", ErrProtected }

// Firefox reads the version out of the application bundle.
func (darwin) Firefox() (string, error) {
	const plist = "Applications/Firefox.app/Contents/Info.plist"
	home, _ := os.UserHomeDir()
	for _, root := range []string{"/", home} {
		if root == "" {
			continue
		}
		b, err := os.ReadFile(filepath.Join(root, plist))
		if err != nil {
			continue
		}
		if v := plistVersion(b); v != "" {
			return v, nil
		}
	}
	return "", ErrAbsent
}

func plistVersion(b []byte) string {
	_, rest, ok := strings.Cut(string(b), "<key>CFBundleShortVersionString</key>")
	if !ok {
		return ""
	}
	rest, ok = strings.CutPrefix(strings.TrimSpace(rest), "<string>")
	v, _, end := strings.Cut(rest, "</string>")
	if !ok || !end {
		return ""
	}
	return strings.TrimSpace(v)
}

func (darwin) WebView() (string, error) { return "", ErrUnsupported }

func icmpChecksum(b []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = sum&0xffff + sum>>16
	}
	return ^uint16(sum)
}

// LookupHTTPS goes through mDNSResponder: a direct packet to the router's DNS
// would raise the "Local Network" prompt of macOS (Apple TN3179).
func (darwin) LookupHTTPS(ctx context.Context, host string) ([]netip.Addr, error) {
	return dnssdHTTPS(ctx, host)
}

func (darwin) Watch(ctx context.Context, changed func()) error { return scWatch(ctx, changed) }

func (darwin) DataDir() (string, error) {
	base, err := os.UserConfigDir() // ~/Library/Application Support
	return filepath.Join(base, "ChatGoose Doctor"), err
}

func (p darwin) Lock() (func(), bool) {
	dir, err := p.DataDir()
	if err != nil {
		return func() {}, true
	}
	return lockFile(dir)
}
