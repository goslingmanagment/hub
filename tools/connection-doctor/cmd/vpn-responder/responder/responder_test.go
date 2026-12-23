package responder

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

// masking has every kind of parameter a real node uses.
const masking = `{"Jc":4,"Jmin":40,"Jmax":90,"S1":15,"S2":18,"S3":20,"S4":12,"H1":"100000-200000","H2":"300000-400000","H3":"500000-600000","H4":"700000-800000","I1":"<b 0xc0ffee><r 32>","I2":""}`

func start(t *testing.T, mode, prod string, now func() time.Time) (*Server, netip.AddrPort) {
	t.Helper()
	c := Config{Node: "vpn-test", Mode: mode, ListenAddr: "127.0.0.1:0", MTU: 1280, ProdStatusPath: prod}
	s := Secrets{Seed: key(0), ServerKey: key(50)}
	if mode != ModeWG {
		json.Unmarshal([]byte(masking), &c.AWGParams)
		s.Header = key(90)
	}
	bind, err := Listen(netip.MustParseAddrPort(c.ListenAddr))
	if err != nil {
		t.Fatal(err)
	}
	var srv *Server
	testbed.Narrow(func() { srv, err = Start(c, s, bind, now) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	return srv, bind.LocalAddr()
}

// grant is what Hub would give out for the slot.
func grant(t *testing.T, mode string, epoch int64, index int, to netip.AddrPort) *awg.Grant {
	t.Helper()
	slot := awg.Slot{Node: "vpn-test", Mode: mode, Epoch: epoch, Index: index}
	b64 := base64.StdEncoding.EncodeToString
	private, _ := slot.Private(key(0))
	psk, _ := slot.Preshared(key(0))
	public, _ := awg.PublicKey(key(50))
	m := map[string]any{
		"node": "vpn-test", "mode": mode, "endpoint": to.Addr().String(), "port": to.Port(), "serverPublicKey": b64(public),
		"clientAddress": slot.Address().String(), "clientPrivateKey": b64(private[:]), "presharedKey": b64(psk[:]),
		"tunnelTarget": awg.Target(epoch).String(), "mtu": 1280, "configVersion": "0a1b2c3d", "expiresAt": time.Now().Add(time.Hour),
	}
	if mode != ModeWG {
		p := map[string]any{}
		json.Unmarshal([]byte(masking), &p)
		p["headerProtectionKey"] = b64(key(90))
		m["awgParams"] = p
	}
	body, _ := json.Marshal(m)
	g, err := awg.ParseGrant(body)
	if err != nil {
		t.Fatal(err)
	}
	return g
}

func connect(t *testing.T, g *awg.Grant, to netip.AddrPort, o awg.Options) *awg.Tunnel {
	t.Helper()
	var (
		tn  *awg.Tunnel
		err error
	)
	testbed.Narrow(func() { tn, err = awg.Open(g, to, o) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(tn.Close)
	return tn
}

func do(t *testing.T, tn *awg.Tunnel, method, path string, body []byte) (int, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, method, tn.URL(path), strings.NewReader(string(body)))
	res, err := tn.HTTP().Do(req)
	if err != nil {
		t.Errorf("%s %s: %v", method, path, err)
		return 0, nil
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Errorf("%s %s: %v", method, path, err)
	}
	return res.StatusCode, b
}

// ping asks more than once: a datagram may be lost on a busy computer.
func ping(tn *awg.Tunnel, size int) bool {
	for range 5 {
		if _, ok := tn.Ping(context.Background(), tn.Target(), size, 2*time.Second); ok {
			return true
		}
	}
	return false
}

// TestLoopback is the whole probe on this computer, over both protocols:
// handshake, echo, 256 KiB both ways, the largest packet and the dead ends.
func TestLoopback(t *testing.T) {
	for _, mode := range []string{"awg31", ModeWG} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			prod := filepath.Join(t.TempDir(), "prod.json")
			os.WriteFile(prod, []byte(`{"listening":true,"fresh":true,"recentCount":3,"at":"2026-12-22T18:00:00Z","peer":"must not leak"}`), 0o600)
			_, to := start(t, mode, prod, nil)
			g := grant(t, mode, awg.EpochAt(time.Now().Add(futureOverlap/2)), 7, to)
			tn := connect(t, g, to, awg.Options{Allowed: []netip.Prefix{netip.PrefixFrom(netip.IPv4Unspecified(), 0)}})

			if !tn.Handshake().IsZero() {
				t.Error("a handshake before the first packet")
			}
			if !ping(tn, 56) {
				t.Fatalf("no echo; heard %d packets", tn.Heard())
			}
			if at := tn.Handshake(); time.Since(at) > 20*time.Second {
				t.Errorf("handshake at %v", at)
			}
			for _, size := range []int{1000, tn.BigPing()} {
				if !ping(tn, size) {
					t.Errorf("no echo of %d bytes", size)
				}
			}
			if code, b := do(t, tn, "GET", awg.PathBlob, nil); code != 200 || string(b) != string(awg.Blob()) {
				t.Errorf("download: %d, %d bytes", code, len(b))
			}
			if code, b := do(t, tn, "POST", awg.PathSink, awg.Blob()); code != 200 || strings.TrimSpace(string(b)) != fmt.Sprintf(`{"bytes":%d}`, awg.BlobBytes) {
				t.Errorf("upload: %d %s", code, b)
			}
			code, b := do(t, tn, "GET", awg.PathProd, nil)
			var p awg.Prod
			if json.Unmarshal(b, &p); code != 200 || !p.Fresh || !p.Listening || p.RecentCount != 3 || strings.Contains(string(b), "leak") {
				t.Errorf("health of the real VPN: %d %s", code, b)
			}
			// The answer may be lost with the connection: what matters is the refusal.
			if res, err := tn.HTTP().Post(tn.URL(awg.PathSink), "", strings.NewReader(strings.Repeat("x", awg.BlobBytes+1))); err == nil {
				if res.Body.Close(); res.StatusCode != http.StatusRequestEntityTooLarge {
					t.Errorf("an oversized upload: %d", res.StatusCode)
				}
			}
			if code, _ := do(t, tn, "GET", "/etc/passwd", nil); code != http.StatusNotFound {
				t.Errorf("an unknown path: %d", code)
			}
			private, err := awg.ExtraTargets("203.0.113.0/29, 198.51.100.7")
			if err != nil || len(private) != 4 {
				t.Fatal(private, err)
			}
			for _, r := range awg.Isolation(context.Background(), tn, private) {
				if !r.OK() {
					t.Errorf("%s: answered %t", r.To, r.Answered)
				}
			}
		})
	}
}

