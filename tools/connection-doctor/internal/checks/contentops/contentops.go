// Package contentops checks the way to ContentOps and says how long a big upload
// will take. ContentOps itself is asked for as little as possible: its health
// page once, a tiny list from memory and one static document. Upload speed is
// measured against our own nginx.
package contentops

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"sync/atomic"
	"time"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	// Traffic is the most one run moves.
	Traffic = 9 << 20

	group      = "contentops"
	rttCount   = 15
	uploads    = 4
	uploadSize = 2 << 20
	chunkBytes = 50 << 20 // ContentOps sends files in pieces of this size
	chunkNorm  = 5 * time.Minute
	extraLimit = 250 * time.Millisecond

	// Unmeasured is said next to every estimate: the last leg is invisible from here.
	Unmeasured = "Скорость отдачи по участку agency-de → ВМ не измерена"
)

// Trace numbers the requests to the API of ContentOps, so that they can be found
// in its log. The numbers are shown in the window and never enter a report.
type Trace struct {
	prefix string
	n      atomic.Int64
}

func NewTrace() *Trace {
	var b [4]byte
	rand.Read(b[:])
	return &Trace{prefix: "cgd-" + hex.EncodeToString(b[:])}
}

func (t *Trace) header() http.Header {
	return http.Header{"X-Request-Id": {fmt.Sprintf("%s-%d", t.prefix, t.n.Add(1))}}
}

// Line is the journal entry about the numbers.
func (t *Trace) Line() string {
	n := t.n.Load()
	if n == 0 {
		return ""
	}
	return fmt.Sprintf("Номера запросов для журнала ContentOps: %s-1 … %d", t.prefix, n)
}

func Checks(tm stream.Timing, tr *Trace) []engine.Check {
	return []engine.Check{reach(), health(), stream.Jitter(tm), rtt(tm, tr), download(tr), upload(), estimate()}
}

func spec(typ, title string, timeout time.Duration, t ...targets.ID) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: group, Title: title, Privacy: engine.PrivacyNet, Timeout: timeout, Targets: t}
}

func alone(s engine.Spec, traffic int64) engine.Spec {
	s.Alone, s.Traffic = true, traffic
	return s
}

func reach() engine.Check {
	return engine.Func{S: spec("cops.reach", "Соединение с ContentOps", 12*time.Second, targets.ContentOps), F: func(ctx context.Context, env *engine.Env) engine.Result {
		var h *netx.Handshake
		for range 2 {
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			h = env.Net.Handshake(cctx, targets.Get(targets.ContentOps).Host, netx.HandshakeOptions{})
			cancel()
			if h.OK() {
				break
			}
		}
		if !h.OK() {
			r := engine.Fail(map[string]string{netx.StageDNS: "Имя не находится", netx.StageConnect: "Соединение не открывается"}[h.Stage], h.Err, h.Stage)
			if r.Summary == "" {
				r.Summary = "Сервер не отвечает на приветствие TLS"
			}
			r.Data = false
			return r
		}
		return engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("Открывается за %d мс", (h.TCP + h.TLS).Milliseconds()), Data: true, Fields: []engine.Field{
			engine.Millis("tcp", "TCP", h.TCP), engine.Millis("tls", "TLS", h.TLS), engine.Text("version", "Версия", h.Version),
		}}
	}}
}

// Health is the single answer of the health page.
type Health struct {
	Reached bool
	OK      bool
	Status  int
}

// health is asked exactly once: behind it are the database and the disks.
func health() engine.Check {
	return engine.Func{S: spec("cops.health", "Состояние ContentOps", 20*time.Second, targets.ContentOps), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.ContentOps)
		f := env.Net.Get(ctx, t.Host, targets.PathCopsHealth, netx.FetchOptions{Idle: 15 * time.Second, KeepBody: 4 << 10})
		h := Health{Reached: f.Reached(), Status: f.Status}
		var body struct {
			OK bool `json:"ok"`
		}
		h.OK = f.OK() && json.Unmarshal(f.Body, &body) == nil && body.OK
		r := network.FetchResult(t, f)
		if h.Reached && !h.OK {
			r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("Сервер отвечает, но сообщает о неполадке (код %d)", f.Status)
		}
		r.Data = h
		return r
	}}
}

