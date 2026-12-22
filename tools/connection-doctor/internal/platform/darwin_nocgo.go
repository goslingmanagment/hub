//go:build darwin && !cgo

package platform

import (
	"context"
	"net/netip"
)

// The release for macOS is built with cgo. This file only keeps cross-builds
// working; what needs a system framework reports itself as unavailable.

func scDNS() []netip.Addr                { return nil }
func scInterfaceType(string) AdapterType { return TypeEthernet }
func scProxy() (Proxy, error)            { return Proxy{}, ErrUnsupported }

func scWatch(ctx context.Context, _ func()) error {
	<-ctx.Done()
	return nil
}

func dnssdHTTPS(context.Context, string) ([]netip.Addr, error) { return nil, ErrProtected }
