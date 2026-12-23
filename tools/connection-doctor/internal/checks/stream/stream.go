// Package stream measures what the light checks cannot: long answers, long
// silence and real transfers. It talks only to static files of our own nginx, so
// neither Hub nor its database notices. Every measurement has its own connection.
package stream

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"sync/atomic"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	group = "stream"
	// Traffic is the most one full run moves.
	Traffic = 11 << 20

	voiceBytes = 2 << 20 // the largest voice message
	dripEvents = 40
	ruRequests = 20

	pauseLimit = 2 * time.Second // the file sends two events per second
	downNorm   = 20 * time.Second
	upNorm     = 16 * time.Second
	// A cut transfer is repeated on the second name only when it moved this little,
	// so that the whole suite stays within Traffic.
	repeatBelow = 512 << 10
)

// Timing is replaced in tests.
type Timing struct {
	DripMin  time.Duration // a faster end means the server did not drip
	DripIdle time.Duration
	HoldMin  time.Duration
	HoldMax  time.Duration
	LongMin  time.Duration
	LongMax  time.Duration
	RuGap    time.Duration
	Ping     time.Duration // patience of one ping
	PingGap  time.Duration
	LoadGap  time.Duration // between pings during a transfer
	Down, Up time.Duration // limits; the norms are stricter
}

func DefaultTiming() Timing {
	return Timing{
		DripMin: 15 * time.Second, DripIdle: 10 * time.Second,
		HoldMin: 55 * time.Second, HoldMax: 75 * time.Second,
		LongMin: 105 * time.Second, LongMax: 130 * time.Second,
		RuGap: time.Second, Ping: 3 * time.Second, PingGap: 250 * time.Millisecond, LoadGap: 100 * time.Millisecond,
		Down: 40 * time.Second, Up: 30 * time.Second,
	}
}

// Checks is the suite. The pings come first: later checks compare with them.
func Checks(t Timing) []engine.Check {
	return []engine.Check{Jitter(t), drip(t), hold(t), ruLong(t), down(t), up(t)}
}

// LongChecks takes almost two minutes, so it has a button of its own.
func LongChecks(t Timing) []engine.Check { return []engine.Check{holdLong(t)} }

// spares are the names outside .ru, in the order they are tried.
var spares = []targets.ID{targets.DiagCom, targets.DiagAgency}

func spec(typ, title string, timeout time.Duration, traffic int64, t ...targets.ID) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: group, Title: title, Privacy: engine.PrivacyNet, Timeout: timeout, Alone: true, Traffic: traffic, Targets: t}
}

// State is the outcome of one measurement.
type State int

const (
	Untested State = iota
	Fine
	Shaky // broke once, then passed over the second name
	Slow
	Cut
	Silent // never answered at all: nothing to conclude about streams
	Busy   // our server asked to come back later
)

func (s State) status() string {
	switch s {
	case Fine:
		return wire.StatusOK
	case Shaky, Slow:
		return wire.StatusWarn
	case Cut:
		return wire.StatusFail
	}
	return wire.StatusUnknown
}

// stateOf judges a request that needed patience: an answer cut in the middle is a
// finding, a connection that never opened is not.
func stateOf(f *netx.Fetch) State {
	switch {
	case f.Busy():
		return Busy
	case f.OK():
		return Fine
	case f.Err != nil && (f.Stage == netx.StageBody || f.Stage == netx.StageHeaders):
		return Cut
	case f.Err != nil:
		return Silent
	}
	return Untested // 404 and the like: the test file is not there
}

func sameWords(s State) string {
	switch s {
	case Busy:
		return "сервер проверок занят, повторите позже"
	case Silent:
		return "запасной адрес не отвечает"
	}
	return "проверочный адрес не настроен"
}

func seconds(d time.Duration) string { return engine.Decimal(d.Seconds()) + " с" }

