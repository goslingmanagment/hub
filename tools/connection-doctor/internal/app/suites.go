package app

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"connection-doctor/internal/checks/contentops"
	"connection-doctor/internal/checks/ecosystem"
	"connection-doctor/internal/checks/firefox"
	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/previews"
	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/checks/vpnprobe"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// Suites that --suite accepts and the presets are made of.
const (
	SuiteSession    = "session"
	SuiteNetwork    = "network"
	SuitePreviews   = "previews"
	SuiteABVPN      = "ab_vpn"
	SuiteStream     = "stream"
	SuiteStreamLong = "stream_long" // two minutes of silence, reported as stream
	SuiteEcosystem  = "ecosystem"
	SuiteContentOps = "contentops"
	SuiteVPNProbe   = vpnprobe.Suite
	SuiteFirefox    = firefox.Suite
	SuiteOnboarding = "onboarding"
)

var suites = []string{
	SuiteNetwork, SuitePreviews, SuiteStream, SuiteStreamLong, SuiteEcosystem, SuiteContentOps,
	SuiteOnboarding, SuiteFirefox, SuiteVPNProbe, SuiteABVPN, SuiteSession,
}

func Suites() string { return strings.Join(suites, ", ") }

func KnownSuite(s string) bool { return slices.Contains(suites, s) }

// DefaultPreset is used without a ticket.
const DefaultPreset = "outage"

// preset is what a link starts by itself. It names suites and nothing else: Hub
// chooses one of these words and cannot add anything to it.
type preset struct {
	suites []string
	watch  bool // stay on duty afterwards
}

var presets = map[string]preset{
	"outage":     {suites: []string{SuiteSession}}, // the watch takes network and previews itself
	"chatter":    {suites: []string{SuiteNetwork, SuitePreviews, SuiteStream, SuiteEcosystem}, watch: true},
	"onboarding": {suites: []string{SuiteOnboarding}}, // a guest needs one answer, not a watch
	"contentops": {suites: []string{SuiteNetwork, SuiteContentOps, SuiteEcosystem}},
	"vpn":        {suites: []string{SuiteABVPN}}, // it offers the probe of our VPN and starts it only after a click
}

// PresetSuites lists the suites of a preset; ok is false for an unknown one.
func PresetSuites(name string) (list []string, ok bool) {
	p, ok := presets[name]
	return p.suites, ok
}

// part is one run of the engine inside a suite.
type part struct {
	busy     string
	checks   []engine.Check
	verdicts func([]engine.Done) []engine.Verdict
	limit    time.Duration
}

// parts says what a suite is made of. local lines go to the journal only.
func (a *App) parts(id string) (list []part, local func() []string) {
	var (
		net   = part{"Проверяю сеть", network.Checks(), network.Verdicts, 0}
		prev  = part{"Проверяю превью", previews.Checks(), previews.Verdicts, previews.Limit}
		flow  = part{"Проверяю поток, тишину и скорость, это около двух минут", stream.Checks(a.flow), stream.Verdicts, 0}
		about = part{"Проверяю сервисы и компьютер", ecosystem.Checks(), ecosystem.Verdicts, 0}
	)
	switch id {
	case SuiteNetwork:
		return []part{net}, nil
	case SuitePreviews:
		return []part{prev}, nil
	case SuiteStream:
		return []part{flow}, nil
	case SuiteStreamLong:
		return []part{{"Молчу две минуты и смотрю, доживёт ли соединение", stream.LongChecks(a.flow), stream.Verdicts, 0}}, nil
	case SuiteEcosystem:
		return []part{about}, nil
	case SuiteContentOps:
		tr := contentops.NewTrace()
		return []part{{"Проверяю дорогу до ContentOps", contentops.Checks(a.flow, tr), contentops.Verdicts, 0}}, func() []string { return []string{tr.Line()} }
	case SuiteFirefox:
		return []part{{"Смотрю настройки Firefox", firefox.Checks(), firefox.Verdicts, 0}}, nil
	case SuiteOnboarding:
		return []part{net, prev, flow, about}, nil
	}
	return nil, nil
}

// suite runs one suite to the end and publishes its report.
func (a *App) suite(ctx context.Context, id, trigger string) []byte {
	if id == SuiteVPNProbe {
		return a.probeVPN(ctx, trigger)
	}
	r := engine.Report{Suite: id, Preset: a.presetNow(), Trigger: trigger, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: time.Now()}
	if id == SuiteStreamLong {
		r.Suite = SuiteStream
	}
	list, local := a.parts(id)
	for _, p := range list {
		a.progress(p.busy)
		done := a.runPart(ctx, p)
		r.Done = append(r.Done, done...)
		r.Verdicts = append(r.Verdicts, p.verdicts(done)...)
	}
	if ctx.Err() != nil {
		return nil
	}
	switch id {
	case SuiteNetwork:
		r.Snapshots = []wire.Snapshot{network.Snapshot("now", "Сейчас", r.StartedAt, r.Done)}
	case SuiteOnboarding:
		r.Verdicts = ready(r.Verdicts)
	}
	if local != nil {
		r.Local = local()
	}
	r.EndedAt = time.Now()
	return a.Publish(r)
}

