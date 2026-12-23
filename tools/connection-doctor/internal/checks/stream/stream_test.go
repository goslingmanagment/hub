package stream

import (
	"context"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
	"connection-doctor/internal/wire"
)

var (
	hub    = netip.MustParseAddr("198.51.100.10")
	com    = targets.Get(targets.DiagCom).Host
	agency = targets.Get(targets.DiagAgency).Host
	ru     = targets.Get(targets.Hub).Host
)

func quick() Timing {
	return Timing{
		DripMin: 200 * time.Millisecond, DripIdle: 300 * time.Millisecond,
		HoldMin: 300 * time.Millisecond, HoldMax: 900 * time.Millisecond, LongMin: 500 * time.Millisecond, LongMax: time.Second,
		RuGap: 15 * time.Millisecond, Ping: 300 * time.Millisecond, PingGap: 5 * time.Millisecond, LoadGap: 5 * time.Millisecond, Down: 5 * time.Second, Up: 5 * time.Second,
	}
}

func bed(t *testing.T, rule func(sni string) testbed.Path) (*testbed.Bed, *testbed.Diag, *engine.Env) {
	b := testbed.New(t, map[string][]netip.Addr{ru: {hub}, com: {hub}, agency: {hub}})
	d := &testbed.Diag{Drip: 400 * time.Millisecond, Hold: 400 * time.Millisecond, HoldLong: 600 * time.Millisecond, Blob: 200 * time.Millisecond}
	b.Handler = d
	b.Rule = func(_ netip.Addr, sni string) testbed.Path {
		if rule == nil {
			return testbed.Path{}
		}
		return rule(sni)
	}
	return b, d, &engine.Env{Net: b.Stack(), Platform: &platform.Fake{Sys: platform.Info{Platform: "windows"}}}
}

func codes(vs []engine.Verdict) map[string]string {
	out := map[string]string{}
	for _, v := range vs {
		out[v.Code] = v.Status
	}
	return out
}

func TestHealthy(t *testing.T) {
	b, _, env := bed(t, nil)
	done := engine.Run(context.Background(), env, append(Checks(quick()), LongChecks(quick())...), engine.Options{})
	for _, d := range done {
		if d.Result.Status != wire.StatusOK {
			t.Errorf("%s: %s %s", d.Spec.Type, d.Result.Status, d.Result.Summary)
		}
	}
	if got := codes(Verdicts(done)); len(got) != 1 || got["stream_ok"] != wire.StatusOK {
		t.Errorf("verdicts: %v", got)
	}
	down := done[4].Result.Parts[0]
	if down.Fields[1].Key != "intact" || down.Fields[1].Value != true {
		t.Errorf("the hash of the 8 MiB file does not match: %+v", down.Fields)
	}
	if n := b.Hits[agency+targets.PathBlob] + b.Hits[agency+targets.PathSink]; n != 0 {
		t.Errorf("the second name was loaded without need, %d times", n)
	}
	if n := b.Hits[ru+targets.PathRobots]; n != ruRequests {
		t.Errorf("%d requests to Hub", n)
	}
}

func TestAloneAndSkippedInOutage(t *testing.T) {
	b, _, env := bed(t, nil)
	down := false
	done := engine.Run(context.Background(), env, Checks(quick()), engine.Options{Down: func() bool { return down }, OnDone: func(engine.Done) { down = true }})
	for i, d := range done {
		if !d.Spec.Alone {
			t.Errorf("%s may run beside others", d.Spec.Type)
		}
		if (d.Result.Status == wire.StatusSkip) != (i > 0) {
			t.Errorf("%s: %s", d.Spec.Type, d.Result.Status)
		}
	}
	if b.Hits[com+targets.PathBlob] != 0 {
		t.Error("a transfer started during an outage")
	}
}