// TestNeighbours: two peers of the same hour are connected at once and still do
// not see each other.
func TestNeighbours(t *testing.T) {
	t.Parallel()
	_, to := start(t, ModeWG, "", nil)
	epoch := awg.EpochAt(time.Now().Add(futureOverlap / 2))
	all := awg.Options{Allowed: []netip.Prefix{netip.PrefixFrom(netip.IPv4Unspecified(), 0)}}
	a := connect(t, grant(t, ModeWG, epoch, 20, to), to, all)
	b := connect(t, grant(t, ModeWG, epoch, 21, to), to, all)
	if !ping(a, 56) || !ping(b, 56) {
		t.Fatal("no echo")
	}
	if _, ok := a.Ping(context.Background(), b.Self(), 56, time.Second); ok {
		t.Error("one probe reached another")
	}
}

func TestHourRollover(t *testing.T) {
	t.Parallel()
	hour := time.Unix(490000*3600, 0)
	var at atomic.Int64
	set := func(d time.Duration) { at.Store(hour.Add(d).UnixNano()) }
	set(30 * time.Minute)
	srv, to := start(t, ModeWG, "", func() time.Time { return time.Unix(0, at.Load()) })
	if srv.Peers() != awg.Slots {
		t.Fatalf("%d peers in the middle of an hour", srv.Peers())
	}
	old := connect(t, grant(t, ModeWG, 490000, 3, to), to, awg.Options{})
	if !ping(old, 56) {
		t.Fatal("no echo in the first hour")
	}
	for _, c := range []struct {
		at    time.Duration
		peers int
	}{{54 * time.Minute, 100}, {56 * time.Minute, 200}, {69 * time.Minute, 200}} {
		set(c.at)
		if err := srv.Refresh(); err != nil || srv.Peers() != c.peers {
			t.Errorf("at %v: %d peers, %v", c.at, srv.Peers(), err)
		}
	}
	if _, ok := old.Ping(context.Background(), old.Target(), 56, time.Second); !ok {
		t.Error("a refresh broke a running probe")
	}
	next := connect(t, grant(t, ModeWG, 490001, 3, to), to, awg.Options{})
	if !ping(next, 56) {
		t.Error("the next hour does not work")
	}
	set(71 * time.Minute)
	if err := srv.Refresh(); err != nil || srv.Peers() != 100 {
		t.Errorf("%d peers after the overlap, %v", srv.Peers(), err)
	}
	if _, ok := old.Ping(context.Background(), old.Target(), 56, time.Second); ok {
		t.Error("a key outlived its hour by more than ten minutes")
	}
	if !ping(next, 56) {
		t.Error("the current hour stopped")
	}
}