// presetNow is taken when a suite starts: a code pasted in the middle must not rename it.
func (a *App) presetNow() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.preset
}

func (a *App) runPart(ctx context.Context, p part) []engine.Done {
	a.heavy.Lock()
	defer a.heavy.Unlock()
	if p.limit > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, p.limit)
		defer cancel()
	}
	return engine.Run(ctx, a.Env, p.checks, engine.Options{Down: a.down})
}

// down says whether the watch sees an outage right now.
func (a *App) down() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return !a.view.Watch.Outage.IsZero()
}

// Codes of the single answer for a newcomer.
const (
	codeReady    = "ready"
	codeNotes    = "ready_with_notes"
	codeNotReady = "not_ready"
	codeUnclear  = "ready_unknown"
)

// ready puts one answer in front of the findings of all suites.
func ready(all []engine.Verdict) []engine.Verdict {
	rest := engine.BySeverity(slices.DeleteFunc(all, func(v engine.Verdict) bool { return v.Status == wire.StatusOK }))
	head := engine.NewVerdict(codeReady, wire.StatusOK, "Компьютер готов к работе", "Сеть, превью, поток и сервисы проверены, всё в порядке", "net.http", "prev.eof", "stream.drip", "eco.updates")
	if len(rest) > 0 {
		var why []string
		head.Checks = nil
		for _, v := range rest {
			if v.Status == rest[0].Status {
				why = append(why, v.Title)
				head.Checks = append(head.Checks, v.Checks...)
			}
		}
		slices.Sort(head.Checks)
		head.Checks = slices.Compact(head.Checks)
		head.Status, head.Detail = rest[0].Status, strings.Join(why, ". ")
		switch head.Status {
		case wire.StatusFail:
			head.Code, head.Title = codeNotReady, "Компьютер пока не готов к работе"
		case wire.StatusWarn:
			head.Code, head.Title = codeNotes, "Работать можно, но есть замечания"
		default:
			head.Code, head.Title = codeUnclear, "Проверка не полная, повторите её"
		}
	}
	return append([]engine.Verdict{head}, rest...)
}

// --- The probe of our VPN servers ---

// probeVPN tries our servers from here. It never touches the VPN of the computer.
func (a *App) probeVPN(ctx context.Context, trigger string) []byte {
	a.heavy.Lock()
	r := vpnprobe.Run(ctx, vpnprobe.Config{
		Env: a.Env,
		Session: func(ctx context.Context) (*wire.Session, error) {
			ticket := a.Ticket()
			if ticket == "" {
				return nil, vpnprobe.ErrNoTicket
			}
			s, err := a.client.OpenSession(ctx, ticket)
			if err == nil {
				a.accept(s)
			}
			return s, err
		},
		Ask: func(ctx context.Context, body []byte) (int, []byte, error) {
			ticket := a.Ticket()
			if ticket == "" {
				return 0, nil, errors.New("no ticket")
			}
			return a.client.Ask(ctx, ticket, targets.PathVPNProbe, body)
		},
		Progress: a.progress,
	})
	a.heavy.Unlock()
	if ctx.Err() != nil {
		return nil
	}
	r.Trigger = trigger
	return a.Publish(r)
}

// --- The list behind the button "Другие проверки" ---

// Extra is a suite that starts only when a person asks for it.
type Extra struct {
	ID, Title string
	Ask       string // a question to answer with yes first
	Enabled   bool
}

const askStreamLong = "Проверка займёт до четырёх минут, и всё это время остальные проверки ждут. Дежурство продолжается. Начать?"

func (a *App) Extras() []Extra {
	v := a.View()
	list := []Extra{
		{ID: SuiteStream, Title: "Поток, тишина и скорость (2 минуты, до 11 МБ)", Enabled: true},
		{ID: SuiteStreamLong, Title: "Долгая тишина (до 4 минут)", Ask: askStreamLong, Enabled: true},
		{ID: SuiteContentOps, Title: "Дорога до ContentOps (минута, до 9 МБ)", Enabled: true},
		{ID: SuiteEcosystem, Title: "Обновления, сервисы и компьютер (полминуты)", Enabled: true},
	}
	if vpnprobe.Built {
		list = append(list, Extra{ID: SuiteVPNProbe, Title: "Проба наших VPN без подключения (минута на сервер)", Enabled: v.VPNNodes > 0})
	}
	if firefox.Built && a.Env.Platform.Info().Platform == "windows" {
		list = append(list, Extra{ID: SuiteFirefox, Title: "Настройки Firefox…", Ask: firefox.Consent, Enabled: true})
	}
	return list
}

// RunExtra starts one of them.
func (a *App) RunExtra(id string) {
	if slices.ContainsFunc(a.Extras(), func(e Extra) bool { return e.ID == id && e.Enabled }) {
		a.task("Готовлюсь", func() { a.suite(a.ctx, id, wire.TriggerButton) })
	}
}
