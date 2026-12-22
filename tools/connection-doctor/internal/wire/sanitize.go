package wire

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const hidden = "скрыто"

// Limits of connectivityReportV1Schema, or tighter. Lengths are UTF-16 units, as in JS.
const (
	maxVerdicts       = 12
	maxVerdictChecks  = 32
	maxChecks         = 160
	maxFields         = 24
	maxSnapshots      = 4
	maxSnapshotFields = 48
	maxChanges        = 200
	maxEvents         = 300
	maxList           = 32
	maxShort          = 24 // app.arch
	maxTitle          = 120
	maxText           = 300
	maxValue          = 200
	maxNumber         = 1e12
	maxOffsetMs       = int64(1e12)
)

var (
	secretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)DiagTicket(?:\s+[A-Za-z0-9-]+)?`),
		// Wider than the \bCGD-…\b pattern of Hub on purpose: no form of a ticket survives.
		regexp.MustCompile(`(?i)CGD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}`),
		regexp.MustCompile(`[A-Za-z0-9+/]{43}=`),
		regexp.MustCompile(`(?i)(?:https?://)?(?:[a-z0-9-]+\.)*ompcdn\.com(?::\d+)?[/?][^\s"'<>]*`),
		regexp.MustCompile(`(?i)[?&](?:sig|exp|signature|policy)=[^&#\s"'<>]*`),
	}

	reSuite   = regexp.MustCompile(`^[a-z][a-z0-9_]{1,31}$`)
	reCode    = regexp.MustCompile(`^[a-z][a-z0-9_]{1,47}$`)
	reType    = regexp.MustCompile(`^[a-z][a-z0-9_.]{1,47}$`)
	reKey     = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)
	reKind    = regexp.MustCompile(`^[a-z][a-z0-9_]{1,23}$`)
	reEpisode = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

	presets       = []string{"outage", "chatter", "onboarding", "contentops", "vpn"}
	triggers      = []string{TriggerAuto, TriggerButton, TriggerPreset, TriggerFault}
	phases        = []string{PhaseOpen, PhaseClosed, PhaseManual}
	clockStatuses = []string{ClockOK, ClockGap, ClockSkew, ClockUnknown}
	platforms     = []string{"windows", "macos", "linux", "other"}
	verdictStatus = []string{StatusOK, StatusWarn, StatusFail, StatusUnknown}
	checkStatus   = []string{StatusOK, StatusWarn, StatusFail, StatusSkip, StatusUnknown, StatusInfo}
	tones         = []string{ToneNeutral, ToneGood, ToneWarn, ToneBad, "muted"}
)

// Presets lists the preset codes a ticket or a link may name.
func Presets() []string { return slices.Clone(presets) }

func KnownPreset(p string) bool { return slices.Contains(presets, p) }

var (
	ErrTooLarge = errors.New("report does not fit the size limit")
	ErrSecret   = errors.New("report still contains a secret")
)

// SanitizeAndValidate cleans env in place, fits it into MaxWireBytes and returns
// the exact bytes that are shown on screen, saved to disk and sent to Hub.
func SanitizeAndValidate(env *Envelope) ([]byte, error) {
	clean(env)
	capCounts(env)
	if err := validate(env); err != nil {
		return nil, err
	}
	body, err := fit(env, MaxWireBytes)
	if err != nil {
		return nil, err
	}
	if HasSecret(string(body)) {
		return nil, ErrSecret
	}
	return body, nil
}

// HasSecret reports whether s contains anything Hub would reject the report for.
func HasSecret(s string) bool {
	return slices.ContainsFunc(secretPatterns, func(re *regexp.Regexp) bool { return re.MatchString(s) })
}

