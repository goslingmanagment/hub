//go:build !nofx

package firefox

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
)

// The five files. Everything else in the profile does not exist for Doctor.
const (
	fileProfiles = "profiles.ini"
	fileInstalls = "installs.ini"
	fileCompat   = "compatibility.ini"
	filePrefs    = "prefs.js"
	fileAddon    = "extensions/chat-extension@gosling.agency.xpi"
)

var (
	errNotAllowed = errors.New("this file is not on the list")
	errDetour     = errors.New("a link stands on the way to the file")
	errTooBig     = errors.New("the file is larger than expected")
)

// gate opens files of one Firefox folder. The folder is held open by the
// system, so no name can lead out of it.
type gate struct {
	root    *os.Root
	allowed []string
}

func newGate(dir string) (*gate, error) {
	// A folder on a file server answers slowly, or asks for a password.
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || strings.HasPrefix(dir, `\\`) || strings.HasPrefix(dir, "//") {
		return nil, errNotAllowed
	}
	i, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !plain(i) || !i.IsDir() {
		return nil, errDetour
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	return &gate{root: root, allowed: []string{fileProfiles, fileInstalls}}, nil
}

func (g *gate) close() { g.root.Close() }

// admit adds the three files of one profile. The name comes from profiles.ini,
// so it is checked like any foreign text.
func (g *gate) admit(profile string) bool {
	parts := strings.Split(profile, "/")
	if len(parts) > 2 || slices.ContainsFunc(parts, func(p string) bool { return !safeName(p) }) {
		return false
	}
	for _, f := range []string{fileCompat, filePrefs, fileAddon} {
		g.allowed = append(g.allowed, profile+"/"+f)
	}
	return true
}

var devices = []string{"con", "prn", "aux", "nul", "com", "lpt", "conin$", "conout$"}

// safeName accepts one plain folder name: no way up, no drive letter, no server,
// no second stream of a file (name:stream), no device.
func safeName(s string) bool {
	if s == "" || len(s) > 128 || strings.HasSuffix(s, ".") || strings.HasSuffix(s, " ") || strings.ContainsAny(s, `/\:*?"<>|`) || strings.ContainsFunc(s, unicode.IsControl) {
		return false
	}
	base, _, _ := strings.Cut(strings.ToLower(s), ".")
	return !slices.Contains(devices, strings.TrimRight(strings.TrimSpace(base), "0123456789¹²³"))
}

// plain is false for symbolic links, junctions and other detours of Windows.
func plain(i fs.FileInfo) bool { return i.Mode()&(fs.ModeSymlink|fs.ModeIrregular) == 0 }

// openAllowed is the only place that opens anything in this package.
func (g *gate) openAllowed(path string) (*os.File, int64, error) {
	if !slices.Contains(g.allowed, path) {
		return nil, 0, errNotAllowed
	}
	var last fs.FileInfo
	parts := strings.Split(path, "/")
	for n := range parts {
		i, err := g.root.Lstat(filepath.Join(parts[:n+1]...))
		if err != nil {
			return nil, 0, err
		}
		if end := n == len(parts)-1; !plain(i) || end && !i.Mode().IsRegular() || !end && !i.IsDir() {
			return nil, 0, errDetour
		}
		last = i
	}
	f, err := g.root.Open(filepath.Join(parts...))
	if err != nil {
		return nil, 0, err
	}
	// The file must be the one just looked at, not something swapped in since.
	i, err := f.Stat()
	if err != nil || !os.SameFile(i, last) {
		f.Close()
		return nil, 0, errDetour
	}
	return f, i.Size(), nil
}
