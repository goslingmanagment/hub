//go:build !noawg

package vpnprobe

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/cmd/vpn-responder/responder"
	"connection-doctor/internal/awg"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

const wg = responder.ModeWG

var b64 = base64.StdEncoding.EncodeToString

func key(fill byte) []byte {
	b := make([]byte, awg.KeyBytes)
	for i := range b {
		b[i] = fill + byte(i)
	}
	return b
}

// relay is the provider between the computer and the server. pass decides about
// every datagram.
func relay(t *testing.T, server netip.AddrPort, pass func(up bool, b []byte) bool) netip.AddrPort {
	t.Helper()
	front, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.1:0")))
	if err != nil {
		t.Fatal(err)
	}
	back, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(server))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { front.Close(); back.Close() })
	var client atomic.Pointer[netip.AddrPort]
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := front.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			client.Store(&from)
			if pass(true, buf[:n]) {
				back.Write(buf[:n])
			}
		}
	}()
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := back.Read(buf)
			if err != nil {
				return
			}
			if to := client.Load(); to != nil && pass(false, buf[:n]) {
				front.WriteToUDPAddrPort(buf[:n], *to)
			}
		}
	}()
	return front.LocalAddr().(*net.UDPAddr).AddrPort()
}

// hub gives out keys the way the real one does.
type hub struct {
	mode    string
	to      netip.AddrPort
	egress  *string
	status  int
	asked   atomic.Int64
	answers [][]byte
}

func (h *hub) session(context.Context) (*wire.Session, error) {
	s := &wire.Session{VPNAgencyEgress: h.egress}
	json.Unmarshal([]byte(`{"vpnProbes":[{"node":"vpn-test","modes":["`+h.mode+`"]}]}`), s)
	return s, nil
}

func (h *hub) ask(_ context.Context, body []byte) (int, []byte, error) {
	h.asked.Add(1)
	if h.status != 0 {
		return h.status, []byte(`{"error":"x"}`), nil
	}
	epoch := awg.EpochAt(time.Now().Add(2 * time.Minute))
	slot := awg.Slot{Node: "vpn-test", Mode: h.mode, Epoch: epoch, Index: 42}
	private, _ := slot.Private(key(0))
	psk, _ := slot.Preshared(key(0))
	public, _ := awg.PublicKey(key(50))
	m := map[string]any{
		"node": "vpn-test", "mode": h.mode, "endpoint": "vpn.test", "port": h.to.Port(), "serverPublicKey": b64(public),
		"clientAddress": slot.Address().String(), "clientPrivateKey": b64(private[:]), "presharedKey": b64(psk[:]),
		"tunnelTarget": awg.Target(epoch).String(), "mtu": 1280, "configVersion": "0a1b2c3d", "expiresAt": time.Now().Add(time.Hour),
	}
	if h.mode != wg {
		m["awgParams"] = map[string]any{"Jc": 3, "Jmin": 40, "Jmax": 70, "S1": 15, "S2": 18, "S3": 20, "S4": 14, "H1": "100-200", "H2": "300-400", "H3": "500-600", "H4": "700-800", "headerProtectionKey": b64(key(90))}
	}
	b, _ := json.Marshal(m)
	h.answers = append(h.answers, b)
	return 200, b, nil
}