func row(id targets.ID, s State, f *netx.Fetch, summary string, fields ...engine.Field) engine.Result {
	r := engine.Result{Target: id, Status: s.status(), Summary: summary, Fields: fields}
	if f != nil && f.Err != nil {
		r.Err = &engine.CheckError{Class: f.Class, Stage: f.Stage}
	}
	return r
}

// --- Slow answers ---

// Patience is the outcome of drip and hold.
type Patience struct {
	State  State
	After  time.Duration // when it broke, or how long it took
	Broken int           // over how many names it broke; for .ru, how many connections in a row
	Second State         // for .ru: how the second connection did, when the first one broke
}

// onSpares repeats a broken measurement over the second name. Broken over both
// is a fault of the path; broken over one is only a warning. measure also gets how
// long a tiny answer over a new connection has just taken.
func onSpares(ctx context.Context, env *engine.Env, t Timing, measure func(targets.Target, time.Duration) (State, *netx.Fetch, engine.Result)) engine.Result {
	var (
		parts []engine.Result
		out   Patience
	)
	for _, id := range spares {
		to := targets.Get(id)
		s, f, r := Silent, knock(ctx, env, to.Host, t), engine.Result{}
		if f.Reached() {
			s, f, r = measure(to, f.Total)
		} else {
			r = row(id, s, f, to.Title+": "+sameWords(s))
		}
		parts = append(parts, r)
		passed := s == Fine || s == Slow
		switch {
		case s == Cut:
			out = Patience{State: Cut, After: f.Total, Broken: out.Broken + 1}
		case out.State == Cut && passed:
			out.State = Shaky
		case out.State != Cut:
			out = Patience{State: s, After: f.Total}
		}
		if passed || s == Busy {
			break
		}
	}
	r := engine.FromParts(parts, out)
	r.Status = out.State.status()
	return r
}

// knock asks for a tiny answer first: waiting a whole minute for a name that does
// not even open a connection would prove nothing.
func knock(ctx context.Context, env *engine.Env, host string, t Timing) *netx.Fetch {
	l := env.Net.Line(host, netx.Options{})
	defer l.Close()
	return ask(ctx, l, targets.PathPing, netx.FetchOptions{}, 2*t.Ping)
}

func drip(t Timing) engine.Check {
	return engine.Func{S: spec("stream.drip", "Поток на 20 секунд", 2*(t.DripIdle+30*time.Second), 48<<10, spares...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		return onSpares(ctx, env, t, func(to targets.Target, tiny time.Duration) (State, *netx.Fetch, engine.Result) {
			var (
				// The wait for the first event counts too: an antivirus may hold the whole
				// stream back and hand it over in one piece at the end.
				last = time.Now().Add(tiny)
				gap  time.Duration
			)
			f := env.Net.Get(ctx, to.Host, targets.PathDrip, netx.FetchOptions{
				Idle: t.DripIdle, KeepBody: 64 << 10, Header: http.Header{"Accept": {"text/event-stream"}},
				OnBody: func([]byte) {
					now := time.Now()
					gap = max(gap, now.Sub(last))
					last = now
				},
			})
			events := bytes.Count(f.Body, []byte("data:"))
			s := stateOf(f)
			fields := []engine.Field{engine.Number("events", "Событий", int64(events)), engine.Millis("pause", "Самая долгая пауза", gap), engine.Millis("total", "Всего", f.Total)}
			text := ""
			switch {
			case s == Cut:
				text = fmt.Sprintf("поток оборвался на %s, событий %d из %d", seconds(f.Total), events, dripEvents)
			case s != Fine:
				text = sameWords(s)
			case events < dripEvents || f.Total < t.DripMin:
				s, text = Untested, "сервер ответил не так, как ожидалось"
			case gap >= pauseLimit:
				s, text = Slow, "поток дошёл, но с паузой "+seconds(gap)
			default:
				text = fmt.Sprintf("все %d событий дошли", events)
			}
			return s, f, row(to.ID, s, f, to.Title+": "+text, fields...)
		})
	}}
}

