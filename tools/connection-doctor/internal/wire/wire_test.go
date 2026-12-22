package wire

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const ticket = "CGD-A1B2-C3D4-E5F6"

func sample() *Envelope {
	end := Stamp(time.Date(2026, 12, 22, 18, 0, 5, 0, time.UTC))
	return &Envelope{
		SchemaVersion: 1, Suite: "network", Preset: "outage", Trigger: TriggerButton,
		Run:      Run{EpisodeID: NewEpisodeID(), Phase: PhaseManual, StartedAt: Stamp(time.Date(2026, 12, 22, 18, 0, 0, 0, time.UTC)), EndedAt: &end},
		App:      App{Name: "doctor", Version: "0.1.0", UI: "win32", Platform: "windows", OS: "10.0.26300", Arch: "amd64"},
		Clock:    Clock{Status: ClockUnknown},
		Verdicts: []Verdict{{Code: "healthy", Status: StatusOK, Title: "Связь есть"}},
		Checks:   []Check{{Type: "net.http", V: 1, Group: "network", Status: StatusOK, StartedAt: end, Fields: []Field{{Key: "bytes", Label: "Дошло", Kind: "bytes", Value: 5}}}},
	}
}

func TestParseTicket(t *testing.T) {
	for in, want := range map[string][2]string{
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6.exe":                             {ticket, ""},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-outage.exe":                      {ticket, "outage"},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-outage(1).exe":                   {ticket, "outage"},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-vpn (2).exe":                     {ticket, "vpn"},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6 (1).exe":                         {ticket, ""},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-Копия.exe":                       {ticket, ""},
		"ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-reboot.exe":                      {ticket, ""},
		"https://diag.gosling-agency.com/d/#CGD-A1B2-C3D4-E5F6&suite=chatter": {ticket, "chatter"},
		"https://diag.gosling-agency.com/d/#CGD-A1B2-C3D4-E5F6&suite=evil":    {ticket, ""},
		"  cgd-a1b2-c3d4-e5f6\r\n":                                            {ticket, ""},
		"CGD-A1B2-C3D4-E5F67":                                                 {"", ""},
		"CGD-A1B2-C3D4":                                                       {"", ""},
		"doctor.exe":                                                          {"", ""},
	} {
		if tk, p := ParseTicket(in); tk != want[0] || p != want[1] {
			t.Errorf("%q: %q %q, want %q", in, tk, p, want)
		}
	}
	if tk, _ := TicketFromArgv0(`C:\Users\CGD-A1B2-C3D4-E5F6\doctor.exe`); tk != "" {
		t.Error("a folder name must not supply a ticket")
	}
	if tk, p := TicketFromArgv0(`C:\Users\me\Downloads\ChatGoose-Doctor-CGD-A1B2-C3D4-E5F6-outage (1).exe`); tk != ticket || p != "outage" {
		t.Errorf("windows path: %q %q", tk, p)
	}
	if h := TicketHash(ticket); len(h) != 64 || strings.Contains(h, "A1B2") {
		t.Errorf("hash %q", h)
	}
}

