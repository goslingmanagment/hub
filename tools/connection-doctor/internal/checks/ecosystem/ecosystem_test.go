package ecosystem

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

func bed(t *testing.T) (*testbed.Bed, *engine.Env, *platform.Fake) {
	ours := testbed.Addrs("198.51.100.10")
	dns := map[string][]netip.Addr{targets.Get(targets.FBuddy).Host: testbed.Addrs("172.67.71.179")}
	for _, id := range []targets.ID{targets.Hub, targets.Updates, targets.Workboard, targets.Site} {
		dns[targets.Get(id).Host] = ours
	}
	b := testbed.New(t, dns)
	b.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case targets.PathUpdates:
			io.WriteString(w, `{"addons":{"chat-extension@gosling.agency":{"updates":[{"version":"3.33.9"},{"version":"3.9.1"}]},"other@x":{"updates":[{"version":"9.0"}]}}}`)
		case targets.PathSite:
			if r.Method != http.MethodHead {
				t.Error("the site is asked for more than headers")
			}
			w.Header().Set("Content-Length", "5000")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	sys := &platform.Fake{Sys: platform.Info{Platform: "windows", OS: "10.0.26300"}, Disk: 40 << 30, RAM: platform.Memory{Free: 6 << 30, Total: 16 << 30}, FirefoxVer: "147.0", WebViewVer: "143.0.1"}
	return b, &engine.Env{Net: b.Stack(), Platform: sys, ChatGoose: "chat-extension/3.33.9"}, sys
}

func run(env *engine.Env) map[string]string {
	out := map[string]string{}
	for _, v := range Verdicts(engine.Run(context.Background(), env, Checks(), engine.Options{})) {
		out[v.Code] = v.Status
	}
	return out
}

func TestHealthyComputer(t *testing.T) {
	_, env, _ := bed(t)
	if got := run(env); got["ecosystem_ok"] != wire.StatusOK {
		t.Error(got)
	}
}

func TestEverythingWrong(t *testing.T) {
	b, env, sys := bed(t)
	env.ChatGoose = "chat-extension/3.33.10"
	if u := (Update{Seen: seenVersion(env.ChatGoose), Latest: "3.33.9"}); u.Outdated() {
		t.Error("3.33.10 is newer than 3.33.9")
	}
	env.ChatGoose = "chat-extension/3.9.1"
	sys.Disk, sys.RAM.Free, sys.FirefoxVer = 1<<30, 300<<20, "141.9"
	b.Rule = func(_ netip.Addr, sni string) testbed.Path {
		return testbed.Path{CutAfter: map[bool]int64{true: 18_000}[sni == targets.Get(targets.FBuddy).Host], Refuse: false, Silent: sni == targets.Get(targets.Workboard).Host}
	}
	got := run(env)
	for code, status := range map[string]string{"chatgoose_outdated": "warn", "disk_low": "fail", "ram_low": "warn", "firefox_too_old": "fail", "fbuddy_cut": "fail", "service_down": "fail"} {
		if got[code] != status {
			t.Errorf("no %s (%s) in %v", code, status, got)
		}
	}
}

func TestClockThresholds(t *testing.T) {
	for off, want := range map[time.Duration]string{
		29 * time.Second: wire.StatusOK, -31 * time.Second: wire.StatusWarn, 299 * time.Second: wire.StatusWarn, -301 * time.Second: wire.StatusFail,
	} {
		if r := clockResult(targets.Hub, off); r.Status != want {
			t.Errorf("%s: %s", off, r.Status)
		}
	}
	if r := clockResult(targets.Hub, -31*time.Second); r.Summary != "Спешат на 31 с" {
		t.Errorf("%q", r.Summary)
	}
}

func TestVersions(t *testing.T) {
	for _, v := range []string{"", "chat-extension/", "fansly/3.1", "chat-extension/3.3<b>"} {
		if seenVersion(v) != "" {
			t.Errorf("%q was taken for a version", v)
		}
	}
	for v, old := range map[string]bool{"9.0": true, "141.9": true, "142.0": false, "142.0.1": false, "142.0b3": false, "162.0.2": false} {
		if (Firefox{Version: v}).TooOld() != old {
			t.Errorf("Firefox %s", v)
		}
	}
}