func hold(t Timing) engine.Check {
	s := spec("stream.hold", "Минута тишины", 2*(t.HoldMax+2*t.Ping)+5*time.Second, 16<<10, spares...)
	return engine.Func{S: s, F: silence(t, targets.PathHold, t.HoldMin, t.HoldMax)}
}

func holdLong(t Timing) engine.Check {
	s := spec("stream.hold_long", "Почти две минуты тишины", 2*(t.LongMax+2*t.Ping)+5*time.Second, 16<<10, spares...)
	s.OptIn = true
	return engine.Func{S: s, F: silence(t, targets.PathHoldLong, t.LongMin, t.LongMax)}
}

// silence asks a question the server answers only after a long pause without a
// single byte, the way a thinking AI does.
func silence(t Timing, path string, least, limit time.Duration) func(context.Context, *engine.Env) engine.Result {
	return func(ctx context.Context, env *engine.Env) engine.Result {
		return onSpares(ctx, env, t, func(to targets.Target, _ time.Duration) (State, *netx.Fetch, engine.Result) {
			cctx, cancel := context.WithTimeout(ctx, limit)
			defer cancel()
			f := env.Net.Get(cctx, to.Host, path, netx.FetchOptions{Idle: limit})
			s := stateOf(f)
			text := ""
			switch {
			case s == Cut && netx.Classify(f.Err) == netx.ClassTimeout:
				text = fmt.Sprintf("ответ так и не пришёл за %s", seconds(f.Total))
			case s == Cut:
				text = "соединение оборвалось через " + seconds(f.Total)
			case s != Fine:
				text = sameWords(s)
			case f.Total < least:
				s, text = Untested, "сервер ответил раньше срока"
			default:
				text = fmt.Sprintf("ответ пришёл после %s тишины", seconds(f.Total))
			}
			return s, f, row(to.ID, s, f, to.Title+": "+text, engine.Millis("silence", "Тишина", f.Total))
		})
	}
}

// ruLong keeps one connection to the .ru name busy. A filter keyed to that name
// kills it after a while, although every single request looks fine.
func ruLong(t Timing) engine.Check {
	return engine.Func{S: spec("stream.ru_long", "Одно соединение с Hub 20 секунд", 2*(ruRequests*t.RuGap+15*time.Second), 256<<10, targets.Hub), F: func(ctx context.Context, env *engine.Env) engine.Result {
		first := ruSeries(ctx, env, t)
		s, data := first, Patience{}
		if first.state == Cut {
			second := ruSeries(ctx, env, t)
			data.Broken, data.Second = 1, second.state
			switch second.state {
			case Fine:
				s = second
				s.state = Shaky
			case Cut:
				s, data.Broken = second, 2
			}
		}
		data.State, data.After = s.state, s.took
		text := map[State]string{
			Fine:     fmt.Sprintf("%d запросов подряд прошли по одному соединению", s.done),
			Shaky:    fmt.Sprintf("Первое соединение оборвалось на %d-м запросе, второе выдержало все", first.done+1),
			Cut:      fmt.Sprintf("Соединение рвётся на %d-м запросе, через %s", s.done+1, seconds(s.took)),
			Silent:   "Hub не отвечает",
			Untested: "Сервер сам закрыл соединение, вывода нет",
		}[s.state]
		status := s.state.status()
		if s.state == Cut && data.Broken < 2 {
			status, text = wire.StatusWarn, fmt.Sprintf("Соединение оборвалось на %d-м запросе, через %s. %s", s.done+1, seconds(s.took), noSecond(data.Second))
		}
		r := engine.Result{Status: status, Summary: text, Data: data, Fields: []engine.Field{
			engine.Number("requests", "Запросов", int64(s.done)), engine.Millis("lived", "Соединение жило", s.took), engine.Bool("same_conn", "Одно соединение", s.state == Fine),
		}}
		if s.err != nil {
			r.Err = s.err
		}
		return r
	}}
}

// noSecond says why one broken connection has no confirmation.
func noSecond(s State) string {
	if s == Silent {
		return "Второе не открылось"
	}
	return "Второй раз проверить не удалось"
}