// CleanText drops control and bidirectional characters, hides secrets and clips
// the text. Secrets go first, so a clipped half of one can never remain.
func CleanText(s string, limit int) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == utf8.RuneError:
			return -1
		case r == '\n' || r == '\r' || r == '\t' || r == '\u2028' || r == '\u2029':
			return ' '
		case unicode.IsControl(r), unicode.Is(unicode.Bidi_Control, r), r == '\ufeff':
			return -1
		}
		return r
	}, s)
	for _, re := range secretPatterns {
		s = re.ReplaceAllString(s, hidden)
	}
	return clip(strings.TrimSpace(s), limit)
}

func clip(s string, limit int) string {
	n := 0
	for i, r := range s {
		w := 1
		if r > 0xffff {
			w = 2
		}
		if n+w > limit-1 && utf16Len(s) > limit {
			return s[:i] + "…"
		}
		n += w
	}
	return s
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xffff {
			n++
		}
		n++
	}
	return n
}

func clean(env *Envelope) {
	a := &env.App
	for _, p := range []*string{&a.Name, &a.Version, &a.UI, &a.Platform, &a.OS} {
		*p = CleanText(*p, 40)
	}
	a.Arch = CleanText(a.Arch, maxShort)
	if o := env.Clock.OffsetMs; o != nil && (*o > maxOffsetMs || *o < -maxOffsetMs) {
		env.Clock.OffsetMs = nil
	}
	for i := range env.Verdicts {
		v := &env.Verdicts[i]
		v.Title, v.Detail = CleanText(v.Title, maxTitle), CleanText(v.Detail, maxText)
		v.Checks = orEmpty(v.Checks[:min(len(v.Checks), maxVerdictChecks)])
	}
	for i := range env.Checks {
		c := &env.Checks[i]
		c.Title, c.Summary = CleanText(c.Title, maxTitle), CleanText(c.Summary, maxText)
		c.Fields = cleanFields(c.Fields)
		c.Ms = max(0, c.Ms)
		if c.Error != nil {
			c.Error.Message = CleanText(c.Error.Message, maxText)
		}
	}
	for i := range env.Snapshots {
		s := &env.Snapshots[i]
		s.Label, s.Fields = CleanText(s.Label, maxTitle), cleanFields(s.Fields)
	}
	for i := range env.Diffs {
		d := &env.Diffs[i]
		d.Changes = orEmpty(d.Changes)
		for j := range d.Changes {
			c := &d.Changes[j]
			c.Label = CleanText(c.Label, maxTitle)
			c.Before, c.After = CleanText(c.Before, maxValue), CleanText(c.After, maxValue)
		}
	}
	for i := range env.Events {
		e := &env.Events[i]
		e.Text, e.Tone = CleanText(e.Text, maxText), cmp.Or(e.Tone, ToneNeutral)
	}
	// The schema wants arrays, never null.
	env.Verdicts = orEmpty(env.Verdicts)
	env.Checks = orEmpty(env.Checks)
	env.Snapshots = orEmpty(env.Snapshots)
	env.Diffs = orEmpty(env.Diffs)
	env.Events = orEmpty(env.Events)
}

func orEmpty[T any](in []T) []T {
	if in == nil {
		return []T{}
	}
	return in
}

// cleanFields normalises values; a value that cannot be represented is dropped.
func cleanFields(in []Field) []Field {
	out := make([]Field, 0, len(in))
	for _, f := range in {
		v, ok := cleanValue(f.Value)
		if !ok {
			continue
		}
		f.Label, f.Value, f.Tone = CleanText(f.Label, maxTitle), v, cmp.Or(f.Tone, ToneNeutral)
		out = append(out, f)
	}
	return out
}

