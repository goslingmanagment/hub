package platform

import (
	"context"
	"net"
	"net/netip"
	"sync"
)

// Fake is a scripted system for tests and for the demo of the window.
type Fake struct {
	Mu           sync.Mutex
	Sys          Info
	AdapterList  []Adapter
	RouteIndex   func(to netip.Addr) int
	ProxyState   Proxy
	ServiceList  []Service
	Hints        []netip.Addr
	HintsErr     error
	Dir          string
	watchers     []func()
	PingFn       func(payload int) (Ping, error)
	TCPInfoValue TCPInfo
	HopFn        func(ttl int) (Hop, error)
	Disk         int64
	RAM          Memory
	FirefoxVer   string // empty means not installed
	WebViewVer   string
	FirefoxDir   string
	FirefoxErr   error
}

func (f *Fake) Info() Info { return f.Sys }

func (f *Fake) Adapters() ([]Adapter, error) {
	f.Mu.Lock()
	defer f.Mu.Unlock()
	return append([]Adapter(nil), f.AdapterList...), nil
}

func (f *Fake) Route(to netip.Addr) (Route, error) {
	f.Mu.Lock()
	defer f.Mu.Unlock()
	i := 0
	if f.RouteIndex != nil {
		i = f.RouteIndex(to)
	} else if len(f.AdapterList) > 0 {
		i = f.AdapterList[0].Index
	}
	a, ok := findAdapter(f.AdapterList, i)
	if !ok {
		return Route{}, ErrUnsupported
	}
	return Route{Adapter: a, Gateway: true}, nil
}

func (f *Fake) Proxy() (Proxy, error) { return f.ProxyState, nil }

func (f *Fake) Services() ([]Service, error) {
	if f.ServiceList == nil {
		return nil, ErrUnsupported
	}
	return f.ServiceList, nil
}

func (f *Fake) TCPInfo(net.Conn) (TCPInfo, error) { return f.TCPInfoValue, nil }

func (f *Fake) PingDF(_ context.Context, _ netip.Addr, payload int) (Ping, error) {
	if f.PingFn == nil {
		return Ping{}, ErrUnsupported
	}
	return f.PingFn(payload)
}

func (f *Fake) LookupHTTPS(context.Context, string) ([]netip.Addr, error) {
	return f.Hints, f.HintsErr
}

func (f *Fake) Watch(ctx context.Context, changed func()) error {
	f.Mu.Lock()
	f.watchers = append(f.watchers, changed)
	f.Mu.Unlock()
	<-ctx.Done()
	return nil
}

// Change edits the system and notifies the watchers.
func (f *Fake) Change(edit func(*Fake)) {
	f.Mu.Lock()
	edit(f)
	ws := append([]func(){}, f.watchers...)
	f.Mu.Unlock()
	for _, w := range ws {
		w()
	}
}

func (f *Fake) DataDir() (string, error) { return f.Dir, nil }
func (f *Fake) Lock() (func(), bool)     { return func() {}, true }

func (f *Fake) Hop(_ context.Context, _ netip.Addr, ttl int) (Hop, error) {
	if f.HopFn == nil {
		return Hop{}, ErrUnsupported
	}
	return f.HopFn(ttl)
}

func (f *Fake) DiskFree() (int64, error) { return f.Disk, nil }
func (f *Fake) Memory() (Memory, error)  { return f.RAM, nil }

func (f *Fake) Firefox() (string, error) {
	if f.FirefoxVer == "" {
		return "", ErrAbsent
	}
	return f.FirefoxVer, nil
}

func (f *Fake) FirefoxHome() (string, error) { return f.FirefoxDir, f.FirefoxErr }

func (f *Fake) WebView() (string, error) {
	if f.WebViewVer == "" {
		return "", ErrAbsent
	}
	return f.WebViewVer, nil
}
