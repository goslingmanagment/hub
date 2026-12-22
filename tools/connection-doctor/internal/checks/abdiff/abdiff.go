// Package abdiff compares the network before and after the user switches a VPN.
// Doctor never touches the VPN itself.
package abdiff

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/previews"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

type Timing struct {
	Poll      time.Duration
	Settle    time.Duration // quiet time after a change before the second step
	Remind    time.Duration // no change for this long: offer the manual button
	PostWatch time.Duration // Hub is watched after the second step: it may drop late
	PostEvery time.Duration
	ExitEvery time.Duration // how often to ask our server for the exit address
}

func DefaultTiming() Timing {
	return Timing{Poll: time.Second, Settle: 5 * time.Second, Remind: 3 * time.Minute, PostWatch: 120 * time.Second, PostEvery: 5 * time.Second, ExitEvery: 10 * time.Second}
}

type Stage string

const (
	StageBefore Stage = "before"
	StageProbe  Stage = "probe"  // our servers are tried before anything is switched
	StageWait   Stage = "wait"   // the user switches the VPN now
	StageRemind Stage = "remind" // nothing has changed for a while
	StageAfter  Stage = "after"
	StagePost   Stage = "post"
)

type Wizard struct {
	Env    *engine.Env
	Timing Timing
	Heavy  *sync.Mutex
	// Next starts the second step by hand.
	Next <-chan struct{}
	// Probe tries our VPN servers past the VPN of the computer. It runs in the first
	// step only: from inside the VPN it would prove nothing. False: nothing was tried.
	Probe   func(context.Context) bool
	OnStage func(Stage)
	// Unattended goes on without a change after Remind instead of waiting for the button.
	Unattended bool

	events []engine.Event
}

func (w *Wizard) stage(s Stage) {
	if w.OnStage != nil {
		w.OnStage(s)
	}
}

func (w *Wizard) event(kind, text string) {
	w.events = append(w.events, engine.Event{At: time.Now(), Kind: kind, Text: text})
}

// Run walks through both steps. It returns false when ctx ends first.
func (w *Wizard) Run(ctx context.Context) (engine.Report, bool) {
	start := time.Now()
	w.stage(StageBefore)
	a := w.measure(ctx, "before", nil)
	if ctx.Err() != nil {
		return engine.Report{}, false
	}
	if w.Probe != nil {
		w.stage(StageProbe)
		tried := w.Probe(ctx)
		if ctx.Err() != nil {
			return engine.Report{}, false
		}
		if tried {
			w.event("vpn_probe", "Перед переключением испробованы наши VPN, итог в отдельном отчёте")
		}
	}
	w.stage(StageWait)
	if !w.waitForChange(ctx, network.ExitIP(a)) {
		return engine.Report{}, false
	}
	w.stage(StageAfter)
	bAt := time.Now()
	b := w.measure(ctx, "after", previews.SystemAddrs(a))
	if ctx.Err() != nil {
		return engine.Report{}, false
	}
	w.stage(StagePost)
	lost := w.postWatch(ctx)
	if ctx.Err() != nil {
		return engine.Report{}, false
	}
	return engine.Report{
		Suite: "ab_vpn", Trigger: wire.TriggerButton, EpisodeID: wire.NewEpisodeID(), Phase: wire.PhaseManual, StartedAt: start, EndedAt: time.Now(),
		Done: slices.Concat(a, b), Verdicts: Judge(sideOf(a), sideOf(b), lost),
		Snapshots: []wire.Snapshot{network.Snapshot("before", "До", start, a), network.Snapshot("after", "После", bAt, b)},
		Diffs:     []wire.Diff{{From: "before", To: "after", Changes: network.Diff(a, b)}},
		Events:    w.events,
	}, true
}