func cleanValue(v any) (any, bool) {
	switch x := v.(type) {
	case string:
		return CleanText(x, maxValue), true
	case bool:
		return x, true
	case []string:
		out := make([]string, 0, len(x))
		for _, s := range x[:min(len(x), maxList)] {
			out = append(out, CleanText(s, maxValue))
		}
		return out, true
	case []any: // the same list after a round trip through JSON
		out := make([]string, 0, len(x))
		for _, s := range x {
			out = append(out, fmt.Sprint(s))
		}
		return cleanValue(out)
	}
	var f float64
	switch x := v.(type) {
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case uint32:
		f = float64(x)
	case uint64:
		f = float64(x)
	case float64:
		f = x
	default:
		return nil, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > maxNumber {
		return nil, false
	}
	return f, true
}

func capCounts(env *Envelope) {
	if len(env.Verdicts) > maxVerdicts {
		env.Verdicts, env.Truncated = env.Verdicts[:maxVerdicts], true
	}
	for i := range env.Checks {
		if f := env.Checks[i].Fields; len(f) > maxFields {
			env.Checks[i].Fields, env.Truncated = f[:maxFields], true
		}
	}
	for i := len(env.Checks) - 1; i >= 0 && len(env.Checks) > maxChecks; i-- {
		if expendable(env.Checks[i]) {
			env.Checks, env.Truncated = slices.Delete(env.Checks, i, i+1), true
		}
	}
	if len(env.Snapshots) > maxSnapshots {
		env.Snapshots, env.Truncated = env.Snapshots[:maxSnapshots], true
	}
	for i := range env.Snapshots {
		if f := env.Snapshots[i].Fields; len(f) > maxSnapshotFields {
			env.Snapshots[i].Fields, env.Truncated = f[:maxSnapshotFields], true
		}
	}
	left := maxChanges
	for i := range env.Diffs {
		c := env.Diffs[i].Changes
		if len(c) > left {
			env.Diffs[i].Changes, env.Truncated = c[:left], true
		}
		left -= len(env.Diffs[i].Changes)
	}
	cutEvents(env, maxEvents)
}

// expendable marks what may go when a report does not fit: green checks that are
// not part of the preview summary. Failures and previews always stay.
func expendable(c Check) bool {
	return !strings.HasPrefix(c.Type, "prev.") && (c.Status == StatusOK || c.Status == StatusInfo || c.Status == StatusSkip)
}

// cutEvents keeps the beginning and the end of the timeline.
func cutEvents(env *Envelope, limit int) {
	n := len(env.Events)
	if n <= limit {
		return
	}
	head := limit / 2
	tail := limit - head - 1
	dropped := n - head - tail
	mark := Event{At: env.Events[head].At, Type: "truncated", Text: fmt.Sprintf("Пропущено событий: %d", dropped), Tone: ToneNeutral}
	out := slices.Concat(env.Events[:head], []Event{mark}, env.Events[n-tail:])
	env.Events, env.Truncated = out, true
}

func fit(env *Envelope, limit int) ([]byte, error) {
	if b, err := encode(env, true); err != nil || len(b) <= limit {
		return b, err
	}
	steps := []func(){func() {}}
	for _, n := range []int{150, 80, 40, 20} {
		steps = append(steps, func() { cutEvents(env, n) })
	}
	steps = append(steps, func() {
		for i := range env.Checks {
			if c := &env.Checks[i]; expendable(*c) && len(c.Fields) > 0 {
				c.Fields, env.Truncated = []Field{}, true
			}
		}
	})
	for _, step := range steps {
		step()
		if b, err := encode(env, false); err != nil || len(b) <= limit {
			return b, err
		}
	}
	return nil, ErrTooLarge
}

// encode writes CRLF line breaks: JSON allows them, and the Win32 text box shows
// the report as is, so screen, clipboard, file and request carry the same bytes.
func encode(env *Envelope, pretty bool) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if pretty {
		enc.SetIndent("", " ")
	}
	if err := enc.Encode(env); err != nil {
		return nil, err
	}
	b := bytes.TrimRight(buf.Bytes(), "\n")
	if pretty {
		b = bytes.ReplaceAll(b, []byte("\n"), []byte("\r\n"))
	}
	return b, nil
}

