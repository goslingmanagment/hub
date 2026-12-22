// Package internal holds only this guard: rules about the source and the
// finished file that no compiler checks.
package internal

import (
	"bytes"
	"go/parser"
	"go/token"
	"io/fs"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"
)

const root = ".."

// Address literals that may appear in this repository. The repository is public:
// the address of a real server must never get in.
var allowed = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/32", "127.0.0.0/8", // not addresses of anybody
		"198.51.100.0/24", "192.0.2.0/24", "203.0.113.0/24", "2001:db8::/32", // RFC 5737 and RFC 3849 examples
		"198.18.240.0/23",                                 // the test range inside the tunnel of the VPN probe
		"104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", // public ranges of Cloudflare
		"8.47.69.0/24", "8.6.112.0/24", "2606:4700::/32", "2a06:98c0::/29",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

var (
	reIPv4 = regexp.MustCompile(`(?:^|[^\d.])(\d{1,3}(?:\.\d{1,3}){3})(?:$|[^\d.])`)
	reIPv6 = regexp.MustCompile(`(?i)(?:^|[^0-9a-f:])((?:[0-9a-f]{1,4}:){2,}:?[0-9a-f:]*)(?:$|[^0-9a-f:])`)
)

func sources(t *testing.T, visit func(path, text string)) {
	t.Helper()
	exts := []string{".go", ".json", ".html", ".md", ".sh", ".yml", ".mod", ".plist", ".ts", ".tsx", ".mjs", ".css"}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err == nil && d.IsDir() && slices.Contains([]string{"node_modules", "dist"}, d.Name()) {
			return fs.SkipDir // not ours, and not in the repository
		}
		if err != nil || d.IsDir() || !slices.Contains(exts, filepath.Ext(path)) {
			return err
		}
		b, err := os.ReadFile(path)
		visit(filepath.ToSlash(path), string(b))
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestOnlyKnownAddresses(t *testing.T) {
	sources(t, func(path, text string) {
		if strings.HasSuffix(path, "winres.json") {
			return // four-part file versions look like addresses
		}
		for _, re := range []*regexp.Regexp{reIPv4, reIPv6} {
			for _, m := range re.FindAllStringSubmatch(text, -1) {
				a, err := netip.ParseAddr(strings.TrimSuffix(m[1], ":"))
				if err != nil {
					continue
				}
				if !slices.ContainsFunc(allowed, func(p netip.Prefix) bool { return p.Contains(a) }) {
					t.Errorf("%s: address %s is not on the list of allowed ones", path, a)
				}
			}
		}
	})
}

// TestForbiddenCode keeps Doctor from growing the habits of malware.
func TestForbiddenCode(t *testing.T) {
	calls := regexp.MustCompile(`(?i)crypt(?:un)?protectdata|SetWindowsHookEx|GetAsyncKeyState|CreateToolhelp32Snapshot|EnumProcesses|powershell|cmd\.exe|registry\.CreateKey|\.Set(?:String|DWord|QWord|Binary|Strings)Value\(|DeleteKey|\.DeleteValue\(`)
	listen := regexp.MustCompile(`net\.Listen|ListenConfig|ListenPacket|ListenUDP|ListenTCP|ListenAndServe|http\.Server\{|\.Serve(?:TLS)?\(`)
	walk := regexp.MustCompile(`ReadDir|WalkDir|filepath\.Walk|Glob\(|\.FS\(|DirFS`)
	reads := regexp.MustCompile(`os\.(?:Open\w*|ReadFile)\(|root\.(?:Open\w*|ReadFile)\(`)
	gate := 0
	sources(t, func(path, text string) {
		if filepath.Ext(path) != ".go" || strings.HasSuffix(path, "_test.go") || strings.Contains(path, "/testbed/") {
			return
		}
		if m := calls.FindString(text); m != "" {
			t.Errorf("%s uses %s", path, m)
		}
		if m := listen.FindString(text); m != "" && !strings.Contains(path, "cmd/vpn-responder/") {
			t.Errorf("%s listens: %s", path, m)
		}
		if m := walk.FindString(text); m != "" && strings.Contains(path, "checks/firefox/") {
			t.Errorf("%s looks around the Firefox profile: %s", path, m)
		}
		if strings.Contains(path, "checks/firefox/") {
			if n := len(reads.FindAllString(text, -1)); n > 0 && !strings.HasSuffix(path, "/gate.go") {
				t.Errorf("%s opens files past the gate", path)
			} else {
				gate += n
			}
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, text, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, i := range f.Imports {
			switch p, _ := strconv.Unquote(i.Path.Value); {
			case p == "os/exec":
				t.Errorf("%s starts other programs", path)
			case strings.Contains(p, "cmd/vpn-responder") && !strings.Contains(path, "cmd/vpn-responder/"):
				t.Errorf("%s takes the server into Doctor", path)
			case strings.HasSuffix(p, "internal/testbed"):
				t.Errorf("%s ships the test servers", path)
			case strings.Contains(p, "refraction-networking/utls"):
				t.Errorf("%s: the standard TLS stack is enough", path)
			}
		}
	})
	if gate != 2 { // the folder itself and one of the five files
		t.Errorf("the Firefox gate opens things in %d places", gate)
	}
}

// TestIsolationModeIsForTestBuilds: people never get the program that knocks on
// private networks through the tunnel.
func TestIsolationModeIsForTestBuilds(t *testing.T) {
	sources(t, func(path, text string) {
		if strings.HasSuffix(path, ".go") && strings.Contains(path, "cmd/doctor/") && strings.Contains(text, "isolation-test") && !strings.HasPrefix(text, "//go:build isolationtest") {
			t.Errorf("%s has the isolation mode in every build", path)
		}
	})
}

// Names of files with passwords, cookies and history, and of libraries that make
// antivirus programs nervous. None may be found in the finished program.
var forbiddenStrings = []string{
	"wintun.dll", "WebView2Loader.dll", "logins.json", "key4.db", "cert9.db", "cookies.sqlite", "places.sqlite",
	"formhistory", "extensions.json", "Login Data", "Local State",
}

// Every build for Windows that is ever published: the plain window of v0.1 and of
// the -basic.exe files, then the window on Wails, each of them alone, with the VPN
// probe (v1.2) and with Firefox (v1.3).
func TestWindowsBinary(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the program")
	}
	for name, c := range map[string]struct {
		tags string
		has  []string
		not  []string
	}{
		"plain":               {"nowebview,noawg,nofx", nil, []string{"wailsapp", "amneziawg", "gvisor.dev", "prefs.js"}},
		"plain with VPN":      {"nowebview,nofx", []string{"amneziawg"}, []string{"wailsapp", "prefs.js"}},
		"plain with Firefox":  {"nowebview", []string{"amneziawg", "prefs.js"}, []string{"wailsapp"}},
		"window":              {"production,noawg,nofx", []string{"wailsapp"}, []string{"amneziawg", "gvisor.dev", "prefs.js"}},
		"window with VPN":     {"production,nofx", []string{"wailsapp", "amneziawg"}, []string{"prefs.js"}},
		"window with Firefox": {"production", []string{"wailsapp", "amneziawg", "prefs.js"}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			has := finder(build(t, c.tags))
			for _, s := range append(slices.Concat(forbiddenStrings, c.not), "isolation-test") {
				if has(s) {
					t.Errorf("the program contains %q", s)
				}
			}
			for _, s := range append(c.has, "asInvoker", "PerMonitorV2", "Microsoft.Windows.Common-Controls") {
				if !has(s) {
					t.Errorf("the program has no %q", s)
				}
			}
		})
	}
}

func build(t *testing.T, tags string) []byte {
	t.Helper()
	exe := filepath.Join(t.TempDir(), "doctor.exe")
	cmd := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", "-trimpath", "-buildvcs=false", "-tags", tags,
		"-ldflags", "-H=windowsgui -X main.version=0.1.0 -X main.edgeIPv4=198.51.100.10", "-o", exe, "./cmd/doctor")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOOS=windows", "GOARCH=amd64", "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s: %d bytes", tags, len(b))
	return b
}

// finder looks for a text as Go and as Windows store it, whatever the case.
func finder(b []byte) func(string) bool {
	lower := bytes.ToLower(b)
	return func(s string) bool {
		s = strings.ToLower(s)
		wide := []byte{}
		for _, u := range utf16.Encode([]rune(s)) {
			wide = append(wide, byte(u), byte(u>>8))
		}
		return bytes.Contains(lower, []byte(s)) || bytes.Contains(lower, wide)
	}
}
