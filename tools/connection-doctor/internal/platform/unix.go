//go:build unix

package platform

import (
	"bufio"
	"net/netip"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// lockFile takes an advisory lock that the kernel drops when the process ends.
func lockFile(dir string) (func(), bool) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return func() {}, true
	}
	f, err := os.OpenFile(filepath.Join(dir, "doctor.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return func() {}, true
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		return func() {}, false
	}
	return func() { f.Close() }, true
}

func resolvConf() []netip.Addr {
	f, err := os.Open("/etc/resolv.conf")
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []netip.Addr
	for sc := bufio.NewScanner(f); sc.Scan(); {
		if w := strings.Fields(sc.Text()); len(w) >= 2 && w[0] == "nameserver" {
			if a, err := netip.ParseAddr(w[1]); err == nil {
				out = append(out, a)
			}
		}
	}
	return out
}

// homeFree is the free space on the volume of the home folder.
func homeFree() (int64, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return 0, err
	}
	var st unix.Statfs_t
	if err := unix.Statfs(home, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}
