package app

import (
	"encoding/json"
	"slices"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

// Kept is one report of this window: what a person may read, copy and save, byte for
// byte as it is sent. The list lives in memory and ends with the window.
type Kept struct {
	// ID names the report for the buttons: an episode has at most one of each phase.
	ID        string
	EpisodeID string
	Suite     string
	Phase     string
	SHA256    string // of JSON; Hub names the same one in its receipt
	Status    string // the worst verdict: ok | unknown | warn | fail
	Verdict   string // its title
	At        time.Time
	Delivery  wire.Delivery // idle: in the queue
	SentAt    time.Time
	JSON      []byte
}

// keptMax bounds the memory: a report is at most 256 KiB.
const keptMax = 50

func reportID(episode, phase string) string { return episode + "-" + phase }

func newKept(env *wire.Envelope, body []byte, at time.Time) Kept {
	k := Kept{ID: reportID(env.Run.EpisodeID, env.Run.Phase), EpisodeID: env.Run.EpisodeID, Suite: env.Suite, Phase: env.Run.Phase,
		SHA256: wire.SHA256(body), Status: wire.Worst(env.Verdicts), At: at, Delivery: wire.DeliveryIdle, JSON: slices.Clone(body)}
	if i := slices.IndexFunc(env.Verdicts, func(v wire.Verdict) bool { return v.Status == k.Status }); i >= 0 {
		k.Verdict = env.Verdicts[i].Title
	}
	return k
}

// keep adds a report to the list.
func (a *App) keep(k Kept) {
	a.edit(func(v *View) {
		if slices.ContainsFunc(v.Reports, func(x Kept) bool { return x.ID == k.ID }) {
			return
		}
		if v.Reports = append(v.Reports, k); len(v.Reports) > keptMax {
			v.Reports = slices.Clone(v.Reports[len(v.Reports)-keptMax:])
		}
	})
}

// keepPending lists what an earlier window left in the queue of this ticket: it goes
// out now, so it must be in sight too.
func (a *App) keepPending(ticket string) {
	for _, e := range a.box.Pending(wire.TicketHash(ticket)) {
		var env wire.Envelope
		if json.Unmarshal([]byte(e.Body), &env) == nil {
			a.keep(newKept(&env, []byte(e.Body), e.CreatedAt.Local()))
		}
	}
}

func (a *App) delivered(id string, d wire.Delivery) {
	a.edit(func(v *View) {
		if i := slices.IndexFunc(v.Reports, func(k Kept) bool { return k.ID == id }); i >= 0 {
			v.Reports[i].Delivery = d
			if d == wire.DeliverySent {
				v.Reports[i].SentAt = time.Now()
			}
		}
	})
}

// Latest is the newest report.
func (v View) Latest() (Kept, bool) {
	if len(v.Reports) == 0 {
		return Kept{}, false
	}
	return v.Reports[len(v.Reports)-1], true
}

// Report finds one by its ID.
func (v View) Report(id string) (Kept, bool) {
	if i := slices.IndexFunc(v.Reports, func(k Kept) bool { return k.ID == id }); i >= 0 {
		return v.Reports[i], true
	}
	return Kept{}, false
}

var phaseWords = map[string]string{wire.PhaseOpen: ", начало сбоя", wire.PhaseClosed: ", конец сбоя"}

// Title is the line of the list.
func (k Kept) Title() string {
	return k.At.Format(clock) + "  " + engine.Mark(k.Status) + " " + k.Verdict + phaseWords[k.Phase]
}

// Where says what became of the report.
func (k Kept) Where() string {
	switch k.Delivery {
	case wire.DeliverySent:
		return "Отправлен в Hub в " + k.SentAt.Format(clock)
	case wire.DeliveryRejected:
		return "Hub его не принял. Можно скопировать или сохранить"
	case wire.DeliverySpent:
		return "Не отправлен: код исчерпан"
	case wire.DeliveryRevoked:
		return "Не отправлен: ссылка больше не действует"
	case wire.DeliveryNoTicket:
		return "Не отправлен: нужен код из ссылки"
	case wire.DeliveryRetry:
		return "Ещё не отправлен, повторяю сам"
	}
	return "Ждёт отправки"
}
