// Package platform is the only place that asks the operating system anything.
// It never reads MAC addresses, adapter GUIDs, SSIDs, connection names, process
// lists, the hosts file or VPN configuration.
package platform

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	// ErrUnsupported: this system has no such source.
	ErrUnsupported = errors.New("not available on this system")
	// ErrProtected: the system refused access, and Doctor does not ask for more.
	ErrProtected = errors.New("protected by the operating system")
)

type Info struct {
	Platform string // windows | macos | linux | other
	OS       string // version
}

type AdapterType string

const (
	TypeEthernet AdapterType = "ethernet"
	TypeWiFi     AdapterType = "wifi"
	TypeMobile   AdapterType = "mobile"
	TypeTunnel   AdapterType = "tunnel"
	TypeVirtual  AdapterType = "virtual"
	TypeOther    AdapterType = "other"
)

// Title is the word shown to people.
func (t AdapterType) Title() string {
	switch t {
	case TypeEthernet:
		return "Кабель"
	case TypeWiFi:
		return "Wi-Fi"
	case TypeMobile:
		return "Мобильная сеть"
	case TypeTunnel:
		return "Туннель"
	case TypeVirtual:
		return "Виртуальный"
	}
	return "Другой"
}

type Adapter struct {
	Index  int
	Driver string // driver description on Windows, BSD name on macOS
	Type   AdapterType
	MTU    int
	DNS    []netip.Addr
	VPN    bool
	V4, V6 bool
}

// Label names an adapter in the report.
func (a Adapter) Label() string {
	if a.VPN {
		return "VPN: " + a.Driver
	}
	return a.Type.Title() + ": " + a.Driver
}

type Route struct {
	Adapter Adapter
	Gateway bool // through a router rather than directly
}

type Proxy struct {
	Enabled   bool
	Auto      bool // WPAD
	PAC       bool // a script is configured; it is neither read nor reported
	HostClass string
}

type Service struct {
	Name  string
	State string // running | stopped | absent | unknown
}

type TCPInfo struct {
	MSS             int
	RTT             time.Duration
	SynRetrans      int // -1 when the system does not tell
	BytesRetransmit int64
}

type Ping struct {
	Reply  bool
	TooBig bool
	RTT    time.Duration
}

// Hop is one router on the way.
type Hop struct {
	Addr    netip.Addr // invalid when the router kept silent
	RTT     time.Duration
	Arrived bool // it is the target itself
}

type Memory struct{ Free, Total int64 }

// ErrAbsent: the program is not installed, or hides from the usual place.
var ErrAbsent = errors.New("not found")

type Platform interface {
	Info() Info
	Adapters() ([]Adapter, error)
	Route(to netip.Addr) (Route, error)
	Proxy() (Proxy, error)
	Services() ([]Service, error)
	TCPInfo(c net.Conn) (TCPInfo, error)
	// PingDF sends one echo request of payload bytes that must not be fragmented.
	PingDF(ctx context.Context, to netip.Addr, payload int) (Ping, error)
	// Hop sends one echo request that dies after ttl routers.
	Hop(ctx context.Context, to netip.Addr, ttl int) (Hop, error)
	// DiskFree is the space left for this user where the user profile lives.
	DiskFree() (int64, error)
	Memory() (Memory, error)
	// Firefox is the installed version. The profile is never touched for it.
	Firefox() (string, error)
	// FirefoxHome is where Firefox keeps its profiles. Asking for it touches nothing;
	// macOS answers ErrProtected, because its files need a permission Doctor never asks for.
	FirefoxHome() (string, error)
	// WebView is the version of the Edge component that draws windows.
	WebView() (string, error)
	// LookupHTTPS returns address hints of the HTTPS (type 65) DNS record.
	LookupHTTPS(ctx context.Context, host string) ([]netip.Addr, error)
	// Watch calls changed after every network change until ctx is done.
	Watch(ctx context.Context, changed func()) error
	// DataDir is the per-user folder of Doctor.
	DataDir() (string, error)
	// Lock makes this the only running copy; ok is false when another one exists.
	Lock() (release func(), ok bool)
}

// DPIServices are the only five service names Doctor asks about.
var DPIServices = []string{"WinDivert", "WinDivert14", "WinDivert1.4", "zapret", "GoodbyeDPI"}

var (
	reVPN     = regexp.MustCompile(`(?i)wintun|wireguard|amnezia|openvpn|tap-windows|\btap\b|\bvpn\b|vpn\b|zerotier|tailscale|outline|v2ray|xray|sing-?box|singtun|happ|hiddify|nekoray|clash|mihomo|warp|softether|fortinet|anyconnect|pangp|tun2socks|\btun\b`)
	reVirtual = regexp.MustCompile(`(?i)hyper-v|vmware|virtualbox|vethernet|docker|loopback|wsl|npcap|bluetooth`)
)

// vpnLike recognises a VPN by the driver description.
func vpnLike(driver string, t AdapterType) bool {
	if reVPN.MatchString(driver) {
		return true
	}
	return t == TypeTunnel && !reVirtual.MatchString(driver)
}

// PathClass says whose equipment a router on the way is.
func PathClass(a netip.Addr) string {
	switch a = a.Unmap(); {
	case a.IsPrivate(), a.IsLinkLocalUnicast(), a.IsLoopback():
		return "домашняя сеть"
	case a.Is4() && a.As4()[0] == 100 && a.As4()[1]&0xc0 == 64: // RFC 6598, shared by the subscribers
		return "сеть провайдера"
	}
	return ""
}

func hostClass(host string) string {
	host = strings.TrimSpace(host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if host == "" {
		return ""
	}
	if a, err := netip.ParseAddr(host); err == nil {
		switch {
		case a.IsLoopback():
			return "этот компьютер"
		case a.IsPrivate() || a.IsLinkLocalUnicast():
			return "локальная сеть"
		}
		return "внешний"
	}
	if strings.EqualFold(host, "localhost") {
		return "этот компьютер"
	}
	return "внешний"
}

// systemDNS lists the resolvers of the connected adapters without repeats.
func systemDNS(adapters []Adapter) []netip.Addr {
	var out []netip.Addr
	for _, a := range adapters {
		for _, d := range a.DNS {
			if !slices.Contains(out, d) {
				out = append(out, d)
			}
		}
	}
	return out
}

func findAdapter(list []Adapter, index int) (Adapter, bool) {
	i := slices.IndexFunc(list, func(a Adapter) bool { return a.Index == index })
	if i < 0 {
		return Adapter{}, false
	}
	return list[i], true
}

// unwrapper is a counted or TLS connection around a TCP socket.
type unwrapper interface{ NetConn() net.Conn }

func rawTCP(c net.Conn) (*net.TCPConn, bool) {
	for {
		if t, ok := c.(*net.TCPConn); ok {
			return t, true
		}
		u, ok := c.(unwrapper)
		if !ok {
			return nil, false
		}
		c = u.NetConn()
	}
}

// firstProxy takes the host out of the Windows notation: "host:port" or
// "http=host:port;https=host:port".
func firstProxy(s string) string {
	pick := ""
	for _, part := range strings.FieldsFunc(s, func(r rune) bool { return r == ';' || r == ' ' }) {
		scheme, host, ok := strings.Cut(part, "=")
		if !ok {
			host = scheme
		}
		if pick == "" || scheme == "https" {
			pick = host
		}
	}
	if _, rest, ok := strings.Cut(pick, "://"); ok {
		pick = rest
	}
	return pick
}
