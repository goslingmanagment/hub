// Package wire holds the report envelope, its sanitiser, the ticket, the plain
// file queue and delivery to Hub.
package wire

import (
	"crypto/rand"
	"fmt"
	"time"
)

const (
	SchemaVersion = 1
	MaxWireBytes  = 256 << 10

	PhaseOpen   = "open"
	PhaseClosed = "closed"
	PhaseManual = "manual"

	StatusOK      = "ok"
	StatusWarn    = "warn"
	StatusFail    = "fail"
	StatusSkip    = "skip"
	StatusUnknown = "unknown"
	StatusInfo    = "info"

	TriggerAuto   = "auto"
	TriggerButton = "button"
	TriggerPreset = "preset"
	TriggerFault  = "fault_now"

	ClockOK      = "ok"
	ClockGap     = "gap"
	ClockSkew    = "skew"
	ClockUnknown = "unknown"
)

// Envelope is report schema 1, shared with ChatGoose: connectivityReportV1Schema in
// packages/contracts/src/routes-connectivity.ts of Hub. Hub validates it strictly:
// unknown keys are rejected, unknown check types and verdict codes are accepted.
type Envelope struct {
	SchemaVersion int        `json:"schemaVersion"`
	Suite         string     `json:"suite"`
	Preset        string     `json:"preset"`
	Trigger       string     `json:"trigger"`
	Run           Run        `json:"run"`
	App           App        `json:"app"`
	Clock         Clock      `json:"clock"`
	Verdicts      []Verdict  `json:"verdicts"`
	Checks        []Check    `json:"checks"`
	Snapshots     []Snapshot `json:"snapshots"`
	Diffs         []Diff     `json:"diffs"`
	Events        []Event    `json:"events"`
	Truncated     bool       `json:"truncated"`
}

type Run struct {
	EpisodeID string  `json:"episodeId"`
	Phase     string  `json:"phase"`
	StartedAt string  `json:"startedAt"`
	EndedAt   *string `json:"endedAt"`
}

type App struct {
	Name     string `json:"name"`
	Version  string `json:"version"`
	UI       string `json:"ui"`
	Platform string `json:"platform"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
}

type Clock struct {
	Status       string `json:"status"`
	OffsetMs     *int64 `json:"offsetMs"`
	UTCOffsetMin int    `json:"utcOffsetMin"`
}

type Verdict struct {
	Code   string `json:"code"`
	Status string `json:"status"`
	Title  string `json:"title"`
	Detail string `json:"detail"`
	// Checks are the types of the checks the verdict follows from.
	Checks []string `json:"checks"`
}

type Check struct {
	Type      string      `json:"type"`
	V         int         `json:"v"`
	Group     string      `json:"group"`
	Title     string      `json:"title"`
	Target    *string     `json:"target"` // host name
	Snapshot  *string     `json:"snapshot"`
	Status    string      `json:"status"`
	Summary   string      `json:"summary"`
	StartedAt string      `json:"startedAt"`
	Ms        int64       `json:"ms"`
	Fields    []Field     `json:"fields"`
	Error     *CheckError `json:"error"`
}

// Field is a labelled value: a string, a number, a bool or a list of strings.
type Field struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Value any    `json:"value"`
	Tone  string `json:"tone"`
}

type CheckError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type Snapshot struct {
	ID      string  `json:"id"`
	Label   string  `json:"label"`
	TakenAt string  `json:"takenAt"`
	Fields  []Field `json:"fields"`
}

type Diff struct {
	From    string   `json:"from"`
	To      string   `json:"to"`
	Changes []Change `json:"changes"`
}

type Change struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Before string `json:"before"`
	After  string `json:"after"`
	Tone   string `json:"tone"`
}

type Event struct {
	At   string `json:"at"`
	Type string `json:"type"`
	Text string `json:"text"`
	Tone string `json:"tone"`
}

const (
	ToneNeutral = "neutral"
	ToneGood    = "good"
	ToneWarn    = "warn"
	ToneBad     = "bad"
)

// Stamp formats a time the way the schema expects it: UTC with milliseconds.
func Stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// NewEpisodeID returns a random UUID v4.
func NewEpisodeID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// Worst returns the most serious verdict status.
func Worst(vs []Verdict) string {
	rank := map[string]int{StatusOK: 0, StatusUnknown: 1, StatusWarn: 2, StatusFail: 3}
	out := StatusOK
	for _, v := range vs {
		if rank[v.Status] > rank[out] {
			out = v.Status
		}
	}
	return out
}
