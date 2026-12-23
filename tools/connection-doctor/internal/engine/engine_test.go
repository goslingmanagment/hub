package engine

import (
	"context"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

func check(typ string, alone bool, needs []string, f func(context.Context, *Env) Result) Check {
	return Func{S: Spec{Type: typ, Timeout: 50 * time.Millisecond, Alone: alone, Needs: needs}, F: f}
}

func good(data any) func(context.Context, *Env) Result {
	return func(context.Context, *Env) Result { return Result{Status: wire.StatusOK, Data: data} }
}

func statuses(done []Done) []string {
	var out []string
	for _, d := range done {
		out = append(out, d.Result.Status)
	}
	return out
}

func TestRunner(t *testing.T) {
	env := &Env{Platform: &platform.Fake{}}
	checks := []Check{
		check("a", false, nil, good(7)),
		check("b", false, []string{"a"}, func(_ context.Context, e *Env) Result {
			if v, ok := Dep[int](e, "a"); !ok || v != 7 {
				t.Error("no data from the needed check")
			}
			return Result{Status: wire.StatusOK}
		}),
		check("panics", false, nil, func(context.Context, *Env) Result { panic("boom") }),
		check("after panic", false, []string{"panics"}, good(1)),
		check("volume", true, nil, good(1)),
		check("after volume", false, []string{"volume"}, good(1)),
		Func{S: Spec{Type: "windows only", Platform: []string{"windows"}, Timeout: time.Second}, F: good(1)},
	}
	ok, skip, unknown := wire.StatusOK, wire.StatusSkip, wire.StatusUnknown
	if got := statuses(Run(context.Background(), env, checks, Options{})); !slices.Equal(got, []string{ok, ok, unknown, skip, ok, ok, skip}) {
		t.Errorf("normal run: %v", got)
	}
	if got := statuses(Run(context.Background(), env, checks, Options{Outage: true})); !slices.Equal(got, []string{ok, ok, unknown, skip, skip, skip, skip}) {
		t.Errorf("during an outage: %v", got)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got := statuses(Run(ctx, env, checks[:2], Options{})); !slices.Equal(got, []string{skip, skip}) {
		t.Errorf("after closing the window: %v", got)
	}
}

func TestAtMostFourAtOnceAndAloneByItself(t *testing.T) {
	var now, peak, besideAlone atomic.Int32
	work := func(alone bool) func(context.Context, *Env) Result {
		return func(context.Context, *Env) Result {
			n := now.Add(1)
			defer now.Add(-1)
			for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
			}
			if alone && n > 1 {
				besideAlone.Add(1)
			}
			time.Sleep(5 * time.Millisecond)
			return Result{Status: wire.StatusOK}
		}
	}
	var checks []Check
	for i := range 12 {
		checks = append(checks, check(string(rune('a'+i)), i%4 == 0, nil, work(i%4 == 0)))
	}
	Run(context.Background(), &Env{Platform: &platform.Fake{}}, checks, Options{})
	if p := peak.Load(); p < 2 || p > 4 || besideAlone.Load() != 0 {
		t.Errorf("peak %d, beside a lone check %d", peak.Load(), besideAlone.Load())
	}
}

// A panic in one part must not take the window with it, nor the other parts.
func TestPanicInAPart(t *testing.T) {
	ids := []targets.ID{targets.Hub, targets.Chat}
	parts := Each(ids, func(to targets.Target) Result {
		if to.ID == targets.Hub {
			panic("boom")
		}
		return Result{Target: to.ID, Status: wire.StatusOK}
	})
	if parts[0].Status != wire.StatusUnknown || parts[0].Err.Class != "panic" || parts[0].Target != targets.Hub || parts[1].Status != wire.StatusOK {
		t.Errorf("%+v", parts)
	}
	done := Run(context.Background(), &Env{Platform: &platform.Fake{}}, []Check{check("group", false, nil, func(context.Context, *Env) Result {
		var g Group
		g.Go(func() { panic("boom") })
		g.Wait()
		return Result{Status: wire.StatusOK}
	})}, Options{})
	if r := done[0].Result; r.Status != wire.StatusUnknown || r.Err == nil || r.Err.Class != "panic" {
		t.Errorf("%+v", r)
	}
}