func TestBrokenPaths(t *testing.T) {
	for name, c := range map[string]struct {
		rule func(string) testbed.Path
		want map[string]string
	}{
		"a filter kills connections that live long": {func(string) testbed.Path { return testbed.Path{Life: 150 * time.Millisecond} },
			map[string]string{"stream_cut": "fail", "silence_cut": "fail", "ru_long_cut": "fail", "download_cut": "fail"}},
		"only one of the names is hit": {func(sni string) testbed.Path {
			if sni == com {
				return testbed.Path{Life: 250 * time.Millisecond}
			}
			return testbed.Path{}
		}, map[string]string{"stream_unstable": "warn", "silence_unstable": "warn"}},
		"only .ru is hit": {func(sni string) testbed.Path {
			if sni == ru {
				return testbed.Path{Life: 150 * time.Millisecond}
			}
			return testbed.Path{}
		}, map[string]string{"ru_long_cut": "fail"}},
		"the server closes idle connections": {func(sni string) testbed.Path { return testbed.Path{DropIdle: sni == ru, OnlyHTTP1: true} },
			map[string]string{"ru_long_cut": "fail"}},
		"spare names do not answer": {func(sni string) testbed.Path { return testbed.Path{Silent: sni != ru} },
			map[string]string{"stream_unknown": "unknown"}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			_, _, env := bed(t, c.rule)
			got := codes(Verdicts(engine.Run(context.Background(), env, Checks(quick()), engine.Options{})))
			for code, status := range c.want {
				if got[code] != status {
					t.Errorf("no %s (%s), got %v", code, status, got)
				}
			}
			if name == "only .ru is hit" && len(got) != 1 {
				t.Errorf("extra verdicts: %v", got)
			}
		})
	}
}

func TestSlowAndBusy(t *testing.T) {
	_, d, env := bed(t, nil)
	d.Blob = 6 * time.Second
	tm := quick()
	tm.Down = 600 * time.Millisecond
	done := engine.Run(context.Background(), env, []engine.Check{down(tm)}, engine.Options{})
	if got := codes(Verdicts(done)); got["download_slow"] != wire.StatusWarn {
		t.Errorf("a slow line looks like %v: %s", got, done[0].Result.Parts[0].Summary)
	}
	d.Busy = true
	done = engine.Run(context.Background(), env, Checks(quick()), engine.Options{})
	if got := codes(Verdicts(done)); len(got) != 1 || got["stream_unknown"] == "" {
		t.Errorf("a busy server looks like %v", got)
	}
}

func TestPercentiles(t *testing.T) {
	p := Pings{Sent: 20}
	for i := 1; i <= 20; i++ {
		p.RTT = append(p.RTT, time.Duration(i)*time.Millisecond)
	}
	if p.P(50) != 10*time.Millisecond || p.P(95) != 19*time.Millisecond || p.P(100) != 20*time.Millisecond {
		t.Error(p.P(50), p.P(95), p.P(100))
	}
}

