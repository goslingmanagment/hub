package awg

import (
	"bytes"
	"math/rand/v2"
	"net/netip"
	"sync"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/device"
)

// What the responder serves inside the tunnel, and nothing else.
const (
	Port       = 80
	PathBlob   = "/256k"
	PathSink   = "/sink"
	PathProd   = "/prod"
	BlobBytes  = 256 << 10
	icmpHeader = 28
)

// Blob is the test file: noise under a public seed, the same on both sides.
var Blob = sync.OnceValue(func() []byte {
	b := make([]byte, BlobBytes)
	rand.NewChaCha8([32]byte([]byte("cg-doctor/vpn-probe/blob-256k/v1"))).Read(b)
	return b
})

// Prod is the health of the real VPN on the same server, without keys, addresses
// or names.
type Prod struct {
	Listening   bool      `json:"listening"`
	Fresh       bool      `json:"fresh"`       // somebody shook hands recently
	RecentCount int       `json:"recentCount"` // how many did
	At          time.Time `json:"at"`
}

// ServerSettings starts the configuration of the responder.
func ServerSettings(dev *device.Device, private, header []byte, p Params) error {
	t := newSecretText()
	defer t.wipe()
	t.key("private_key", private)
	if err := p.settings(t); err != nil {
		return err
	}
	if len(header) > 0 {
		t.key("header_protection_key", header)
	}
	return dev.IpcSetOperation(bytes.NewReader(t.b))
}

// Peer is one slot as the responder knows it.
type Peer struct {
	Public, Preshared []byte
	Address           netip.Prefix
}

// EditPeers adds and removes peers without touching the others.
func EditPeers(dev *device.Device, add []Peer, remove [][]byte) error {
	t := newSecretText()
	defer t.wipe()
	for _, k := range remove {
		t.key("public_key", k)
		t.line("remove", "true")
	}
	for _, p := range add {
		t.key("public_key", p.Public)
		t.key("preshared_key", p.Preshared)
		t.line("replace_allowed_ips", "true")
		t.line("allowed_ip", p.Address.String())
	}
	return dev.IpcSetOperation(bytes.NewReader(t.b))
}

// Silent is a logger that keeps nothing.
var Silent = &device.Logger{Verbosef: device.DiscardLogf, Errorf: device.DiscardLogf}