type series struct {
	state State
	done  int
	took  time.Duration
	err   *engine.CheckError
}

func ruSeries(ctx context.Context, env *engine.Env, t Timing) series {
	l := env.Net.Line(targets.Get(targets.Hub).Host, netx.Options{KeepAlive: true})
	defer l.Close()
	start := time.Now()
	s := series{state: Fine}
	closing := false
	for i := range ruRequests {
		if i > 0 && !pause(ctx, t.RuGap) {
			s.state = Untested
			break
		}
		f := l.Do(ctx, targets.PathRobots, netx.FetchOptions{})
		s.took = time.Since(start)
		switch {
		case ctx.Err() != nil: // stopped by us, not broken
			s.state = Untested
		case f.Moved && closing: // the server had said so itself
			s.state = Untested
		case f.Moved, f.Err != nil && i > 0:
			s.state = Cut
			s.err = &engine.CheckError{Class: f.Class, Stage: f.Stage}
			if f.Err == nil {
				s.err = &engine.CheckError{Class: netx.ClassReset, Stage: netx.StageHeaders}
			}
		case f.Err != nil:
			s.state = Silent
			s.err = &engine.CheckError{Class: f.Class, Stage: f.Stage}
		}
		if s.state != Fine {
			break
		}
		closing = f.Closing
		s.done++
	}
	return s
}

func pause(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// --- Transfers ---

// Transfer is one big file in one direction, with pings beside it.
type Transfer struct {
	State State
	Took  time.Duration
	Mbps  float64
	// Swell is how much the slowest pings grew under load; Known needs enough pings.
	Swell time.Duration
	Known bool
}

// Mbps is the speed in megabits per second.
func Mbps(n int64, d time.Duration) float64 {
	if d <= 0 {
		return 0
	}
	return float64(n) * 8 / d.Seconds() / 1e6
}

func down(t Timing) engine.Check {
	return engine.Func{S: spec("stream.down", "Загрузка 8 МБ", t.Down+20*time.Second, targets.BlobBytes+repeatBelow+128<<10, spares...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		return transfer(ctx, env, t, func(to targets.Target) (State, *netx.Fetch, time.Duration, []engine.Field) {
			cctx, cancel := context.WithTimeout(ctx, t.Down)
			defer cancel()
			sum := sha256.New()
			f := env.Net.Get(cctx, to.Host, targets.PathBlob, netx.FetchOptions{OnBody: func(b []byte) { sum.Write(b) }})
			s := stateOf(f)
			if s == Fine && f.Bytes != targets.BlobBytes {
				s = Untested
			}
			if f.Err != nil && f.Class == netx.ClassTimeout && !f.Stalled && f.Bytes > 0 {
				s = Slow // bytes kept coming, the time ran out
			}
			took := f.Total - f.TTFB
			fields := []engine.Field{engine.Bytes("bytes", "Дошло", f.Bytes)}
			if s == Fine {
				same := hex.EncodeToString(sum.Sum(nil)) == targets.BlobSHA256
				b := engine.Bool("intact", "Содержимое без изменений", same)
				if !same {
					b = engine.Tone(b, wire.ToneWarn)
				}
				fields = append(fields, b)
				if took > downNorm {
					s = Slow
				}
			}
			return s, f, took, fields
		})
	}}
}

func up(t Timing) engine.Check {
	return engine.Func{S: spec("stream.up_voice", "Отправка голосового 2 МБ", t.Up+20*time.Second, voiceBytes+repeatBelow+128<<10, spares...), F: func(ctx context.Context, env *engine.Env) engine.Result {
		return transfer(ctx, env, t, func(to targets.Target) (State, *netx.Fetch, time.Duration, []engine.Field) {
			s, f := Upload(ctx, env.Net, to.Host, voiceBytes, t.Up)
			if s == Fine && f.Total > upNorm {
				s = Slow
			}
			return s, f, f.Total, []engine.Field{engine.Bytes("bytes", "Отправлено", f.Bytes)}
		})
	}}
}

// Upload sends n bytes that do not compress to a server that throws them away.
// Bytes of the answer is replaced by how much was handed over to the system.
func Upload(ctx context.Context, n *netx.Stack, host string, size int64, limit time.Duration) (State, *netx.Fetch) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	// Always the same noise: nothing of the user's is ever sent.
	var sent atomic.Int64
	body := &counted{Reader: io.LimitReader(rand.NewChaCha8([32]byte{}), size), n: &sent}
	// The system swallows the file at once and then sends it for a long time, so
	// silence on the way back means nothing here: only the limit counts.
	f := n.Get(ctx, host, targets.PathSink, netx.FetchOptions{Method: http.MethodPost, Body: body, BodySize: size, Idle: limit, Header: http.Header{"Content-Type": {"application/octet-stream"}}})
	f.Bytes = sent.Load()
	s := stateOf(f)
	if s == Cut && f.Class == netx.ClassTimeout && f.Conn != nil && time.Since(f.Conn.LastWrite()) < limit/3 {
		s = Slow // the system was still taking bytes when the time ran out
	}
	if s == Fine && f.Status != http.StatusNoContent {
		s = Untested
	}
	return s, f
}

