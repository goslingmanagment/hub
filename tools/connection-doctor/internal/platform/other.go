//go:build !windows && !darwin

package platform

import (
	"context"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"connection-doctor/internal/dnsq"
)

// New returns a reduced implementation for headless runs on Linux servers.
func New() Platform { return other{} }

type other struct{}

func (other) Info() Info {
	i := Info{Platform: "other", OS: runtime.GOOS}
	if runtime.GOOS == "linux" {
		i.Platform = "linux"
		if b, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
			i.OS = strings.TrimSpace(string(b))
		}
	}
	return i
}

func (other) Adapters() ([]Adapter, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	dns := resolvConf()
	var out []Adapter
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		a := Adapter{Index: i.Index, Driver: i.Name, Type: TypeEthernet, MTU: i.MTU}
		switch {
		case i.Flags&net.FlagPointToPoint != 0:
			a.Type = TypeTunnel
		case strings.HasPrefix(i.Name, "wl"):
			a.Type = TypeWiFi
		case strings.HasPrefix(i.Name, "docker"), strings.HasPrefix(i.Name, "br-"), strings.HasPrefix(i.Name, "veth"):
			a.Type = TypeVirtual
		}
		a.V4, a.V6 = families(i)
		a.VPN = a.V4 && vpnLike(i.Name, a.Type)
		if len(out) == 0 {
			a.DNS = dns
		}
		out = append(out, a)
	}
	return out, nil
}

func (p other) Route(to netip.Addr) (Route, error) {
	list, err := p.Adapters()
	if err != nil {
		return Route{}, err
	}
	return routeByConnect(to, list)
}

func (other) Proxy() (Proxy, error)             { return Proxy{}, ErrUnsupported }
func (other) Services() ([]Service, error)      { return nil, ErrUnsupported }
func (other) TCPInfo(net.Conn) (TCPInfo, error) { return TCPInfo{}, ErrUnsupported }
func (other) Watch(ctx context.Context, _ func()) error {
	<-ctx.Done()
	return nil
}

func (other) PingDF(context.Context, netip.Addr, int) (Ping, error) { return Ping{}, ErrUnsupported }

func (other) Hop(context.Context, netip.Addr, int) (Hop, error) { return Hop{}, ErrUnsupported }
func (other) DiskFree() (int64, error)                          { return homeFree() }
func (other) Firefox() (string, error)                          { return "", ErrUnsupported }
func (other) FirefoxHome() (string, error)                      { return "", ErrUnsupported }
func (other) WebView() (string, error)                          { return "", ErrUnsupported }

func (other) Memory() (Memory, error) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return Memory{}, ErrUnsupported
	}
	var m Memory
	for line := range strings.Lines(string(b)) {
		if w := strings.Fields(line); len(w) >= 2 {
			n, _ := strconv.ParseInt(w[1], 10, 64)
			switch w[0] {
			case "MemTotal:":
				m.Total = n << 10
			case "MemAvailable:":
				m.Free = n << 10
			}
		}
	}
	if m.Total == 0 || m.Free == 0 {
		return Memory{}, ErrUnsupported
	}
	return m, nil
}

func (other) LookupHTTPS(ctx context.Context, host string) ([]netip.Addr, error) {
	return dnsq.LookupHTTPS(ctx, resolvConf(), host)
}

func (other) DataDir() (string, error) {
	base, err := os.UserConfigDir()
	return filepath.Join(base, "chatgoose-doctor"), err
}

func (p other) Lock() (func(), bool) {
	dir, err := p.DataDir()
	if err != nil {
		return func() {}, true
	}
	return lockFile(dir)
}
