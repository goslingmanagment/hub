// vpn-responder is the server side of the live VPN probe. It runs next to a real
// VPN without touching it: see responder for what it can and cannot do.
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"

	"connection-doctor/cmd/vpn-responder/responder"
	"connection-doctor/internal/awg"
)

var version = "0.0.0-dev"

// memoryLimit keeps the garbage collector under MemoryMax of the systemd unit.
const memoryLimit = 56 << 20

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "vpn-responder:", err)
		os.Exit(1)
	}
}

func run() error {
	var (
		config    = flag.String("config", "", "JSON file without secrets")
		seed      = flag.String("seed-file", "", "32 bytes in base64; default is the systemd credential seed")
		serverKey = flag.String("server-key-file", "", "private key in base64; default is the credential server.key")
		header    = flag.String("header-key-file", "", "header protection key in base64; default is the credential header.key, if any")
		check     = flag.Bool("check", false, "read the configuration and the keys, print nothing secret and exit")
		public    = flag.Bool("public-key", false, "print the public key for Hub and exit")
		about     = flag.Bool("version", false, "print the version and exit")
	)
	flag.Parse()
	if *about {
		fmt.Println(version)
		return nil
	}
	debug.SetMemoryLimit(memoryLimit)

	key, err := secret(*serverKey, "server.key", true)
	if err != nil {
		return err
	}
	if *public {
		p, err := awg.PublicKey(key)
		clear(key)
		if err != nil {
			return err
		}
		fmt.Println(base64.StdEncoding.EncodeToString(p))
		return nil
	}
	s := responder.Secrets{ServerKey: key}
	defer s.Wipe()
	if s.Seed, err = secret(*seed, "seed", true); err != nil {
		return err
	}
	if s.Header, err = secret(*header, "header.key", false); err != nil {
		return err
	}
	c, err := responder.ReadConfig(*config)
	if err != nil {
		return err
	}
	if *check {
		fmt.Printf("ok: node %s, mode %s, mtu %d, header protection %t\n", c.Node, c.Mode, c.MTU, len(s.Header) > 0)
		return nil
	}

	bind, inherited, err := responder.Inherited()
	if err != nil {
		return err
	}
	if !inherited {
		addr, err := netip.ParseAddrPort(c.ListenAddr)
		if err != nil {
			return err
		}
		if bind, err = responder.Listen(addr); err != nil {
			return err
		}
	}
	srv, err := responder.Start(*c, s, bind, nil)
	if err != nil {
		return err
	}
	defer srv.Close()
	fmt.Printf("vpn-responder %s: node %s, mode %s, port %d, %d keys, socket from systemd: %t\n", version, c.Node, c.Mode, bind.LocalAddr().Port(), srv.Peers(), inherited)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	return srv.Run(ctx)
}

// secret reads a key from the named file or from the systemd credentials. Errors
// never quote the contents.
func secret(path, credential string, needed bool) ([]byte, error) {
	if path == "" {
		dir := os.Getenv("CREDENTIALS_DIRECTORY")
		if dir == "" {
			if needed {
				return nil, fmt.Errorf("no file and no systemd credential for %s", credential)
			}
			return nil, nil
		}
		path = filepath.Join(dir, credential)
	}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && !needed {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer clear(b)
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	if err != nil || len(key) != awg.KeyBytes {
		clear(key)
		return nil, fmt.Errorf("%s must be 32 bytes in base64", credential)
	}
	return key, nil
}
