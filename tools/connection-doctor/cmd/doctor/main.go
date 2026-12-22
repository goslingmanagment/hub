// ChatGoose Doctor checks the way from this computer to Hub and to ChatSpace
// previews. It works while its window is open and leaves no services behind.
package main

import (
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"connection-doctor/internal/app"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/ui"
	"connection-doctor/internal/wire"
)

// Set by the release build: -ldflags "-X main.version=… -X main.edgeIPv4=…".
var (
	version  = "0.0.0-dev"
	edgeIPv4 = targets.DefaultEdgeIPv4
)

// special is a mode of a test build that takes over when its flag is given. It
// stays nil in everything that people download: see isolation.go.
var special struct {
	flags func(*flag.FlagSet)
	run   func() (code int, taken bool)
}

type options struct {
	headless bool
	suites   []string
	preset   string
	json     string
	watch    time.Duration
}

func parseArgs() (options, error) {
	var (
		o              options
		suites, preset string
	)
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.BoolVar(&o.headless, "headless", false, "run without a window and exit")
	fs.StringVar(&suites, "suite", "network,previews", "comma-separated: "+app.Suites())
	fs.StringVar(&preset, "preset", "", "run the suites of a link instead: "+strings.Join(wire.Presets(), ", "))
	fs.StringVar(&o.json, "json", "", "write the report here; - means standard output")
	fs.DurationVar(&o.watch, "watch", 10*time.Minute, "how long --suite session keeps watching")
	if special.flags != nil {
		special.flags(fs)
	}
	if err := fs.Parse(os.Args[1:]); err != nil {
		return o, err
	}
	if preset != "" {
		list, ok := app.PresetSuites(preset)
		if !ok {
			return o, fmt.Errorf("unknown preset %q", preset)
		}
		o.preset, suites = preset, strings.Join(list, ",")
	}
	for s := range strings.SplitSeq(suites, ",") {
		if s = strings.TrimSpace(s); !app.KnownSuite(s) {
			return o, fmt.Errorf("unknown suite %q", s)
		}
		o.suites = append(o.suites, s)
	}
	return o, nil
}

// config reads the ticket from the file name; headless runs take it from CG_TICKET.
func config(o options) app.Config {
	c := app.Config{Version: version, Edge: edgeIPv4, Platform: platform.New()}
	c.Ticket, c.Preset = wire.TicketFromArgv0(os.Args[0])
	if o.headless {
		if t, p := wire.ParseTicket(os.Getenv("CG_TICKET")); t != "" {
			c.Ticket, c.Preset = t, p
		}
	}
	if o.preset != "" {
		c.Preset = o.preset
	}
	return c
}

func main() {
	o, err := parseArgs()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	if special.run != nil {
		if code, taken := special.run(); taken {
			os.Exit(code)
		}
	}
	c := config(o)
	if o.headless {
		os.Exit(ui.Headless(c, o.suites, o.json, o.watch))
	}
	os.Exit(window(c))
}
