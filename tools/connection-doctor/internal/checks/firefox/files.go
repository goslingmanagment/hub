//go:build !nofx

package firefox

import (
	"archive/zip"
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	iniMax      = 256 << 10
	prefsMax    = 2 << 20
	addonMax    = 64 << 20
	manifestMax = 1 << 20
)

// section of an INI file.
type section struct {
	name string
	keys map[string]string
}

func parseINI(r io.Reader) ([]section, error) {
	var out []section
	s := bufio.NewScanner(r)
	for s.Scan() {
		line := strings.TrimSpace(strings.TrimPrefix(s.Text(), "\ufeff"))
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			out = append(out, section{line[1 : len(line)-1], map[string]string{}})
		} else if k, v, ok := strings.Cut(line, "="); ok && len(out) > 0 && !strings.HasPrefix(line, ";") && !strings.HasPrefix(line, "#") {
			out[len(out)-1].keys[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return out, s.Err()
}

func (g *gate) ini(path string) ([]section, error) {
	f, size, err := g.openAllowed(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if size > iniMax {
		return nil, errTooBig
	}
	return parseINI(io.LimitReader(f, iniMax))
}

// mainProfile picks the profile that Firefox opens by itself: the one its
// installation is locked to, then the marked one, then the only one.
func mainProfile(profiles, installs []section) (path string, count int) {
	var marked, only string
	for _, s := range profiles {
		if !strings.HasPrefix(s.name, "Profile") {
			continue
		}
		count++
		if s.keys["IsRelative"] != "1" {
			continue // kept elsewhere: Doctor does not go there
		}
		only = s.keys["Path"]
		if s.keys["Default"] == "1" {
			marked = only
		}
	}
	for _, s := range installs {
		if p := s.keys["Default"]; p != "" {
			return p, count
		}
	}
	for _, s := range profiles {
		if p := s.keys["Default"]; strings.HasPrefix(s.name, "Install") && p != "" {
			return p, count
		}
	}
	if marked == "" && count == 1 {
		marked = only
	}
	return marked, count
}

// value of a setting: a number, a yes or no, or the fact that a text is there.
type value struct {
	number int64
	yes    bool
	kind   byte // n, b or t
}

// The twelve settings and the type each must have.
var wanted = map[string]byte{
	"network.trr.mode": 'n', "network.trr.uri": 't',
	"doh-rollout.mode": 'n', "doh-rollout.self-enabled": 'b', "doh-rollout.disable-heuristics": 'b',
	"network.proxy.type": 'n', "network.proxy.socks_remote_dns": 'b',
	"network.http.http3.enable": 'b', "network.http.http2.enabled": 'b', "network.dns.disableIPv6": 'b',
	"security.tls.version.min": 'n', "security.tls.version.max": 'n',
}

// parsePrefs goes through prefs.js line by line and remembers only the wanted
// settings. Every other line is forgotten at once. Of a text only its presence is
// kept: the address of somebody's DNS server is nobody's business.
func parsePrefs(r io.Reader) (map[string]value, error) {
	out := map[string]value{}
	b := bufio.NewReaderSize(r, 4<<10)
	whole := true // this piece begins a line
	for {
		piece, err := b.ReadSlice('\n')
		if whole && !errors.Is(err, bufio.ErrBufferFull) {
			if name, v, ok := parsePref(string(piece)); ok {
				out[name] = v
			}
		}
		// The rest of an overlong line is skipped, whatever it looks like.
		whole = !errors.Is(err, bufio.ErrBufferFull)
		if err == io.EOF {
			return out, nil
		}
		if err != nil && whole {
			return out, err
		}
	}
}

func parsePref(line string) (string, value, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(line), `user_pref("`)
	if !ok {
		return "", value{}, false
	}
	name, rest, ok := strings.Cut(rest, `"`)
	kind := wanted[name]
	if !ok || kind == 0 {
		return "", value{}, false
	}
	rest, ok = strings.CutPrefix(strings.TrimSpace(rest), ",")
	rest, end := strings.CutSuffix(strings.TrimSpace(rest), ");")
	if rest = strings.TrimSpace(rest); !ok || !end {
		return "", value{}, false
	}
	v := value{kind: kind}
	switch kind {
	case 'n':
		n, err := strconv.ParseInt(rest, 10, 32)
		v.number, ok = n, err == nil
	case 'b':
		v.yes, ok = rest == "true", rest == "true" || rest == "false"
	case 't':
		v.yes, ok = rest != `""`, strings.HasPrefix(rest, `"`)
	}
	return name, v, ok
}

func (g *gate) prefs(path string) (map[string]value, error) {
	f, size, err := g.openAllowed(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if size > prefsMax {
		return nil, errTooBig
	}
	return parsePrefs(io.LimitReader(f, prefsMax))
}

var reVersion = regexp.MustCompile(`^\d{1,5}(?:\.\d{1,5}){0,3}`)

// addonVersion takes one number out of the manifest. The archive is not unpacked.
func (g *gate) addonVersion(path string) (string, error) {
	f, size, err := g.openAllowed(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if size > addonMax {
		return "", errTooBig
	}
	z, err := zip.NewReader(f, size)
	if err != nil {
		return "", err
	}
	i := slices.IndexFunc(z.File, func(f *zip.File) bool { return f.Name == "manifest.json" })
	if i < 0 {
		return "", errors.New("no manifest")
	}
	m, err := z.File[i].Open()
	if err != nil {
		return "", err
	}
	defer m.Close()
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(m, manifestMax)).Decode(&manifest); err != nil {
		return "", err
	}
	if reVersion.FindString(manifest.Version) != manifest.Version || manifest.Version == "" {
		return "", errors.New("no version")
	}
	return manifest.Version, nil
}
