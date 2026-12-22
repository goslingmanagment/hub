//go:build isolationtest && !noawg

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"connection-doctor/cmd/vpn-responder/responder"
	"connection-doctor/internal/awg"
	"connection-doctor/internal/testbed"
)

func key(fill byte) []byte {
	b := make([]byte, awg.KeyBytes)
	for i := range b {
		b[i] = fill + byte(i)
	}
	return b
}

func TestIsolationMode(t *testing.T) {
	const node = "vpn-test"
	bind, err := responder.Listen(netip.MustParseAddrPort("127.0.0.1:0"))
	if err != nil {
		t.Fatal(err)
	}
	var srv *responder.Server
	testbed.Narrow(func() {
		srv, err = responder.Start(responder.Config{Node: node, Mode: responder.ModeWG, ListenAddr: "127.0.0.1:0", MTU: 1280}, responder.Secrets{Seed: key(0), ServerKey: key(50)}, bind, nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)

	epoch := awg.EpochAt(time.Now())
	grant := func(index int) string {
		s := awg.Slot{Node: node, Mode: responder.ModeWG, Epoch: epoch, Index: index}
		priv, _ := s.Private(key(0))
		psk, _ := s.Preshared(key(0))
		pub, _ := awg.PublicKey(key(50))
		b64 := base64.StdEncoding.EncodeToString
		b, _ := json.Marshal(map[string]any{
			"node": node, "mode": "wg", "endpoint": "127.0.0.1", "port": bind.LocalAddr().Port(), "serverPublicKey": b64(pub), "clientAddress": s.Address().String(),
			"clientPrivateKey": b64(priv[:]), "presharedKey": b64(psk[:]), "tunnelTarget": awg.Target(epoch).String(), "mtu": 1280, "awgParams": nil, "configVersion": "0a1b2c3d", "expiresAt": time.Now().Add(time.Hour),
		})
		f := filepath.Join(t.TempDir(), "grant.json")
		os.WriteFile(f, b, 0o600)
		return f
	}
	run := func(index int, extra string) (int, string) {
		i := &isolation{on: true, extra: extra, grant: grant(index), open: func(g *awg.Grant, to netip.AddrPort, o awg.Options) (tn *awg.Tunnel, err error) {
			testbed.Narrow(func() { tn, err = awg.Open(g, to, o) })
			return tn, err
		}}
		var out bytes.Buffer
		return i.run(context.Background(), &out), out.String()
	}
	if code, out := run(1, "203.0.113.0/29,198.51.100.7"); code != 0 || strings.Contains(out, "BREACH") || strings.Contains(out, "SILENT") {
		t.Errorf("an isolated responder: %d\n%s", code, out)
	} else {
		t.Log(out)
	}
	// The responder itself stands for a private address that answers.
	if code, out := run(2, awg.Target(epoch).String()); code != 1 || !strings.Contains(out, "BREACH") {
		t.Errorf("a reachable private address: %d\n%s", code, out)
	}
	if code, _ := run(3, ""); code != 2 {
		t.Errorf("without private addresses: %d", code)
	}
	srv.Close()
	if code, _ := run(4, "203.0.113.1"); code != 2 {
		t.Errorf("a dead responder: %d", code)
	}
}
