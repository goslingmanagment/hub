//go:build !nofx

package firefox

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/wire"
)

const prof = "Profiles/ab12cd34.default-release"

func addon(t *testing.T, manifest string) string {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	w, err := z.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	w.Write([]byte(manifest))
	z.Close()
	return b.String()
}

// folder writes a Firefox folder; paths are relative to it.
func folder(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func usual(t *testing.T, prefs string) map[string]string {
	return map[string]string{
		fileProfiles:            "[Install308046B0AF4A39CB]\r\nDefault=" + prof + "\r\nLocked=1\r\n\r\n[Profile1]\r\nName=default\r\nIsRelative=1\r\nPath=Profiles/zz.default\r\nDefault=1\r\n\r\n[Profile0]\r\nName=default-release\r\nIsRelative=1\r\nPath=" + prof + "\r\n",
		fileInstalls:            "[308046B0AF4A39CB]\r\nDefault=" + prof + "\r\nLocked=1\r\n",
		prof + "/" + fileCompat: "[Compatibility]\r\nLastVersion=147.0.1_20261201100000/20261201100000\r\nLastPlatformDir=C:\\Program Files\\Mozilla Firefox\r\n",
		prof + "/" + filePrefs:  prefs,
		prof + "/" + fileAddon:  addon(t, `{"manifest_version":3,"name":"ChatGoose","version":"3.33.9"}`),
	}
}

func run(t *testing.T, sys *platform.Fake) (engine.Result, []engine.Verdict, string) {
	t.Helper()
	done := engine.Run(context.Background(), &engine.Env{Platform: sys}, Checks(), engine.Options{})
	r := engine.Report{Suite: Suite, Preset: "chatter", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, Done: done, Verdicts: Verdicts(done), App: engine.AppInfo("1.3.0", "headless", sys.Info())}
	body, err := wire.SanitizeAndValidate(r.Envelope())
	if err != nil {
		t.Fatal(err)
	}
	return done[1].Result, r.Verdicts, string(body)
}

func windows(dir string) *platform.Fake {
	return &platform.Fake{Sys: platform.Info{Platform: "windows", OS: "10"}, FirefoxVer: "147.0.1", FirefoxDir: dir}
}

func codes(vs []engine.Verdict) string {
	var out []string
	for _, v := range vs {
		out = append(out, v.Code)
	}
	return strings.Join(out, " ")
}

func TestPrefs(t *testing.T) {
	long := `user_pref("browser.newtabpage.state", "` + strings.Repeat("x", 9000) + `user_pref(\"network.proxy.type\", 1);");`
	// The long line is cut into pieces of 4 KB, and one of them begins like a setting.
	head := `user_pref("a", "`
	forged := head + strings.Repeat("y", 4096-len(head)) + `user_pref("security.tls.version.max", 1);`
	text := strings.Join([]string{
		"// Mozilla User Preferences", "",
		`// user_pref("network.trr.mode", 5);`,
		`user_pref("network.trr.mode", 3);`,
		`user_pref("network.trr.uri", "https://secret-name.dns.example/dns-query");`,
		`user_pref("doh-rollout.mode", 2);`,
		`user_pref("doh-rollout.self-enabled", true);`,
		`user_pref("network.proxy.socks_remote_dns", false);`,
		long, forged,
		`user_pref("network.http.http3.enable", "yes");`, // a text where a yes or no belongs
		`user_pref("network.http.http2.enabled", false`,  // cut off
		`user_pref("network.proxy.http", "10.secret");`,
		`user_pref("signon.rememberSignons", true);`,
		`  user_pref( "network.dns.disableIPv6", true);`,
		`user_pref("security.tls.version.min", 99999999999999999999);`,
		`user_pref("network.trr.custom_uri", "https://also-secret.example");`,
		`user_pref("doh-rollout.disable-heuristics", true);`,
	}, "\r\n")
	got, err := parsePrefs(strings.NewReader(text))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]value{
		"network.trr.mode": {number: 3, kind: 'n'}, "network.trr.uri": {yes: true, kind: 't'}, "doh-rollout.mode": {number: 2, kind: 'n'},
		"doh-rollout.self-enabled": {yes: true, kind: 'b'}, "network.proxy.socks_remote_dns": {kind: 'b'}, "doh-rollout.disable-heuristics": {yes: true, kind: 'b'},
	}
	if !maps.Equal(got, want) {
		t.Errorf("got  %v\nwant %v", got, want)
	}
	if len(wanted) != 12 || len(shown) != 12 {
		t.Errorf("%d settings are read and %d are shown", len(wanted), len(shown))
	}
	for name := range wanted {
		if !strings.Contains(Consent, name) {
			t.Errorf("the question does not mention %s", name)
		}
	}
	for _, s := range shown {
		if wanted[s.name] == 0 {
			t.Errorf("%s is shown and never read", s.name)
		}
	}
}

