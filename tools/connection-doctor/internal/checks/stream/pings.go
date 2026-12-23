package stream

import (
	"context"
	"fmt"
	"slices"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	pingCount   = 20
	lossLimit   = 2.0 // percent
	jitterLimit = 100 * time.Millisecond
	swellLimit  = 300 * time.Millisecond
)

// Pings are small requests over one warm connection.
type Pings struct {
	Host targets.ID
	Sent int
	Lost int
	Busy bool
	RTT  []time.Duration // sorted; a request that had to reconnect is not here
}

func (p Pings) Enough() bool { return len(p.RTT) >= 5 }

// P is the nearest-rank percentile.
func (p Pings) P(q int) time.Duration {
	if len(p.RTT) == 0 {
		return 0
	}
	return p.RTT[max(0, (len(p.RTT)*q+99)/100-1)]
}

func (p Pings) Loss() float64 {
	if p.Sent == 0 {
		return 0
	}
	return 100 * float64(p.Lost) / float64(p.Sent)
}

func (p Pings) Jitter() time.Duration { return p.P(95) - p.P(50) }

func (p Pings) fields(label string) []engine.Field {
	if len(p.RTT) == 0 {
		return nil
	}
	return []engine.Field{
		engine.Number("ping_sent", label+": запросов", int64(p.Sent)), engine.Number("ping_lost", label+": без ответа", int64(p.Lost)),
		engine.Millis("p50", label+": обычно", p.P(50)), engine.Millis("p95", label+": худшие", p.P(95)),
	}
}

// measure sends n requests one after another. The connection must be warm.
func measure(ctx context.Context, l *netx.Line, path string, header func(int) netx.FetchOptions, n int, gap, patience time.Duration) Pings {
	var p Pings
	for i := range n {
		if i > 0 && !pause(ctx, gap) {
			break
		}
		f := ask(ctx, l, path, header(i), patience)
		if ctx.Err() != nil {
			break // stopped in the middle, not lost
		}
		if f.Busy() {
			p.Busy = true
			break
		}
		p.Sent++
		switch {
		case !f.Reached() || f.Err != nil:
			p.Lost++
		case f.Reused:
			p.RTT = append(p.RTT, f.Total)
		}
	}
	slices.Sort(p.RTT)
	return p
}

func ask(ctx context.Context, l *netx.Line, path string, o netx.FetchOptions, patience time.Duration) *netx.Fetch {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	o.Idle = patience
	return l.Do(ctx, path, o)
}

// Series warms a connection up and sends n small requests over it. header may add
// headers to each of them.
func Series(ctx context.Context, n *netx.Stack, host, path string, count int, t Timing, header func(int) netx.FetchOptions) (Pings, *netx.Fetch) {
	if header == nil {
		header = func(int) netx.FetchOptions { return netx.FetchOptions{} }
	}
	l := n.Line(host, netx.Options{KeepAlive: true})
	defer l.Close()
	warm := ask(ctx, l, path, header(0), 2*t.Ping) // this one also opens the connection
	if !warm.OK() {
		return Pings{Busy: warm.Busy()}, warm
	}
	return measure(ctx, l, path, func(i int) netx.FetchOptions { return header(i + 1) }, count, t.PingGap, t.Ping), warm
}

// Jitter is shared with the ContentOps suite, which subtracts it from its own pings.
func Jitter(t Timing) engine.Check {
	return engine.Func{S: spec("stream.jitter", "Ровность отклика", 2*(pingCount*t.PingGap+20*time.Second), 64<<10, spares...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		var last engine.Result
		for _, id := range spares {
			to := targets.Get(id)
			p, warm := Series(ctx, env.Net, to.Host, targets.PathPing, pingCount, t, nil)
			p.Host = id
			if p.Sent == 0 {
				s := stateOf(warm)
				switch {
				case p.Busy:
					s = Busy
				case s == Cut || s == Fine:
					s = Silent
				}
				last = row(id, s, warm, to.Title+": "+sameWords(s))
				if s == Busy {
					break
				}
				continue
			}
			r := engine.Result{Target: id, Status: wire.StatusOK, Data: p, Fields: p.fields("Отклик")}
			r.Summary = fmt.Sprintf("Обычно %d мс, худшие %d мс, потерь %d из %d", p.P(50).Milliseconds(), p.P(95).Milliseconds(), p.Lost, p.Sent)
			switch {
			case p.Lost*2 > p.Sent:
				r.Status = wire.StatusFail
			case p.Loss() > lossLimit, p.Jitter() > jitterLimit:
				r.Status = wire.StatusWarn
			}
			return r
		}
		return last
	}}
}

// loadPings measures the response while something else fills the line.
func loadPings(ctx context.Context, env *engine.Env, host string, t Timing) (stop func() Pings, warm *netx.Fetch) {
	ctx, cancel := context.WithCancel(ctx)
	l := env.Net.Line(host, netx.Options{KeepAlive: true})
	warm = ask(ctx, l, targets.PathPing, netx.FetchOptions{}, 2*t.Ping)
	out := make(chan Pings, 1)
	go func() {
		defer func() {
			if recover() != nil { // no pings is a smaller loss than the whole window
				out <- Pings{}
			}
		}()
		if !warm.OK() {
			out <- Pings{}
			return
		}
		out <- measure(ctx, l, targets.PathPing, func(int) netx.FetchOptions { return netx.FetchOptions{} }, pingCount, t.LoadGap, t.Ping)
	}()
	return func() Pings {
		cancel()
		p := <-out
		l.Close()
		return p
	}, warm
}
