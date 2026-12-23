// Package ui holds the ways to show Doctor: the window on Wails with the page from
// ../../ui, the plain Win32 window for when there is no web view, and a run without
// any window.
package ui

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"time"

	"connection-doctor/internal/app"
	"connection-doctor/internal/wire"
)

// Headless runs the suites, prints the verdicts and writes the report: one
// object for a single report, an array for several. With a ticket the reports
// also go to Hub.
func Headless(c app.Config, suites []string, path string, watch time.Duration) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	c.UI = "headless"
	a := app.New(c)
	send, cancel := context.WithCancel(ctx)
	defer func() { cancel(); a.Wait() }()
	a.Start(send, false)

	reports := a.Headless(ctx, suites, watch)
	if len(reports) == 0 {
		fmt.Fprintln(os.Stderr, "no report")
		return 1
	}
	out := reports[0]
	if len(reports) > 1 {
		out = append(append([]byte("["), bytes.Join(reports, []byte(",\r\n"))...), ']')
	}
	text := strings.ReplaceAll(a.View().Journal(), "\r\n", "\n")
	switch path {
	case "":
		fmt.Println(text)
	case "-":
		os.Stdout.Write(append(out, '\n'))
	default:
		fmt.Println(text)
		if err := os.WriteFile(path, out, 0o600); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	if c.Ticket != "" && !delivered(ctx, a) {
		fmt.Fprintln(os.Stderr, a.View().DeliveryLine())
		return 3
	}
	return 0
}

// delivered waits up to half a minute for the queue to empty.
func delivered(ctx context.Context, a *app.App) bool {
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end) && ctx.Err() == nil; time.Sleep(200 * time.Millisecond) {
		if d := a.View().Delivery; d.State == wire.DeliveryRevoked || d.State == wire.DeliverySpent || d.Rejected > 0 {
			return false
		}
		if !a.Unsent() {
			return true
		}
	}
	return false
}