// Response compares ContentOps with the nearest file of the same server.
type Response struct {
	Pings stream.Pings
	Base  time.Duration // usual answer time of our nginx; 0 when unknown
}

// Extra is what the way behind our server adds.
func (r Response) Extra() time.Duration {
	if r.Base == 0 || len(r.Pings.RTT) == 0 {
		return 0
	}
	return max(0, r.Pings.P(50)-r.Base)
}

func rtt(tm stream.Timing, tr *Trace) engine.Check {
	s := alone(spec("cops.rtt", "Отклик ContentOps", 2*(rttCount*tm.PingGap+25*time.Second), targets.ContentOps), 48<<10)
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.ContentOps)
		p, warm := stream.Series(ctx, env.Net, t.Host, targets.PathCopsMethods, rttCount, tm, func(int) netx.FetchOptions {
			return netx.FetchOptions{Header: tr.header()}
		})
		if p.Sent == 0 {
			r := network.FetchResult(t, warm)
			if warm.OK() {
				r.Status, r.Summary = wire.StatusUnknown, "Измерение прервано"
			}
			return r
		}
		d := Response{Pings: p}
		if j, ok := engine.Dep[stream.Pings](env, "stream.jitter"); ok && j.Enough() {
			d.Base = j.P(50)
		} else if near, _ := stream.Series(ctx, env.Net, targets.Get(targets.Hub).Host, targets.PathRobots, 5, tm, nil); near.Enough() {
			d.Base = near.P(50) // the names outside .ru may be unreachable
		}
		r := engine.Result{Status: wire.StatusOK, Data: d, Fields: []engine.Field{
			engine.Number("ping_sent", "Запросов", int64(p.Sent)), engine.Number("ping_lost", "Без ответа", int64(p.Lost)),
			engine.Millis("p50", "Обычно", p.P(50)), engine.Millis("p95", "Худшие", p.P(95)),
		}}
		r.Summary = fmt.Sprintf("Обычно %d мс, худшие %d мс", p.P(50).Milliseconds(), p.P(95).Milliseconds())
		if d.Base > 0 {
			r.Fields = append(r.Fields, engine.Millis("extra", "Путь за нашим сервером добавляет", d.Extra()))
			r.Summary += fmt.Sprintf(", из них %d мс за нашим сервером", d.Extra().Milliseconds())
		}
		if p.Lost > 0 || d.Extra() > extraLimit {
			r.Status = wire.StatusWarn
		}
		return r
	}}
}

// Download says whether a document arrived to the last byte.
type Download struct {
	State stream.State
	Mbps  float64
}

func download(tr *Trace) engine.Check {
	s := alone(spec("cops.download", "Загрузка с ContentOps", 45*time.Second, targets.ContentOps), 512<<10)
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.ContentOps)
		// The document grows with every release, so its size is not checked, only
		// that it is complete: HTTP says where it ends.
		f := env.Net.Get(ctx, t.Host, targets.PathCopsOpenAPI, netx.FetchOptions{Idle: 10 * time.Second, Header: tr.header()})
		r := network.FetchResult(t, f)
		d := Download{State: stream.Untested}
		switch {
		case f.OK():
			d.State, d.Mbps = stream.Fine, stream.Mbps(f.Bytes, f.Total-f.TTFB)
			r.Summary = fmt.Sprintf("%d КБ за %d мс, до конца", f.Bytes/1000, f.Total.Milliseconds())
		case f.Err != nil && f.Stage == netx.StageBody:
			d.State = stream.Cut
		case f.Err != nil:
			d.State = stream.Silent
		}
		r.Data = d
		return r
	}}
}

// Speed is the measured upload.
type Speed struct {
	State stream.State
	Mbps  float64
	Files int
}