func TestGateOpensFiveFilesOnly(t *testing.T) {
	files := usual(t, "")
	const secrets = "logins"
	for _, f := range []string{secrets, "addons", "extensions/other@example.xpi"} {
		files[prof+"/"+f] = "secret"
	}
	dir := folder(t, files)
	g, err := newGate(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer g.close()
	if _, _, err := g.openAllowed(prof + "/" + filePrefs); !errors.Is(err, errNotAllowed) {
		t.Error("the profile was not admitted yet")
	}
	if !g.admit(prof) || len(g.allowed) != 5 {
		t.Fatalf("allowed: %v", g.allowed)
	}
	for _, f := range g.allowed {
		h, _, err := g.openAllowed(f)
		if err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		h.Close()
	}
	for _, f := range []string{
		"", ".", "..", prof, prof + "/" + secrets, prof + "/addons", prof + "/extensions/other@example.xpi", prof + "/" + filePrefs + ":stream", prof + "/./" + filePrefs,
		"../" + filePrefs, prof + "/../../" + fileProfiles, filepath.Join(dir, fileProfiles), `\\server\share\` + filePrefs, strings.ToUpper(fileProfiles), prof + "//" + filePrefs, prof + `\` + filePrefs,
	} {
		if h, _, err := g.openAllowed(f); !errors.Is(err, errNotAllowed) {
			t.Errorf("%q: %v", f, err)
			if h != nil {
				h.Close()
			}
		}
	}
}

func TestForeignProfileNames(t *testing.T) {
	for _, name := range []string{
		"", "..", "../x", "Profiles/..", "Profiles/../..", "a/b/c", "/etc", "//server/share", `\\server\share`, `C:\Users\x`, "C:/Users", `Profiles\x`, "Profiles/x:stream", "x.", "x ", "Profiles/",
		"nul", "Profiles/COM1", "con.default", "a\x00b", "what?", "*", strings.Repeat("a", 200),
	} {
		if (&gate{}).admit(name) {
			t.Errorf("%q was admitted", name)
		}
	}
	for _, name := range []string{prof, "ab12.default", "Profiles/мой профиль", "Profiles/console.default"} {
		if !(&gate{}).admit(name) {
			t.Errorf("%q was refused", name)
		}
	}
	for _, dir := range []string{"relative", `\\server\share\Firefox`, "//server/share", t.TempDir() + "/../x"} {
		if g, err := newGate(dir); err == nil {
			g.close()
			t.Errorf("%q was opened", dir)
		}
	}
}

func TestLinksAreRefused(t *testing.T) {
	elsewhere := folder(t, usual(t, `user_pref("network.trr.mode", 3);`))
	link := func(dir, name string) {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.RemoveAll(p); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(elsewhere, filepath.FromSlash(name)), p); err != nil {
			t.Skip("this system does not let make links: ", err)
		}
	}
	for _, name := range []string{fileProfiles, "Profiles", prof, prof + "/" + filePrefs} {
		dir := folder(t, usual(t, ""))
		link(dir, name)
		r, vs, _ := run(t, windows(dir))
		if r.Status != wire.StatusUnknown || codes(vs) != "firefox_unknown" || !strings.Contains(r.Summary, "не там, где обычно") {
			t.Errorf("%s is a link: %s %q %s", name, r.Status, r.Summary, codes(vs))
		}
	}
	whole := filepath.Join(t.TempDir(), "Firefox")
	os.Symlink(elsewhere, whole)
	if g, err := newGate(whole); !errors.Is(err, errDetour) {
		g.close()
		t.Error("the whole folder is a link")
	}
	// A link inside the folder is refused too: it could stand for any other file.
	dir := folder(t, usual(t, ""))
	p := filepath.Join(dir, filepath.FromSlash(prof))
	os.WriteFile(filepath.Join(p, "secret"), []byte(`user_pref("network.trr.mode", 3);`), 0o600)
	os.Remove(filepath.Join(p, filePrefs))
	os.Symlink("secret", filepath.Join(p, filePrefs))
	if r, _, _ := run(t, windows(dir)); r.Status != wire.StatusUnknown {
		t.Errorf("a link inside: %+v", r)
	}
}

func TestProfile(t *testing.T) {
	for name, c := range map[string]struct {
		prefs  string
		edit   func(map[string]string)
		codes  string
		status string
	}{
		"usual":           {"// nothing\n", nil, "firefox_ok", wire.StatusOK},
		"strict DNS":      {`user_pref("network.trr.mode", 3);`, nil, "firefox_doh_only", wire.StatusWarn},
		"DNS off":         {`user_pref("network.trr.mode", 5);`, nil, "firefox_ok", wire.StatusOK},
		"proxy by hand":   {`user_pref("network.proxy.type", 1);`, nil, "firefox_proxy", wire.StatusWarn},
		"no proxy":        {`user_pref("network.proxy.type", 0);`, nil, "firefox_ok", wire.StatusOK},
		"old encryption":  {"user_pref(\"network.http.http2.enabled\", false);\nuser_pref(\"security.tls.version.max\", 2);\n", nil, "firefox_tls_old firefox_http2_off", wire.StatusFail},
		"no extension":    {"", func(m map[string]string) { delete(m, prof+"/"+fileAddon) }, "chatgoose_missing", wire.StatusWarn},
		"broken archive":  {"", func(m map[string]string) { m[prof+"/"+fileAddon] = "not a zip" }, "firefox_ok", wire.StatusOK},
		"no profiles":     {"", func(m map[string]string) { delete(m, fileProfiles) }, "firefox_unknown", wire.StatusUnknown},
		"no installs":     {"", func(m map[string]string) { delete(m, fileInstalls) }, "firefox_ok", wire.StatusOK},
		"huge settings":   {strings.Repeat("//\n", prefsMax/3+1), nil, "firefox_unknown", wire.StatusUnknown},
		"profile outside": {"", func(m map[string]string) { m[fileInstalls] = "[A]\nDefault=../../else\n" }, "firefox_unknown", wire.StatusUnknown},
	} {
		t.Run(name, func(t *testing.T) {
			files := usual(t, c.prefs)
			if c.edit != nil {
				c.edit(files)
			}
			dir := folder(t, files)
			r, vs, body := run(t, windows(dir))
			if codes(vs) != c.codes || r.Status != c.status {
				t.Errorf("%s %s, want %s %s: %q", r.Status, codes(vs), c.status, c.codes, r.Summary)
			}
			for _, s := range []string{dir, "ab12cd34", "Profiles"} {
				if strings.Contains(body, s) {
					t.Errorf("the report names %q", s)
				}
			}
		})
	}
}

// TestNothingPrivateInTheReport: only the fact that an own DNS server is set.
func TestNothingPrivateInTheReport(t *testing.T) {
	r, _, body := run(t, windows(folder(t, usual(t, "user_pref(\"network.trr.uri\", \"https://secret-name.example/q\");\nuser_pref(\"network.proxy.socks\", \"secret-proxy\");\n"))))
	if strings.Contains(body, "secret") {
		t.Error("an address got into the report")
	}
	i := slices.IndexFunc(r.Fields, func(f engine.Field) bool { return f.Key == "trr_custom" })
	if i < 0 || r.Fields[i].Value != true {
		t.Errorf("%+v", r.Fields)
	}
	for _, want := range []string{`"147.0.1"`, `"3.33.9"`} {
		if !strings.Contains(body, want) {
			t.Errorf("no %s in the report", want)
		}
	}
}

var update = flag.Bool("update", false, "rewrite testdata/firefox.json")

func TestSamples(t *testing.T) {
	if !*update {
		t.Skip("only with -update")
	}
	prefs := "user_pref(\"doh-rollout.mode\", 2);\nuser_pref(\"doh-rollout.self-enabled\", true);\nuser_pref(\"network.proxy.type\", 0);\nuser_pref(\"network.trr.mode\", 3);\nuser_pref(\"network.trr.uri\", \"https://dns.example/q\");\n"
	sys := windows(folder(t, usual(t, prefs)))
	sys.Sys.OS = "10.0.26300"
	start := time.Now()
	done := engine.Run(context.Background(), &engine.Env{Platform: sys}, Checks(), engine.Options{})
	r := engine.Report{Suite: Suite, Preset: "chatter", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(), Done: done, Verdicts: Verdicts(done), App: engine.AppInfo("1.3.0", "win32", sys.Info())}
	r.App.Arch = "amd64"
	body, err := wire.SanitizeAndValidate(r.Envelope())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("../../../testdata/firefox.json", body, 0o644); err != nil {
		t.Fatal(err)
	}
}

type untouchable struct{ *platform.Fake }

func (untouchable) FirefoxHome() (string, error) { panic("asked for the folder") }

func TestMacIsLeftAlone(t *testing.T) {
	env := &engine.Env{Platform: untouchable{&platform.Fake{Sys: platform.Info{Platform: "macos", OS: "27.2"}}}}
	done := engine.Run(context.Background(), env, Checks(), engine.Options{})
	r, vs := done[1].Result, Verdicts(done)
	if r.Status != wire.StatusSkip || r.Err == nil || r.Err.Class != CodeProtected || codes(vs) != CodeProtected {
		t.Errorf("%+v %+v", r, vs)
	}
	if b, _ := json.Marshal(r); bytes.Contains(b, []byte("panic")) {
		t.Error("the folder was asked for")
	}
	for _, c := range Checks()[1:] {
		if !c.Spec().OptIn {
			t.Error("the profile must stay behind its button")
		}
	}
}
