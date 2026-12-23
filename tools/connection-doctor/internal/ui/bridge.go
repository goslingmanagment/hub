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
	Fault        bool     `json:"fault"`    // "it hangs now" is being recorded; it works beside a busy window
	Step         int      `json:"step"`     // of the VPN comparison, 0 when there is none
	StepWait     bool     `json:"stepWait"` // it waits for the VPN, the button takes the second step
	WizardButton string   `json:"wizardButton"`
	TunnelButton string   `json:"tunnelButton"` // the comparison offers to try our VPN; the other button skips it
	Extras       []Choice `json:"extras"`
	Delivery     string   `json:"delivery"`
	Journal      []Entry  `json:"journal"` // the newest first
	Reports      []Ready  `json:"reports"` // of this window, the newest first
	Update       string   `json:"update"`  // offers a newer version, or is empty
}

// Ready is a line of the list of reports.
type Ready struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Where  string `json:"where"` // what became of it
	SHA256 string `json:"sha256"`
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

// Report is one report, byte for byte as it is sent. Source is empty when the list
// does not hold it any more.
type Report struct {
	ID     string `json:"id"`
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
		Status: v.Status(time.Now()), Tone: tone(v), Busy: v.Busy != "", Fault: v.Fault, WizardButton: v.WizardButton(), TunnelButton: v.TunnelButton(),
		Delivery: v.DeliveryLine(), Update: v.UpdateLine(),
		Extras: []Choice{}, Journal: []Entry{}, Reports: []Ready{},
	}
	switch v.Wizard {
	case abdiff.StageBefore, abdiff.StageOffer, abdiff.StageProbe:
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
	for i := len(v.Reports) - 1; i >= 0; i-- {
		k := v.Reports[i]
		s.Reports = append(s.Reports, Ready{ID: k.ID, Title: k.Title(), Where: k.Where(), SHA256: k.SHA256})
	}
	return s
}

func tone(v app.View) string {
	switch {
	case !v.Watch.Outage.IsZero():
		return "fail"
	case v.Busy != "", v.Fault:
		return "work"
	case !v.Watch.Since.IsZero():
		return "ok"
	}
	return "idle"
}

// Report, CopyJSON and SaveJSON take the ID of a line of the list: the next report may
// come between a look at the screen and a click.
func (b *Bridge) Report(id string) Report {
	k, _ := b.app.View().Report(id)
	return Report{ID: id, Source: string(k.JSON)}
}

func (b *Bridge) Check()      { b.app.CheckNow() }
func (b *Bridge) Fault()      { b.app.FaultNow() }
func (b *Bridge) CompareVPN() { b.app.CompareVPN() }
func (b *Bridge) TryTunnel()  { b.app.TryTunnel() }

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

// CopyJSON and SaveJSON return the words to show, empty when there is nothing to say.
func (b *Bridge) CopyJSON(id string) string {
	k, ok := b.app.View().Report(id)
	switch {
	case !ok:
		return app.NoReport
	case b.shell.Copy(string(k.JSON)):
		return app.Copied
	}
	return app.CopyFailed
}

func (b *Bridge) SaveJSON(id string) string {
	k, ok := b.app.View().Report(id)
	if !ok {
		return app.NoReport
	}
	switch saved, err := b.shell.Save(k.FileName(), k.JSON); {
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
