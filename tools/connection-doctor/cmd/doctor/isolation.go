//go:build isolationtest && !noawg

package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"time"

	"connection-doctor/internal/awg"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// This mode proves that a live responder leads nowhere: it opens a tunnel that
// allows everything and tries to reach the neighbours, the internet and the
// private networks of the node. It exists only in builds with -tags isolationtest.
type isolation struct {
	on         bool
	node, mode string
	extra      string
	grant      string
	open       func(*awg.Grant, netip.AddrPort, awg.Options) (*awg.Tunnel, error)
}

func init() {
	i := &isolation{open: awg.Open}
	special.flags = func(fs *flag.FlagSet) {
		fs.BoolVar(&i.on, "isolation-test", false, "prove that the VPN responder leads nowhere; the ticket comes from CG_TICKET")
		fs.StringVar(&i.node, "node", "", "name of the server, as Hub knows it")
		fs.StringVar(&i.mode, "mode", "awg31", "awg31 or wg")
		fs.StringVar(&i.extra, "extra-targets", "", "comma-separated private addresses and ranges of the server; never write them down in this repository")
		fs.StringVar(&i.grant, "grant", "", "read the answer of Hub from this file instead of asking")
	}
	special.run = func() (int, bool) {
		if !i.on {
			return 0, false
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		return i.run(ctx, os.Stdout), true
	}
}

func (i *isolation) run(ctx context.Context, out io.Writer) int {
	bad := func(err error) int {
		fmt.Fprintln(out, "not tested:", err)
		return 2
	}
	extra, err := awg.ExtraTargets(i.extra)
	if err != nil {
		return bad(err)
	}
	if len(extra) == 0 {
		return bad(errors.New("--extra-targets is empty: without the private networks of the server the test proves little"))
	}
	stack := netx.New(version)
	g, err := i.ask(ctx, stack)
	if err != nil {
		return bad(err)
	}
	defer g.Wipe()
	addrs, err := stack.Resolve(ctx, "ip4", g.Endpoint)
	if err != nil || len(addrs) == 0 {
		return bad(errors.New("the name of the server is not found"))
	}
	t, err := i.open(g, netip.AddrPortFrom(addrs[0], uint16(g.Port)), awg.Options{Allowed: []netip.Prefix{netip.PrefixFrom(netip.IPv4Unspecified(), 0)}})
	if err != nil {
		return bad(err)
	}
	defer t.Close()

	passed, breaches, dead := 0, 0, 0
	for _, p := range awg.Isolation(ctx, t, extra) {
		word := "ok    "
		switch {
		case p.OK():
			passed++
		case p.Must:
			dead++
			word = "SILENT"
		default:
			breaches++
			word = "BREACH"
		}
		fmt.Fprintln(out, word, p.To)
	}
	fmt.Fprintf(out, "%s, %s: %d as expected, %d reached what they must not, %d times the responder was silent\n", g.Node, g.Mode, passed, breaches, dead)
	switch {
	case ctx.Err() != nil:
		return bad(ctx.Err())
	case breaches > 0:
		return 1
	case dead > 0: // a dead tunnel reaches nothing either, so this proves nothing
		return 2
	}
	return 0
}

func (i *isolation) ask(ctx context.Context, stack *netx.Stack) (*awg.Grant, error) {
	if i.grant != "" {
		body, err := os.ReadFile(i.grant)
		if err != nil {
			return nil, err
		}
		defer clear(body)
		return awg.ParseGrant(body)
	}
	ticket, _ := wire.ParseTicket(os.Getenv("CG_TICKET"))
	if ticket == "" || i.node == "" {
		return nil, errors.New("--node and CG_TICKET are needed")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"node": i.node, "mode": i.mode})
	client := &wire.Client{HTTP: stack.APIClient(), UserAgent: stack.UserAgent}
	status, answer, err := client.Ask(ctx, ticket, targets.PathVPNProbe, body)
	defer clear(answer)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("Hub gave no key: %d", status)
	}
	return awg.ParseGrant(answer)
}