func validate(env *Envelope) error {
	var errs []error
	check := func(ok bool, format string, args ...any) {
		if !ok {
			errs = append(errs, fmt.Errorf(format, args...))
		}
	}
	stamp := func(s string) bool {
		_, err := time.Parse("2006-01-02T15:04:05.000Z", s)
		return err == nil
	}
	check(env.SchemaVersion == SchemaVersion, "schemaVersion %d", env.SchemaVersion)
	check(reSuite.MatchString(env.Suite), "suite %q", env.Suite)
	check(KnownPreset(env.Preset), "preset %q", env.Preset)
	check(slices.Contains(triggers, env.Trigger), "trigger %q", env.Trigger)
	check(reEpisode.MatchString(env.Run.EpisodeID), "episodeId %q", env.Run.EpisodeID)
	check(slices.Contains(phases, env.Run.Phase), "phase %q", env.Run.Phase)
	check(stamp(env.Run.StartedAt), "startedAt %q", env.Run.StartedAt)
	if e := env.Run.EndedAt; e != nil {
		check(stamp(*e) && *e >= env.Run.StartedAt, "endedAt %q before startedAt %q", *e, env.Run.StartedAt)
	}
	check(env.Run.Phase != PhaseClosed || env.Run.EndedAt != nil, "closed report without endedAt")
	check(slices.Contains(platforms, env.App.Platform), "platform %q", env.App.Platform)
	check(slices.Contains(clockStatuses, env.Clock.Status), "clock %q", env.Clock.Status)
	check(env.App.Name != "" && env.App.Version != "" && reKind.MatchString(env.App.UI), "app %+v", env.App)
	check(len(env.Verdicts) > 0, "no verdicts")
	check(len(env.Checks) <= maxChecks, "too many failed checks: %d", len(env.Checks))
	for _, v := range env.Verdicts {
		check(reCode.MatchString(v.Code) && slices.Contains(verdictStatus, v.Status), "verdict %q %q", v.Code, v.Status)
		check(!slices.ContainsFunc(v.Checks, func(t string) bool { return !reType.MatchString(t) }), "verdict %q checks %q", v.Code, v.Checks)
	}
	for _, c := range env.Checks {
		check(reType.MatchString(c.Type) && reCode.MatchString(c.Group) && c.V > 0 && c.V < 100, "check %q group %q v%d", c.Type, c.Group, c.V)
		check(slices.Contains(checkStatus, c.Status), "check %s status %q", c.Type, c.Status)
		check(stamp(c.StartedAt), "check %s startedAt %q", c.Type, c.StartedAt)
		check(c.Target == nil || len(*c.Target) <= 253, "check %s target", c.Type)
		check(c.Snapshot == nil || reCode.MatchString(*c.Snapshot), "check %s snapshot", c.Type)
		check(c.Error == nil || reCode.MatchString(c.Error.Code), "check %s error", c.Type)
		checkFields(c.Type, c.Fields, check)
	}
	for _, s := range env.Snapshots {
		check(reCode.MatchString(s.ID) && stamp(s.TakenAt), "snapshot %q %q", s.ID, s.TakenAt)
		checkFields(s.ID, s.Fields, check)
	}
	for _, d := range env.Diffs {
		check(reCode.MatchString(d.From) && reCode.MatchString(d.To), "diff %q→%q", d.From, d.To)
		for _, c := range d.Changes {
			check(reKey.MatchString(c.Key) && slices.Contains(tones, c.Tone), "change %q tone %q", c.Key, c.Tone)
		}
	}
	for _, e := range env.Events {
		check(stamp(e.At) && reType.MatchString(e.Type) && slices.Contains(tones, e.Tone), "event %q %q", e.At, e.Type)
	}
	return errors.Join(errs...)
}

func checkFields(where string, fields []Field, check func(bool, string, ...any)) {
	for _, f := range fields {
		check(reKey.MatchString(f.Key) && reKind.MatchString(f.Kind) && slices.Contains(tones, f.Tone), "%s field %q kind %q tone %q", where, f.Key, f.Kind, f.Tone)
	}
}