func server(t *testing.T, mode string) netip.AddrPort {
	t.Helper()
	prod := filepath.Join(t.TempDir(), "prod.json")
	b, _ := json.Marshal(awg.Prod{Listening: true, Fresh: true, RecentCount: 2, At: time.Now()})
	os.WriteFile(prod, b, 0o600)
	c := responder.Config{Node: "vpn-test", Mode: mode, ListenAddr: "127.0.0.1:0", MTU: 1280, ProdStatusPath: prod}
	s := responder.Secrets{Seed: key(0), ServerKey: key(50)}
	if mode != wg {
		json.Unmarshal([]byte(`{"Jc":3,"Jmin":40,"Jmax":70,"S1":15,"S2":18,"S3":20,"S4":14,"H1":"100-200","H2":"300-400","H3":"500-600","H4":"700-800"}`), &c.AWGParams)
		s.Header = key(90)
	}
	bind, err := responder.Listen(netip.MustParseAddrPort(c.ListenAddr))
	if err != nil {
		t.Fatal(err)
	}
	var srv *responder.Server
	testbed.Narrow(func() { srv, err = responder.Start(c, s, bind, nil) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	return bind.LocalAddr()
}

func config(h *hub, sys *platform.Fake) Config {
	n := netx.New("test")
	n.Resolve = func(context.Context, string, string) ([]netip.Addr, error) { return []netip.Addr{h.to.Addr()}, nil }
	if sys == nil {
		sys = &platform.Fake{PingFn: func(int) (platform.Ping, error) { return platform.Ping{Reply: true, RTT: 40 * time.Millisecond}, nil },
			AdapterList: []platform.Adapter{{Index: 1, Driver: "Realtek", Type: platform.TypeEthernet, V4: true}}}
	}
	return Config{
		Env: &engine.Env{Net: n, Platform: sys}, Session: h.session, Ask: h.ask, Allowed: func(netip.Addr) bool { return true },
		open: func(g *awg.Grant, to netip.AddrPort, o awg.Options) (tn *awg.Tunnel, err error) {
			testbed.Narrow(func() { tn, err = awg.Open(g, to, o) })
			return tn, err
		},
		Timing: Timing{Warmup: 3 * time.Second, Every: 20 * time.Millisecond, Patience: 1500 * time.Millisecond, Transfer: 4 * time.Second},
	}
}

func run(t *testing.T, c Config) (engine.Report, string) {
	t.Helper()
	r := Run(context.Background(), c)
	r.Preset, r.App = "vpn", engine.AppInfo("1.2.0", "headless", platform.Info{Platform: "windows", OS: "10"})
	body, err := wire.SanitizeAndValidate(r.Envelope())
	if err != nil {
		t.Fatal(err)
	}
	return r, string(body)
}

func check(t *testing.T, r engine.Report, typ string) engine.Result {
	t.Helper()
	for _, d := range r.Done {
		if d.Spec.Type == typ {
			return d.Result
		}
	}
	t.Fatalf("no row %s", typ)
	return engine.Result{}
}

// clean fails when the report names the server or repeats a key.
func clean(t *testing.T, h *hub, body string) {
	t.Helper()
	secrets := []string{h.to.Addr().String(), "198.18.", "vpn.test", h.to.String()[strings.LastIndex(h.to.String(), ":"):]}
	for _, k := range [][]byte{key(0), key(50), key(90)} {
		secrets = append(secrets, b64(k))
	}
	for _, s := range secrets {
		if strings.Contains(body, s) {
			t.Errorf("the report contains %q", s)
		}
	}
	for _, a := range h.answers {
		if strings.Trim(string(a), "\x00") != "" {
			t.Error("an answer with keys was not wiped")
		}
	}
}

func TestTunnelOK(t *testing.T) {
	for _, mode := range []string{"awg31", wg} {
		t.Run(mode, func(t *testing.T) {
			testbed.Parallel(t)
			h := &hub{mode: mode, to: server(t, mode)}
			r, body := run(t, config(h, nil))
			if len(r.Verdicts) != 1 || r.Verdicts[0].Code != CodeOK {
				t.Fatalf("%+v\n%s", r.Verdicts, body)
			}
			sum := check(t, r, "vpn.probe")
			if last := sum.Fields[len(sum.Fields)-1]; sum.Status != wire.StatusOK || last.Key != "config_version" || last.Value != "0a1b2c3d" {
				t.Errorf("the row Hub looks for: %+v", sum)
			}
			if !strings.Contains(body, `"group": "vpn",`) || strings.Count(body, "config_version") != 1 {
				t.Error("config_version belongs to the summary only")
			}
			if f := check(t, r, "vpn.handshake").Fields; f[len(f)-1].Key != "first_echo" || f[len(f)-1].Value.(int64) >= 1000 {
				t.Errorf("the first packet was lost: %+v", f)
			}
			clean(t, h, body)
		})
	}
}

var update = flag.Bool("update", false, "rewrite testdata/vpnprobe.json")

// TestSamples writes the sample for Hub: half a minute of a real tunnel.
func TestSamples(t *testing.T) {
	if !*update {
		t.Skip("only with -update")
	}
	c := config(&hub{mode: "awg31", to: server(t, "awg31")}, nil)
	c.Timing = DefaultTiming()
	r := Run(context.Background(), c)
	r.Preset, r.App, r.Clock.Known = "vpn", engine.AppInfo("1.2.0", "win32", platform.Info{Platform: "windows", OS: "10.0.26300"}), true
	r.App.Arch = "amd64"
	body, err := wire.SanitizeAndValidate(r.Envelope())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("../../../testdata/vpnprobe.json", body, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestBrokenPaths(t *testing.T) {
	data := func(b []byte) bool { return b[0] == 4 } // plain WireGuard shows the type of a packet
	for name, c := range map[string]struct {
		pass func() func(up bool, b []byte) bool
		want string
	}{
		"nothing gets through": {func() func(bool, []byte) bool { return func(bool, []byte) bool { return false } }, CodeNoHandshake},
		"only the handshake":   {func() func(bool, []byte) bool { return func(_ bool, b []byte) bool { return !data(b) } }, CodeHandshake},
		"big packets are lost": {func() func(bool, []byte) bool { return func(_ bool, b []byte) bool { return len(b) < 1200 } }, CodeMTU},
		"dies after a while": {func() func(bool, []byte) bool {
			var n atomic.Int64
			return func(_ bool, b []byte) bool { return n.Add(1) < 40 }
		}, CodeCut},
		"dies of volume": {func() func(bool, []byte) bool {
			var n atomic.Int64
			return func(_ bool, b []byte) bool { return n.Add(int64(len(b))) < 100_000 }
		}, CodeCut},
		"loses every fifth echo": {func() func(bool, []byte) bool {
			var n atomic.Int64
			return func(up bool, b []byte) bool { return up || !data(b) || len(b) != 128 || n.Add(1)%5 != 0 }
		}, CodeLossy},
	} {
		t.Run(name, func(t *testing.T) {
			testbed.Parallel(t)
			h := &hub{mode: wg, to: relay(t, server(t, wg), c.pass())}
			r, body := run(t, config(h, nil))
			if r.Verdicts[0].Code != c.want {
				t.Errorf("%s, want %s\n%s", r.Verdicts[0].Code, c.want, body)
			}
			if check(t, r, "vpn.probe").Status == wire.StatusOK {
				t.Error("a broken tunnel must not count as working")
			}
			clean(t, h, body)
		})
	}
}

func TestClosedAndDown(t *testing.T) {
	c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.1:0")))
	if err != nil {
		t.Fatal(err)
	}
	to := c.LocalAddr().(*net.UDPAddr).AddrPort()
	c.Close()
	h := &hub{mode: wg, to: to}
	r, body := run(t, config(h, nil))
	if r.Verdicts[0].Code != CodePortClosed {
		t.Errorf("%s\n%s", r.Verdicts[0].Code, body)
	}
	h = &hub{mode: wg, to: relay(t, to, func(bool, []byte) bool { return false })}
	sys := &platform.Fake{PingFn: func(int) (platform.Ping, error) { return platform.Ping{}, nil }, AdapterList: []platform.Adapter{{Index: 1, Driver: "WireGuard Tunnel", Type: platform.TypeTunnel, VPN: true, V4: true}}}
	r, body = run(t, config(h, sys))
	if v := r.Verdicts[0]; v.Code != CodeDown || v.Status != wire.StatusWarn || !strings.Contains(body, `"foreign_vpn"`) {
		t.Errorf("%+v\n%s", v, body)
	}
}

func TestNoProbeFromInsideOurVPN(t *testing.T) {
	node := "vpn-test"
	h := &hub{mode: wg, egress: &node}
	r, _ := run(t, config(h, nil))
	if r.Verdicts[0].Code != CodeInconclusive || h.asked.Load() != 0 {
		t.Errorf("%+v, keys asked %d times", r.Verdicts, h.asked.Load())
	}
}

func TestRefusals(t *testing.T) {
	for _, status := range []int{401, 403, 404, 429, 503, 500} {
		h := &hub{mode: wg, status: status}
		r, _ := run(t, config(h, nil))
		if v := r.Verdicts[0]; v.Code != CodeUnknown || v.Status != wire.StatusUnknown || v.Detail == "" {
			t.Errorf("%d: %+v", status, v)
		}
	}
	h := &hub{mode: wg, to: netip.MustParseAddrPort("127.0.0.1:9")}
	c := config(h, nil)
	c.Allowed = nil // a server at home is a broken answer
	if r, _ := run(t, c); r.Verdicts[0].Code != CodeUnknown || check(t, r, "vpn.handshake").Status != wire.StatusSkip {
		t.Errorf("a local address was accepted: %+v", r.Verdicts)
	}
}