func TestCleanText(t *testing.T) {
	key := strings.Repeat("Ab3/", 10) + "Ab3="
	for in, want := range map[string]string{
		"a\u0000b\x07c\u202Ed\u2066e\ufeff":             "abcde",
		"line\r\nbreak":                                 "line  break",
		"code " + ticket + " end":                       "code скрыто end",
		"x_" + strings.ToLower(ticket) + "_1":           "x_скрыто_1",
		"Authorization: DiagTicket abc-def":             "Authorization: скрыто",
		"key " + key:                                    "key скрыто",
		"https://pw365.ompcdn.com/cdn/v1/a?exp=1&sig=2": "скрыто",
		"img.ompcdn.com/x.jpg":                          "скрыто",
		"pw365.ompcdn.com":                              "pw365.ompcdn.com",
		"https://example.com/a?sig=abc&b=1":             "https://example.com/aскрыто&b=1",
		"CG-GATE-CHAT-LOADING":                          "CG-GATE-CHAT-LOADING",
		string([]byte{'o', 0xff, 'k'}):                  "ok",
	} {
		if got := CleanText(in, 200); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
	// A clipped text must not end with half a secret, and emoji count as two units.
	if got := CleanText(strings.Repeat("x", 190)+" "+ticket, 200); strings.Contains(got, "CGD") {
		t.Error(got)
	}
	if got := CleanText(strings.Repeat("🙂", 200), 80); utf16Len(got) > 80 || !strings.HasSuffix(got, "…") {
		t.Errorf("%d units", utf16Len(got))
	}
}

func TestSanitizeAndValidate(t *testing.T) {
	env := sample()
	env.Checks[0].Summary = "ответ на https://pw365.ompcdn.com/a?sig=1"
	env.Checks[0].Fields = append(env.Checks[0].Fields,
		Field{Key: "nan", Kind: "number", Value: math.NaN()}, Field{Key: "huge", Kind: "number", Value: 1e13}, Field{Key: "key", Kind: "text", Value: ticket})
	body, err := SanitizeAndValidate(env)
	if err != nil {
		t.Fatal(err)
	}
	if HasSecret(string(body)) || !bytes.Contains(body, []byte("\r\n")) || bytes.Contains(bytes.ReplaceAll(body, []byte("\r\n"), nil), []byte("\n")) {
		t.Errorf("body: %s", body)
	}
	var back Envelope
	if err := json.Unmarshal(body, &back); err != nil {
		t.Fatal(err)
	}
	if n := len(back.Checks[0].Fields); n != 2 {
		t.Errorf("%d fields left, want the good number and the hidden key", n)
	}
	for name, spoil := range map[string]func(*Envelope){
		"suite":              func(e *Envelope) { e.Suite = "Bad Suite" },
		"preset":             func(e *Envelope) { e.Preset = "evil" },
		"phase":              func(e *Envelope) { e.Run.Phase = "later" },
		"no verdict":         func(e *Envelope) { e.Verdicts = nil },
		"closed without end": func(e *Envelope) { e.Run.Phase, e.Run.EndedAt = PhaseClosed, nil },
		"end before start":   func(e *Envelope) { s := "2020-01-01T00:00:00.000Z"; e.Run.EndedAt = &s },
		"check type":         func(e *Envelope) { e.Checks[0].Type = "Net HTTP" },
	} {
		e := sample()
		spoil(e)
		if _, err := SanitizeAndValidate(e); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestFitKeepsWhatMatters(t *testing.T) {
	env := sample()
	env.Checks = nil
	big := strings.Repeat("ж", 200)
	fields := func() []Field {
		var f []Field
		for i := range 24 {
			f = append(f, Field{Key: fmt.Sprintf("k%d", i), Label: big, Kind: "text", Value: big})
		}
		return f
	}
	at := env.Run.StartedAt
	for i := range 150 {
		c := Check{Type: "net.tcp", V: 1, Group: "network", Status: StatusOK, StartedAt: at, Fields: fields()}
		switch {
		case i < 3:
			c.Type, c.Status = "net.http", StatusFail
		case i < 6:
			c.Type = "prev.eof"
		}
		env.Checks = append(env.Checks, c)
	}
	for i := range 2000 {
		env.Events = append(env.Events, Event{At: at, Type: "probe_fail", Text: fmt.Sprintf("%d %s", i, big)})
	}
	body, err := SanitizeAndValidate(env)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) > MaxWireBytes || !env.Truncated {
		t.Errorf("%d bytes, truncated %v", len(body), env.Truncated)
	}
	for _, c := range env.Checks {
		if (c.Status == StatusFail || c.Type == "prev.eof") && len(c.Fields) != 24 {
			t.Errorf("%s %s lost its fields", c.Type, c.Status)
		}
	}
	first, last := env.Events[0].Text, env.Events[len(env.Events)-1].Text
	if !strings.HasPrefix(first, "0 ") || !strings.HasPrefix(last, "1999 ") {
		t.Errorf("the timeline lost an end: %.8q %.8q", first, last)
	}
	if !strings.Contains(string(body), `"truncated"`) {
		t.Error("no mark where events were dropped")
	}
}

func TestOutbox(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "pending")
	box := NewOutbox(dir)
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	box.now = func() time.Time { return now }
	mine, other := TicketHash(ticket), TicketHash("CGD-A1B2-XXXX-YYYY") // same visible beginning
	put := func(hash string, size int) *Envelope {
		t.Helper()
		env := sample()
		if err := box.Put(hash, env, bytes.Repeat([]byte("."), size)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
		return env
	}
	first := put(mine, 100)
	put(other, 100)
	got := box.Pending(mine)
	if len(got) != 1 || got[0].EpisodeID != first.Run.EpisodeID || len(box.Pending(other)) != 1 {
		t.Fatalf("pending: %+v", got)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*"))
	for _, f := range files {
		b, _ := os.ReadFile(f)
		st, _ := os.Stat(f)
		if bytes.Contains(b, []byte("CGD-")) || st.Mode().Perm() != 0o600 {
			t.Errorf("%s: mode %v, content %s", f, st.Mode(), b)
		}
	}
	if err := box.Put(mine, sample(), []byte("DiagTicket "+ticket)); err == nil {
		t.Error("a ticket got to the disk")
	}
	for range 25 {
		put(mine, 100)
	}
	if n := len(box.Pending(mine)); n != outboxMaxEntries {
		t.Errorf("%d entries", n)
	}
	for range 10 {
		put(mine, 300<<10)
	}
	if n := len(box.Pending(mine)); n != 6 {
		t.Errorf("%d big entries within 2 MiB", n)
	}
	now = now.Add(24*time.Hour + time.Minute)
	if n := len(box.Pending(mine)); n != 0 {
		t.Errorf("%d expired entries", n)
	}
	if files, _ := os.ReadDir(dir); len(files) != 0 {
		t.Errorf("%d files left", len(files))
	}
}
