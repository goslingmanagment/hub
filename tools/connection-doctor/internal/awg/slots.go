// Package awg holds the live VPN probe: the hourly keys, a WireGuard or
// AmneziaWG client that exists only inside this process, and what is said through
// the tunnel. It creates no adapter, no route and no listening socket.
package awg

import (
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"fmt"
	"net/netip"
	"time"
)

const (
	KeyBytes = 32
	// Slots is how many keys one hour has. Each is given out once.
	Slots = 100

	epochSeconds = 3600
	salt         = "cg-doctor/awg/v1"
	firstHost    = 10
)

// Network is the RFC 2544 test range inside the tunnel. Two halves alternate by
// the hour, so the peers of one hour never meet those of the next.
var Network = netip.MustParsePrefix("198.18.240.0/23")

// Slot is one peer of one hour. Hub derives the very same keys:
// apps/runtime/src/services/connectivity-vpn-probe.ts.
type Slot struct {
	Node, Mode string
	Epoch      int64
	Index      int
}

func EpochAt(t time.Time) int64 { return t.Unix() / epochSeconds }

func (s Slot) derive(seed []byte, what string) ([KeyBytes]byte, error) {
	var out [KeyBytes]byte
	b, err := hkdf.Key(sha256.New, seed, []byte(salt), fmt.Sprintf("%s|%s|%s|%d|%d", what, s.Node, s.Mode, s.Epoch, s.Index), KeyBytes)
	copy(out[:], b)
	clear(b)
	return out, err
}

// Private is the key of the client, clamped for Curve25519.
func (s Slot) Private(seed []byte) ([KeyBytes]byte, error) {
	k, err := s.derive(seed, "priv")
	k[0] &= 248
	k[31] = k[31]&127 | 64
	return k, err
}

func (s Slot) Preshared(seed []byte) ([KeyBytes]byte, error) { return s.derive(seed, "psk") }

// Address is what the client is called inside the tunnel.
func (s Slot) Address() netip.Prefix {
	a := Target(s.Epoch).As4()
	a[3] = byte(firstHost + s.Index)
	return netip.PrefixFrom(netip.AddrFrom4(a), 32)
}

// Target is the only address that answers in the given hour.
func Target(epoch int64) netip.Addr {
	a := Network.Addr().As4()
	a[2] += byte(epoch % 2)
	a[3] = 1
	return netip.AddrFrom4(a)
}

// PublicKey is the counterpart of a private one.
func PublicKey(private []byte) ([]byte, error) {
	k, err := ecdh.X25519().NewPrivateKey(private)
	if err != nil {
		return nil, err
	}
	return k.PublicKey().Bytes(), nil
}
