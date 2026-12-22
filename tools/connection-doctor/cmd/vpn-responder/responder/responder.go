// Package responder is the far end of the live VPN probe: a WireGuard or
// AmneziaWG server inside one process, without an adapter, routes, forwarding or
// access to anything. Whoever connects can ping it, download 256 KiB, upload
// 256 KiB and ask whether the real VPN next to it is alive.
package responder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/device"
	"github.com/amnezia-vpn/amneziawg-go/v3/tun/netstack"

	"connection-doctor/internal/awg"
)

// Config holds no secrets: the file may be shown to anybody.
type Config struct {
	Node       string `json:"node"`
	Mode       string `json:"mode"` // awg31 or wg
	ListenAddr string `json:"listenAddr"`
	// TunnelAddr documents the range inside the tunnel. Hub and Doctor know only
	// one, so any other value is refused.
	TunnelAddr     string     `json:"tunnelAddr"`
	MTU            int        `json:"mtu"`
	AWGParams      awg.Params `json:"awgParams"`
	ProdStatusPath string     `json:"prodStatusPath"`
}

// Secrets never leave the memory of the process. Header may be empty.
type Secrets struct{ Seed, ServerKey, Header []byte }

func (s *Secrets) Wipe() { clear(s.Seed); clear(s.ServerKey); clear(s.Header) }

const (
	ModeWG = "wg"

	pastOverlap   = 10 * time.Minute // a probe begun at the end of an hour may finish
	futureOverlap = 5 * time.Minute  // the clock of Hub may be ahead
	refreshEvery  = time.Minute
)

var reName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

func ReadConfig(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	c := &Config{}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields() // a misspelt parameter would look like a blocked VPN
	if err := dec.Decode(c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return c, c.Check()
}

func (c *Config) Check() error {
	switch {
	case !reName.MatchString(c.Node), !reName.MatchString(c.Mode):
		return errors.New("node and mode are lower-case letters, digits and dashes")
	case c.TunnelAddr != "" && c.TunnelAddr != awg.Network.String():
		return fmt.Errorf("tunnelAddr can only be %s", awg.Network)
	case c.MTU < 576 || c.MTU > 1500:
		return errors.New("mtu is out of range")
	case c.AWGParams["headerProtectionKey"] != nil:
		return errors.New("the header protection key is a secret: pass it as the credential header.key")
	case c.Mode == ModeWG && len(c.AWGParams) > 0:
		return errors.New("mode wg is plain WireGuard and has no awgParams")
	}
	_, err := netip.ParseAddrPort(c.ListenAddr)
	return err
}

type slotKey struct {
	epoch int64
	index int
}

// Server is a running responder.
type Server struct {
	cfg    Config
	seed   []byte
	dev    *device.Device
	link   *filter
	web    *web
	now    func() time.Time
	mu     sync.Mutex
	peers  map[slotKey][]byte // public keys
	closed bool
}

// Start brings the responder up on the given socket. now is replaced in tests.
func Start(c Config, s Secrets, bind *Bind, now func() time.Time) (*Server, error) {
	if err := c.Check(); err != nil {
		return nil, err
	}
	if len(s.Seed) != awg.KeyBytes || len(s.ServerKey) != awg.KeyBytes || len(s.Header) != 0 && len(s.Header) != awg.KeyBytes {
		return nil, errors.New("every key is 32 bytes")
	}
	if c.Mode == ModeWG && len(s.Header) > 0 {
		return nil, errors.New("mode wg is plain WireGuard and has no header protection key")
	}
	if now == nil {
		now = time.Now
	}
	link, stack, err := netstack.CreateNetTUN([]netip.Addr{awg.Target(0), awg.Target(1)}, nil, c.MTU)
	if err != nil {
		return nil, err
	}
	srv := &Server{cfg: c, seed: bytes.Clone(s.Seed), link: newFilter(link, now), now: now, peers: map[slotKey][]byte{}}
	primed := awg.Prime(srv.link)
	srv.dev = device.NewDevice(primed, bind, awg.Silent)
	fail := func(err error) (*Server, error) {
		srv.Close()
		return nil, err
	}
	if err := awg.ServerSettings(srv.dev, s.ServerKey, s.Header, c.AWGParams); err != nil {
		return fail(err)
	}
	primed.Ready()
	if err := srv.Refresh(); err != nil {
		return fail(err)
	}
	if err := srv.dev.Up(); err != nil {
		return fail(err)
	}
	if srv.web, err = serve(stack, srv.link, c.ProdStatusPath); err != nil {
		return fail(err)
	}
	return srv, nil
}

// Run keeps the hourly keys current until ctx is done.
func (s *Server) Run(ctx context.Context) error {
	t := time.NewTicker(refreshEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			if err := s.Refresh(); err != nil {
				return err
			}
		}
	}
}

// Epochs that are served at the given moment: one or two.
func Epochs(now time.Time) []int64 {
	a, b := awg.EpochAt(now.Add(-pastOverlap)), awg.EpochAt(now.Add(futureOverlap))
	if a == b {
		return []int64{a}
	}
	return []int64{a, b}
}

// Refresh drops the peers of past hours and adds those of the coming one. Peers
// that stay are not touched, so running probes go on.
func (s *Server) Refresh() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	want := Epochs(s.now())
	var (
		gone   []slotKey
		remove [][]byte
		have   = map[int64]bool{}
	)
	for k, public := range s.peers {
		if slices.Contains(want, k.epoch) {
			have[k.epoch] = true // an hour is added whole or not at all
		} else {
			gone, remove = append(gone, k), append(remove, public)
		}
	}
	var (
		add  []awg.Peer
		keys []slotKey
	)
	for _, epoch := range want {
		if have[epoch] {
			continue
		}
		for i := range awg.Slots {
			p, err := s.peer(awg.Slot{Node: s.cfg.Node, Mode: s.cfg.Mode, Epoch: epoch, Index: i})
			if err != nil {
				return err
			}
			add, keys = append(add, p), append(keys, slotKey{epoch, i})
		}
	}
	if len(add) == 0 && len(remove) == 0 {
		return nil
	}
	if err := awg.EditPeers(s.dev, add, remove); err != nil {
		return err
	}
	for _, k := range gone {
		delete(s.peers, k)
	}
	for i, k := range keys {
		s.peers[k] = add[i].Public
		clear(add[i].Preshared)
	}
	return nil
}

func (s *Server) peer(slot awg.Slot) (awg.Peer, error) {
	private, err := slot.Private(s.seed)
	if err != nil {
		return awg.Peer{}, err
	}
	defer clear(private[:])
	psk, err := slot.Preshared(s.seed)
	if err != nil {
		return awg.Peer{}, err
	}
	public, err := awg.PublicKey(private[:])
	return awg.Peer{Public: public, Preshared: bytes.Clone(psk[:]), Address: slot.Address()}, err
}

// Peers is how many keys are accepted right now.
func (s *Server) Peers() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.peers)
}

func (s *Server) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	if s.web != nil {
		s.web.close()
		time.Sleep(100 * time.Millisecond) // the stack must be quiet when it closes
	}
	s.dev.Close()
	clear(s.seed)
}