func (w *Wizard) measure(ctx context.Context, id string, extra []netip.Addr) []engine.Done {
	w.Heavy.Lock()
	defer w.Heavy.Unlock()
	net := engine.Run(ctx, w.Env, network.Checks(), engine.Options{Snapshot: id})
	cctx, cancel := context.WithTimeout(ctx, previews.Limit)
	defer cancel()
	// The second step repeats the addresses of the first one, so an ordinary DNS
	// change does not look like an effect of the VPN.
	return append(net, engine.Run(cctx, w.Env, previews.Checks(extra...), engine.Options{Snapshot: id})...)
}

// signature describes adapters and routes in one string.
func (w *Wizard) signature(addrs []netip.Addr) string {
	var out []string
	list, err := w.Env.Platform.Adapters()
	if err != nil {
		return ""
	}
	for _, a := range list {
		out = append(out, fmt.Sprint(a.Index, a.Driver))
	}
	slices.Sort(out)
	for _, a := range addrs {
		if r, err := w.Env.Platform.Route(a); err == nil {
			out = append(out, r.Adapter.Label())
		}
	}
	return strings.Join(out, "|")
}

func (w *Wizard) waitForChange(ctx context.Context, exit netip.Addr) bool {
	var addrs []netip.Addr
	for _, id := range []targets.ID{targets.Hub, targets.Previews, targets.Chat} {
		if a, err := w.Env.Net.Resolve(ctx, "ip4", targets.Get(id).Host); err == nil && len(a) > 0 {
			addrs = append(addrs, a[0])
		}
	}
	var (
		first    = w.signature(addrs)
		last     = first
		since    time.Time // when the present state began, once it differs
		reminded bool
		began    = time.Now()
		askedAt  = time.Now()
		t        = time.NewTicker(w.Timing.Poll)
	)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-w.Next:
			w.event("manual_step", "Второй шаг запущен кнопкой")
			return true
		case <-t.C:
		}
		now := time.Now()
		if sig := w.signature(addrs); sig != last {
			last = sig
			w.event("network_changed", "Изменились адаптеры или маршруты")
			since = now
		}
		if since.IsZero() && exit.IsValid() && now.Sub(askedAt) >= w.Timing.ExitEvery {
			askedAt = now
			if ip := w.askExit(ctx); ip.IsValid() && ip != exit {
				w.event("exit_changed", "Сменился внешний адрес")
				since = now
			}
		}
		if !since.IsZero() && now.Sub(since) >= w.Timing.Settle {
			return true
		}
		if since.IsZero() && !reminded && now.Sub(began) >= w.Timing.Remind {
			reminded = true
			w.stage(StageRemind)
			if w.Unattended {
				w.event("no_change", "За отведённое время ничего не изменилось")
				return true
			}
		}
	}
}

func (w *Wizard) askExit(ctx context.Context) netip.Addr {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	f := w.Env.Net.Get(cctx, targets.Get(targets.DiagCom).Host, targets.PathPing, netx.FetchOptions{KeepBody: 4 << 10})
	ip, _ := network.PingIP(f.Body)
	return ip
}

// postWatch reports whether Hub went away within two minutes after the switch.
func (w *Wizard) postWatch(ctx context.Context) bool {
	var (
		end   = time.Now().Add(w.Timing.PostWatch)
		row   int
		total int
		bad   int
		lost  bool
	)
	for time.Now().Before(end) && ctx.Err() == nil {
		cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		f := w.Env.Net.Get(cctx, targets.Get(targets.Hub).Host, targets.PathRobots, netx.FetchOptions{Idle: 4 * time.Second})
		cancel()
		total++
		if f.Reached() {
			row = 0
		} else {
			bad++
			if row++; row == 2 && !lost {
				lost = true
				w.event("hub_lost", "Hub перестал отвечать уже после переключения")
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(min(w.Timing.PostEvery, max(0, time.Until(end)))):
		}
	}
	w.event("post_watch", fmt.Sprintf("Наблюдение за Hub: ответил на %d из %d запросов", total-bad, total))
	return lost
}