type counted struct {
	io.Reader
	n *atomic.Int64
}

func (c *counted) Read(p []byte) (int, error) {
	k, err := c.Reader.Read(p)
	c.n.Add(int64(k))
	return k, err
}

func transfer(ctx context.Context, env *engine.Env, t Timing, move func(targets.Target) (State, *netx.Fetch, time.Duration, []engine.Field)) engine.Result {
	base, _ := engine.Dep[Pings](env, "stream.jitter")
	var (
		parts []engine.Result
		out   Transfer
	)
	for _, id := range spares {
		to := targets.Get(id)
		// The pings go over their own connection: the question is what the transfer
		// does to everything else.
		stop, warm := loadPings(ctx, env, to.Host, t)
		s, f, took, fields := Silent, warm, warm.Total, []engine.Field(nil)
		if warm.Reached() {
			s, f, took, fields = move(to)
		}
		load := stop()
		x := Transfer{State: s, Took: took}
		text := ""
		switch s {
		case Fine, Slow:
			x.Mbps = Mbps(f.Bytes, took)
			text = fmt.Sprintf("%s Мбит/с, %s", engine.Decimal(x.Mbps), seconds(took))
			if f.Err != nil {
				text = fmt.Sprintf("%s Мбит/с, за %s прошло только %d КБ", engine.Decimal(x.Mbps), seconds(took), f.Bytes/1000)
			}
			fields = append(fields, engine.Text("speed", "Скорость", engine.Decimal(x.Mbps)+" Мбит/с"))
			if x.Known = base.Enough() && load.Enough(); x.Known {
				x.Swell = max(0, load.P(95)-base.P(95))
				text += fmt.Sprintf(", отклик под нагрузкой +%d мс", x.Swell.Milliseconds())
			}
		case Cut:
			text = fmt.Sprintf("оборвалось через %s, прошло %d КБ", seconds(f.Total), f.Bytes/1000)
		default:
			text = sameWords(s)
		}
		fields = append(fields, engine.Millis("total", "Всего", took))
		fields = append(fields, load.fields("Под нагрузкой")...)
		r := row(to.ID, s, f, to.Title+": "+text, fields...)
		if x.Known && x.Swell > swellLimit && r.Status == wire.StatusOK {
			r.Status = wire.StatusWarn
		}
		parts = append(parts, r)
		again := s == Silent || s == Untested || s == Cut && f.Bytes < repeatBelow
		if out.State == Cut && s != Cut { // the first name failed
			if s == Fine || s == Slow {
				x.State = Shaky
				out = x
			}
		} else {
			out = x
		}
		if !again {
			break
		}
	}
	r := engine.FromParts(parts, out)
	if out.State == Shaky {
		r.Status = wire.StatusWarn
	}
	return r
}
