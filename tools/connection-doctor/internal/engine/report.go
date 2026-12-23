package engine

import (
	"runtime"
	"slices"
	"strings"
	"time"

	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// Report is what a suite hands over for delivery.
type Report struct {
	Suite, Preset, Trigger, EpisodeID, Phase string
	StartedAt, EndedAt                       time.Time
	Clock                                    Clock
	App                                      wire.App
	Done                                     []Done
	Verdicts                                 []Verdict
	Snapshots                                []wire.Snapshot
	Diffs                                    []wire.Diff
	Events                                   []Event
	// Local lines are shown in the journal and never leave the computer.
	Local []string
}

type Event struct {
	At   time.Time
	Kind string
	Text string
}

// Clock knows how far the local clock is from the server.
type Clock struct {
	Known  bool
	Offset time.Duration
	Gap    bool // the computer slept during the measurement
}

const skewLimit = 30 * time.Second

func (c Clock) wire(at time.Time) wire.Clock {
	_, zone := at.Zone()
	out := wire.Clock{Status: wire.ClockUnknown, UTCOffsetMin: zone / 60}
	if c.Known {
		ms := c.Offset.Milliseconds()
		out.Status, out.OffsetMs = wire.ClockOK, &ms
		if c.Offset.Abs() > skewLimit {
			out.Status = wire.ClockSkew
		}
	}
	if c.Gap {
		out.Status = wire.ClockGap
	}
	return out
}

var systemNames = map[string]string{"windows": "Windows ", "macos": "macOS ", "linux": "Linux "}

func AppInfo(version, ui string, sys platform.Info) wire.App {
	return wire.App{Name: "ChatGoose Doctor", Version: version, UI: ui, Platform: sys.Platform, OS: strings.TrimSpace(systemNames[sys.Platform] + sys.OS), Arch: runtime.GOARCH}
}

// Envelope lays the report out in the wire format.
func (r *Report) Envelope() *wire.Envelope {
	env := &wire.Envelope{
		SchemaVersion: wire.SchemaVersion, Suite: r.Suite, Preset: r.Preset, Trigger: r.Trigger,
		Run: wire.Run{EpisodeID: r.EpisodeID, Phase: r.Phase, StartedAt: wire.Stamp(r.StartedAt)},
		App: r.App, Clock: r.Clock.wire(r.StartedAt),
		Snapshots: r.Snapshots, Diffs: r.Diffs,
	}
	if !r.EndedAt.IsZero() {
		// Duration comes from the monotonic clock: a time change cannot make it negative.
		end := wire.Stamp(r.StartedAt.Add(max(0, r.EndedAt.Sub(r.StartedAt))))
		env.Run.EndedAt = &end
	}
	for _, d := range r.Done {
		rows := d.Result.Parts
		if len(rows) == 0 {
			rows = []Result{d.Result}
		}
		for _, row := range rows {
			env.Checks = append(env.Checks, wireCheck(d, row))
		}
	}
	for _, v := range r.Verdicts {
		v.Checks = slices.DeleteFunc(slices.Clone(v.Checks), func(typ string) bool {
			return !slices.ContainsFunc(env.Checks, func(c wire.Check) bool { return c.Type == typ })
		})
		env.Verdicts = append(env.Verdicts, v)
	}
	for _, e := range r.Events {
		env.Events = append(env.Events, wire.Event{At: wire.Stamp(e.At), Type: e.Kind, Text: e.Text, Tone: eventTones[e.Kind]})
	}
	return env
}

// eventTones colours the timeline; everything else stays neutral.
var eventTones = map[string]string{
	"probe_fail": wire.ToneBad, "previews_broken": wire.ToneBad, "hub_lost": wire.ToneBad,
	"recovered": wire.ToneGood, "previews_ok": wire.ToneGood, "sleep_gap": wire.ToneWarn, "fault_now": wire.ToneWarn, "previews_path_gone": wire.ToneWarn,
}

func wireCheck(d Done, row Result) wire.Check {
	c := wire.Check{
		Type: d.Spec.Type, V: max(1, d.Spec.V), Group: d.Spec.Group, Title: d.Spec.Title,
		Status: row.Status, Summary: row.Summary, StartedAt: wire.Stamp(d.StartedAt), Ms: d.Took.Milliseconds(), Fields: row.Fields,
	}
	id := row.Target
	if id == "" && len(d.Spec.Targets) == 1 {
		id = d.Spec.Targets[0]
	}
	if id != "" {
		host := targets.Get(id).Host
		c.Target = &host
	}
	if d.Snapshot != "" {
		c.Snapshot = &d.Snapshot
	}
	if e := row.Err; e != nil {
		c.Error = &wire.CheckError{Code: e.Class, Message: stageWords[e.Stage]}
		c.Fields = append(slices.Clip(c.Fields), Text("stage", "Шаг", e.Stage))
		if e.Code != "" {
			c.Fields = append(c.Fields, Text("outcome", "Итог", e.Code))
		}
	}
	return c
}

var stageWords = map[string]string{
	netx.StageDNS: "Поиск адреса", netx.StageConnect: "Соединение", netx.StageTLS: "Начало TLS",
	netx.StageHeaders: "Ожидание ответа", netx.StageBody: "Загрузка", "run": "Сама проверка",
}

// Lines renders the outcome for the plain window and the terminal. Failed rows
// are listed only under a bad verdict: next to a good one they are noise.
func (r *Report) Lines() []string {
	var out []string
	for i, v := range r.Verdicts {
		mark := Mark(v.Status)
		if i > 0 && v.Status == wire.StatusOK {
			mark = "·"
		}
		out = append(out, mark+" "+v.Title)
		if v.Detail != "" {
			out = append(out, "    "+v.Detail)
		}
	}
	if len(r.Verdicts) > 0 && r.Verdicts[0].Status == wire.StatusOK {
		return out
	}
	for _, d := range r.Done {
		rows := d.Result.Parts
		if len(rows) == 0 {
			rows = []Result{d.Result}
		}
		for _, row := range rows {
			if row.Status == wire.StatusFail || row.Status == wire.StatusWarn {
				out = append(out, "    "+strings.TrimSpace(d.Spec.Title+": "+row.Summary))
			}
		}
	}
	return out
}

// Mark is the sign in front of a line.
func Mark(status string) string {
	switch status {
	case wire.StatusOK:
		return "✓"
	case wire.StatusFail:
		return "✗"
	case wire.StatusWarn:
		return "!"
	}
	return "?"
}
