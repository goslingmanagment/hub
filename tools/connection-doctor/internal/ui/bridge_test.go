//go:build !nowebview

package ui

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"connection-doctor/internal/app"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

type fakeShell struct {
	clipboard string
	file      []byte
}

func (s *fakeShell) Copy(text string) bool { s.clipboard = text; return true }
func (s *fakeShell) Clipboard() string     { return s.clipboard }
func (s *fakeShell) Save(_ string, b []byte) (bool, error) {
	s.file = b
	return true, nil
}
func (s *fakeShell) Open(string) error { return nil }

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

// The next report comes between a look at the screen and a click on "copy".
func TestCopyAndSaveTakeTheChosenReport(t *testing.T) {
	b, s := newTestBridge(t)
	publish := func(suite, phase string) []byte {
		return b.app.Publish(engine.Report{Suite: suite, Trigger: wire.TriggerAuto, EpisodeID: wire.NewEpisodeID(), Phase: phase, StartedAt: time.Now(),
			Verdicts: []engine.Verdict{engine.NewVerdict("x_"+suite, wire.StatusOK, suite, "")}})
	}
	first := publish("previews", wire.PhaseOpen)
	onScreen := b.State().Reports[0]
	second := publish("network", wire.PhaseManual)
	list := b.State().Reports
	if len(list) != 2 || list[1] != onScreen {
		t.Fatalf("%+v", list)
	}
	for id, want := range map[string][]byte{list[0].ID: second, list[1].ID: first} {
		if b.CopyJSON(id) != app.Copied || b.SaveJSON(id) != app.Saved || s.clipboard != string(want) || !bytes.Equal(s.file, want) || b.Report(id).Source != string(want) {
			t.Errorf("%s: other bytes", id)
		}
	}
	if list[1].SHA256 != wire.SHA256(first) || list[0].SHA256 != wire.SHA256(second) {
		t.Error("the hash on the screen is not that of the bytes")
	}
	s.clipboard = ""
	if b.CopyJSON("gone") != app.NoReport || b.SaveJSON("gone") != app.NoReport || s.clipboard != "" || b.Report("gone").Source != "" {
		t.Error("another report instead of the missing one")
	}
}
