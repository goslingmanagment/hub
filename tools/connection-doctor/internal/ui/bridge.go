//go:build !nowebview

package ui

import (
	"context"
	"time"

	"connection-doctor/internal/app"
	"connection-doctor/internal/checks/abdiff"
)

// Bridge is everything the page in the window can ask for. Its exported methods
// are callable from JavaScript, so none of them takes an address, a path or a
// file name, and none gives out the ticket.
type Bridge struct {
	app   *app.App
	shell shell
	dirty chan struct{}
}

// shell is what the system does for the page.
type shell interface {
	Copy(text string) bool
	Clipboard() string
	// Save asks where to put the file; saved is false when the person changed their mind.
	Save(name string, body []byte) (saved bool, err error)
	Open(url string) error
}

// State is the page: words come ready from Go, the page only lays them out.
type State struct {
	Version      string   `json:"version"`
	Subject      string   `json:"subject"`
	Preset       string   `json:"preset"`
	Ticket       string   `json:"ticket"` // only the beginning of the code
	AsksForCode  bool     `json:"asksForCode"`
	Status       string   `json:"status"`
	Tone         string   `json:"tone"` // idle | work | ok | fail
	Busy         bool     `json:"busy"`
	Step         int      `json:"step"`     // of the VPN comparison, 0 when there is none
	StepWait     bool     `json:"stepWait"` // it waits for the VPN, the button takes the second step
	WizardButton string   `json:"wizardButton"`
	Extras       []Choice `json:"extras"`
	Delivery     string   `json:"delivery"`
	Journal      []Entry  `json:"journal"` // the newest first
	Report       int      `json:"report"`  // number of the last report, 0 before the first one
	Update       string   `json:"update"`  // offers a newer version, or is empty
}

type Choice struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Ask     string `json:"ask"`
	Enabled bool   `json:"enabled"`
}

type Entry struct {
	At    string   `json:"at"`
	Lines []string `json:"lines"`
}

// Report is the last report, byte for byte as it is sent.
type Report struct {
	Number int    `json:"number"`
	Source string `json:"source"`
}

func newBridge(a *app.App, s shell) *Bridge {
	b := &Bridge{app: a, shell: s, dirty: make(chan struct{}, 1)}
	a.Changed = func() {
		select {
		case b.dirty <- struct{}{}:
		default:
		}
	}
	return b
}

// watch turns a burst of changes into one call of changed.
func (b *Bridge) watch(ctx context.Context, changed func()) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-b.dirty:
			changed()
			time.Sleep(50 * time.Millisecond)
		}
	}
}

func (b *Bridge) State() State {
	v := b.app.View()
	s := State{
		Version: v.Version, Subject: v.Subject, Preset: v.PresetTitle(), Ticket: v.Ticket, AsksForCode: v.AsksForCode(),
		Status: v.Status(time.Now()), Tone: tone(v), Busy: v.Busy != "", WizardButton: v.WizardButton(),
		Delivery: v.DeliveryLine(), Report: v.Reports, Update: v.UpdateLine(),
		Extras: []Choice{}, Journal: []Entry{},
	}
	switch v.Wizard {
	case abdiff.StageBefore, abdiff.StageProbe:
		s.Step = 1
	case abdiff.StageWait, abdiff.StageRemind:
		s.Step, s.StepWait = 1, true
	case abdiff.StageAfter, abdiff.StagePost:
		s.Step = 2
	}
	for _, e := range b.app.Extras() {
		s.Extras = append(s.Extras, Choice{ID: e.ID, Title: e.Title, Ask: e.Ask, Enabled: e.Enabled})
	}
	for i := len(v.Lines) - 1; i >= 0; i-- {
		s.Journal = append(s.Journal, Entry{At: v.Lines[i].At.Format("15:04"), Lines: v.Lines[i].Text})
	}
	return s
}

func tone(v app.View) string {
	switch {
	case !v.Watch.Outage.IsZero():
		return "fail"
	case v.Busy != "":
		return "work"
	case !v.Watch.Since.IsZero():
		return "ok"
	}
	return "idle"
}

func (b *Bridge) Report() Report {
	v := b.app.View()
	return Report{Number: v.Reports, Source: string(v.JSON)}
}

func (b *Bridge) Check()      { b.app.CheckNow() }
func (b *Bridge) Fault()      { b.app.FaultNow() }
func (b *Bridge) CompareVPN() { b.app.CompareVPN() }

// RunExtra starts a check from the menu. A check with a question starts only when
// the page says it was answered with yes; otherwise the question comes back.
func (b *Bridge) RunExtra(id string, agreed bool) string {
	for _, e := range b.app.Extras() {
		if e.ID == id && e.Ask != "" && !agreed {
			return e.Ask
		}
	}
	b.app.RunExtra(id)
	return ""
}

// UseCode takes a code or a whole link and returns what is wrong with it.
func (b *Bridge) UseCode(text string) string {
	if !b.app.UseTicket(text) {
		return app.BadTicket
	}
	return ""
}

// PasteCode does the same with the clipboard. The page never sees its contents.
func (b *Bridge) PasteCode() string { return b.UseCode(b.shell.Clipboard()) }

// Copy and Save return the words to show, empty when there is nothing to say.
func (b *Bridge) Copy() string {
	if b.shell.Copy(string(b.app.View().JSON)) {
		return app.Copied
	}
	return app.CopyFailed
}

func (b *Bridge) Save() string {
	switch saved, err := b.shell.Save(app.FileName(time.Now()), b.app.View().JSON); {
	case err != nil:
		return app.SaveFailed
	case saved:
		return app.Saved
	}
	return ""
}

// OpenUpdate shows the download page in the browser of the system.
func (b *Bridge) OpenUpdate() string {
	if u := b.app.View().UpdateURL; u == "" || b.shell.Open(u) != nil {
		return app.OpenFailed
	}
	return ""
}