func TestBudget(t *testing.T) {
	t.Parallel()
	_, to := start(t, ModeWG, "", nil)
	epoch := awg.EpochAt(time.Now().Add(futureOverlap / 2))
	tn := connect(t, grant(t, ModeWG, epoch, 1, to), to, awg.Options{})
	if !ping(tn, 56) {
		t.Fatal("no echo")
	}
	refused := 0
	for i := range 20 {
		code, _ := do(t, tn, "GET", awg.PathBlob, nil)
		if code == http.StatusTooManyRequests {
			refused++
			if i < 10 {
				t.Errorf("refused after %d downloads", i)
			}
			break
		}
	}
	if refused == 0 {
		t.Error("4 MiB a minute is not enforced")
	}
	other := connect(t, grant(t, ModeWG, epoch, 2, to), to, awg.Options{})
	if code, _ := do(t, other, "GET", awg.PathBlob, nil); code != 200 {
		t.Errorf("one slot spent the budget of another: %d", code)
	}
}

func TestWrongKeyIsSilent(t *testing.T) {
	t.Parallel()
	_, to := start(t, "awg31", "", nil)
	g := grant(t, "awg31", 1000, 5, to) // an hour long gone
	tn := connect(t, g, to, awg.Options{})
	if _, ok := tn.Ping(context.Background(), tn.Target(), 56, 1500*time.Millisecond); ok || tn.Heard() != 0 {
		t.Errorf("an unknown key got %d packets back", tn.Heard())
	}
}

func TestClosedPort(t *testing.T) {
	t.Parallel()
	bind, _ := Listen(netip.MustParseAddrPort("127.0.0.1:0"))
	if _, _, err := bind.Open(0); err != nil {
		t.Fatal(err)
	}
	to := bind.LocalAddr()
	bind.Close()
	tn := connect(t, grant(t, ModeWG, 490000, 5, to), to, awg.Options{})
	for range 3 {
		tn.Ping(context.Background(), tn.Target(), 56, 6*time.Second)
		if tn.Refused() > 0 {
			return
		}
	}
	t.Error("a closed port was not noticed")
}

func TestFilter(t *testing.T) {
	pkt := func(src, dst string, proto byte, body ...byte) []byte {
		b := make([]byte, 20, 60)
		b[0], b[9] = 0x45, proto
		s, d := netip.MustParseAddr(src).As4(), netip.MustParseAddr(dst).As4()
		copy(b[12:], s[:])
		copy(b[16:], d[:])
		return append(b, append(body, make([]byte, 20)...)...)
	}
	fragment := pkt("198.18.240.10", "198.18.240.1", protoTCP, 0, 1, 0, 80)
	fragment[6] = 0x20
	for name, c := range map[string]struct {
		b    []byte
		want bool
	}{
		"echo":              {pkt("198.18.240.10", "198.18.240.1", protoICMP, echoAsk), true},
		"web":               {pkt("198.18.241.10", "198.18.241.1", protoTCP, 0, 1, 0, 80), true},
		"other hour":        {pkt("198.18.241.10", "198.18.240.1", protoICMP, echoAsk), false},
		"ssh":               {pkt("198.18.240.10", "198.18.240.1", protoTCP, 0, 1, 0, 22), false},
		"udp":               {pkt("198.18.240.10", "198.18.240.1", 17, 0, 1, 0, 80), false},
		"neighbour":         {pkt("198.18.240.10", "198.18.240.11", protoICMP, echoAsk), false},
		"outside":           {pkt("198.18.240.10", "203.0.113.5", protoICMP, echoAsk), false},
		"redirect":          {pkt("198.18.240.10", "198.18.240.1", protoICMP, 5), false},
		"fragment":          {fragment, false},
		"foreign source":    {pkt("203.0.113.5", "198.18.240.1", protoICMP, echoAsk), false},
		"short":             {[]byte{0x45, 0, 0}, false},
		"not even a header": {nil, false},
	} {
		p, ok := parse(c.b)
		if got := ok && p.welcome(); got != c.want {
			t.Errorf("%s: %t", name, got)
		}
	}
}

func TestConfig(t *testing.T) {
	good := `{"node":"vpn-test","mode":"awg31","listenAddr":"0.0.0.0:443","tunnelAddr":"198.18.240.0/23","mtu":1280,"awgParams":{"Jc":4},"prodStatusPath":"/run/cg-vpn-probe/prod.json"}`
	for name, c := range map[string]struct {
		text string
		ok   bool
	}{
		"good":              {good, true},
		"misspelt key":      {strings.Replace(good, "awgParams", "awgParam", 1), false},
		"foreign range":     {strings.Replace(good, "198.18.240.0/23", "198.51.100.0/24", 1), false},
		"secret in it":      {strings.Replace(good, `"Jc":4`, `"headerProtectionKey":"x"`, 1), false},
		"wg with a masking": {strings.Replace(good, "awg31", "wg", 1), false},
	} {
		path := filepath.Join(t.TempDir(), "c.json")
		os.WriteFile(path, []byte(c.text), 0o600)
		if _, err := ReadConfig(path); (err == nil) != c.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
}