// Chunk is how long one piece of a big file takes at this speed.
func (s Speed) Chunk() time.Duration {
	if s.Mbps <= 0 {
		return 0
	}
	return time.Duration(float64(chunkBytes) * 8 / (s.Mbps * 1e6) * float64(time.Second))
}

const (
	oneUpload = 60 * time.Second
	allUpload = 100 * time.Second
)

func upload() engine.Check {
	s := alone(spec("cops.upload", "Скорость отправки", allUpload+15*time.Second, targets.DiagCom, targets.DiagAgency), uploads*uploadSize)
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		ctx, cancel := context.WithTimeout(ctx, allUpload)
		defer cancel()
		var last engine.Result
		for _, id := range []targets.ID{targets.DiagCom, targets.DiagAgency} {
			t := targets.Get(id)
			knock := env.Net.Get(ctx, t.Host, targets.PathPing, netx.FetchOptions{})
			if !knock.Reached() {
				last = engine.Result{Target: id, Status: wire.StatusUnknown, Summary: t.Title + " не отвечает, скорость не измерена", Data: Speed{State: stream.Silent}}
				continue
			}
			return uploadTo(ctx, env, t)
		}
		return last
	}}
}

func uploadTo(ctx context.Context, env *engine.Env, t targets.Target) engine.Result {
	var (
		sent int64
		took time.Duration
		s    Speed
		f    *netx.Fetch
	)
	for range uploads {
		s.State, f = stream.Upload(ctx, env.Net, t.Host, uploadSize, oneUpload)
		if s.State != stream.Fine && s.State != stream.Slow {
			break
		}
		sent, took = sent+f.Bytes, took+f.Total
		s.Mbps = stream.Mbps(sent, took)
		if s.State == stream.Slow {
			break // the speed is clear already
		}
		s.Files++
		if took > allUpload/2 {
			break
		}
	}
	r := engine.Result{Target: t.ID, Status: wire.StatusOK, Data: s, Fields: []engine.Field{engine.Number("files", "Файлов по 2 МБ", int64(s.Files)), engine.Bytes("bytes", "Отправлено", sent), engine.Millis("total", "Всего", took)}}
	switch s.State {
	case stream.Fine, stream.Slow:
		r.Summary = engine.Decimal(s.Mbps) + " Мбит/с до нашего сервера"
		r.Fields = append(r.Fields, engine.Text("speed", "Скорость", engine.Decimal(s.Mbps)+" Мбит/с"))
	case stream.Cut:
		r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("Отправка оборвалась на файле %d", s.Files+1)
	case stream.Busy:
		r.Status, r.Summary = wire.StatusUnknown, "Сервер проверок занят, повторите позже"
	default:
		r.Status, r.Summary = wire.StatusUnknown, "Скорость не измерена"
	}
	if f.Err != nil {
		r.Err = &engine.CheckError{Class: f.Class, Stage: f.Stage}
	}
	return r
}

func estimate() engine.Check {
	s := spec("cops.estimate", "Сколько займёт часть файла 50 МБ", 5*time.Second)
	s.Needs = []string{"cops.upload"}
	return engine.Func{S: s, F: func(_ context.Context, env *engine.Env) engine.Result {
		v, _ := engine.Dep[Speed](env, "cops.upload")
		d := v.Chunk()
		if d == 0 {
			return engine.Skip("Скорость отправки не измерена")
		}
		r := engine.Result{Status: wire.StatusOK, Summary: "Примерно " + span(d) + ". " + Unmeasured, Data: d, Fields: []engine.Field{engine.Millis("chunk", "50 МБ", d)}}
		if d > chunkNorm {
			r.Status = wire.StatusWarn
		}
		return r
	}}
}

func span(d time.Duration) string {
	if d < 2*time.Minute {
		return fmt.Sprintf("%d с", max(1, int(d.Round(time.Second).Seconds())))
	}
	return fmt.Sprintf("%d мин", int(d.Round(time.Minute).Minutes()))
}
