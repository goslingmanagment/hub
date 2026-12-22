//go:build !nowebview

package ui

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"connection-doctor/internal/app"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/testbed"
)

type fakeShell struct{ clipboard string }

func (s *fakeShell) Copy(text string) bool             { s.clipboard = text; return true }
func (s *fakeShell) Clipboard() string                 { return s.clipboard }
func (s *fakeShell) Save(string, []byte) (bool, error) { return true, nil }
func (s *fakeShell) Open(string) error                 { return nil }

func newTestBridge(t *testing.T) (*Bridge, *fakeShell) {
	a := app.New(app.Config{Version: "1.0.0", UI: "wails", Net: testbed.New(t, nil).Stack(), Platform: &platform.Fake{Sys: platform.Info{Platform: "windows"}, Dir: t.TempDir()}})
	s := &fakeShell{}
	b := newBridge(a, s)
	ctx, cancel := context.WithCancel(context.Background())
	a.Start(ctx, false)
	t.Cleanup(func() { cancel(); a.Wait() })
	return b, s
}

// The page is only a page: a check with a question must not start on its word
// that there was no question.
func TestNothingStartsBeforeYes(t *testing.T) {
	b, _ := newTestBridge(t)
	asked := 0
	for _, e := range b.State().Extras {
		if e.Ask == "" {
			continue
		}
		asked++
		if q := b.RunExtra(e.ID, false); q != e.Ask || b.State().Busy {
			t.Errorf("%s: answered %q, busy %v", e.ID, q, b.State().Busy)
		}
	}
	if asked == 0 {
		t.Fatal("no check asks anything")
	}
	if q := b.RunExtra(app.SuiteStreamLong, true); q != "" || !b.State().Busy {
		t.Errorf("after yes: %q, busy %v", q, b.State().Busy)
	}
}

func TestPageNeverGetsTheCode(t *testing.T) {
	const code = "CGD-A1B2-C3D4-E5F6"
	b, s := newTestBridge(t)
	s.clipboard = "hello"
	if b.PasteCode() == "" {
		t.Error("took a clipboard without a code")
	}
	s.clipboard = "https://diag.gosling-agency.com/d/#" + code + "&suite=vpn"
	if problem := b.PasteCode(); problem != "" {
		t.Error(problem)
	}
	state, err := json.Marshal(b.State())
	if err != nil || strings.Contains(string(state), code) || b.State().AsksForCode {
		t.Errorf("%v: %s", err, state)
	}
}