func TestJudge(t *testing.T) {
	ms := time.Millisecond
	fine := &Patience{State: Fine}
	steady := Pings{Sent: 20, RTT: []time.Duration{40 * ms, 41 * ms, 42 * ms, 43 * ms, 44 * ms}}
	sent := &Transfer{State: Fine}
	all := func(edit func(*Facts)) Facts {
		f := Facts{Pings: &steady, Drip: fine, Hold: fine, RuLong: fine, Down: sent, Up: sent}
		edit(&f)
		return f
	}
	busy := &Patience{State: Busy}
	for name, c := range map[string]struct {
		f    Facts
		want string
	}{
		"bufferbloat":         {Facts{Drip: fine, Hold: fine, Down: &Transfer{State: Fine, Known: true, Swell: 301 * ms}}, "bufferbloat"},
		"everything":          {all(func(*Facts) {}), "stream_ok"},
		"small swell":         {all(func(f *Facts) { f.Down = &Transfer{State: Fine, Known: true, Swell: 300 * ms} }), "stream_ok"},
		"swell not measured":  {all(func(f *Facts) { f.Up = &Transfer{State: Fine, Swell: time.Second} }), "stream_ok"},
		"busy after the drip": {Facts{Pings: &steady, Drip: fine, Hold: busy, RuLong: fine, Down: &Transfer{State: Busy}, Up: &Transfer{State: Busy}}, "stream_partial"},
		"no silence":          {all(func(f *Facts) { f.Hold = busy }), "stream_partial"},
		"no download":         {all(func(f *Facts) { f.Down = nil }), "stream_partial"},
		"long silence alone":  {Facts{HoldLong: fine}, "stream_ok"},
		"one break on .ru":    {all(func(f *Facts) { f.RuLong = &Patience{State: Cut, Broken: 1, Second: Silent} }), "ru_long_cut"},
		"one of twenty lost":  {Facts{Drip: fine, Hold: fine, Pings: &Pings{Sent: 20, Lost: 1, RTT: steady.RTT}}, "requests_lost"},
		"jumping":             {Facts{Drip: fine, Hold: fine, Pings: &Pings{Sent: 20, RTT: []time.Duration{40 * ms, 40 * ms, 141 * ms}}}, "jitter_high"},
		"slow upload":         {Facts{Drip: fine, Hold: fine, Up: &Transfer{State: Slow, Mbps: 0.8}}, "upload_slow"},
		"fail before warn":    {Facts{Drip: fine, Hold: &Patience{State: Cut, Broken: 2}, Up: &Transfer{State: Slow}}, "silence_cut"},
		"nothing":             {Facts{}, "stream_unknown"},
	} {
		if got := Judge(c.f)[0].Code; got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
}

func TestWordsClaimOnlyWhatWasMeasured(t *testing.T) {
	fine := &Patience{State: Fine}
	v := Judge(Facts{Pings: &Pings{Sent: 20}, Drip: fine, Hold: &Patience{State: Busy}, RuLong: fine, Down: &Transfer{State: Busy}, Up: &Transfer{State: Fine}})[0]
	if v.Status != wire.StatusUnknown || !strings.Contains(v.Detail, "Не проверены: минута тишины, загрузка 8 МБ") || strings.Contains(strings.SplitN(v.Detail, "Не проверены", 2)[0], "минута тишины") {
		t.Errorf("%+v", v)
	}
	for _, c := range []struct {
		p      Patience
		status string
		two    bool
	}{
		{Patience{State: Cut, Broken: 2, Second: Cut}, wire.StatusFail, true},
		{Patience{State: Cut, Broken: 1, Second: Silent}, wire.StatusWarn, false},
		{Patience{State: Cut, Broken: 1, Second: Untested}, wire.StatusWarn, false},
	} {
		if v := Judge(Facts{RuLong: &c.p})[0]; v.Status != c.status || strings.Contains(v.Detail, "Два соединения подряд") != c.two {
			t.Errorf("%+v: %+v", c.p, v)
		}
	}
}

// An antivirus swallows the stream and hands it over in one piece at the end.
func TestStreamInOnePieceIsAPause(t *testing.T) {
	_, d, env := bed(t, nil)
	d.Drip, d.DripAtOnce = 2500*time.Millisecond, true
	tm := quick()
	tm.DripIdle = 4 * time.Second
	done := engine.Run(context.Background(), env, []engine.Check{drip(tm)}, engine.Options{})
	if got := codes(Verdicts(done)); got["stream_uneven"] != wire.StatusWarn {
		t.Errorf("%v: %s", got, done[0].Result.Parts[0].Summary)
	}
}

// The first connection to Hub breaks, and the second one does not open.
func TestSecondConnectionThatNeverOpened(t *testing.T) {
	b, _, env := bed(t, nil)
	var opened atomic.Int32
	b.Rule = func(_ netip.Addr, sni string) testbed.Path {
		if sni == ru {
			return testbed.Path{Life: 100 * time.Millisecond, Silent: opened.Add(1) > 1}
		}
		return testbed.Path{}
	}
	done := engine.Run(context.Background(), env, []engine.Check{ruLong(quick())}, engine.Options{})
	p, _ := engine.Find[Patience](done, "stream.ru_long")
	if p.State != Cut || p.Broken != 1 || p.Second != Silent || done[0].Result.Status != wire.StatusWarn {
		t.Errorf("%+v, %s %s", p, done[0].Result.Status, done[0].Result.Summary)
	}
}
