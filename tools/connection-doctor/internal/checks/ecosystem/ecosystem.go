// Package ecosystem looks at our other services and at the computer itself:
// clock, disk, memory and the installed Firefox. It never touches a browser
// profile.
package ecosystem

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"connection-doctor/internal/checks/network"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

const (
	Traffic = 400 << 10

	updatesMax = 256 << 10
	extension  = "chat-extension@gosling.agency"

	// MinFirefox is strict_min_version of ChatGoose: older ones refuse to install it.
	MinFirefox = "142.0"

	clockWarn = 30 * time.Second
	clockFail = 300 * time.Second
	diskWarn  = 5 << 30
	diskFail  = 2 << 30
	ramWarn   = 1 << 30
	cssBytes  = 20_000 // the service file has 24 KB; a smaller one proves nothing
)

func Checks() []engine.Check {
	return []engine.Check{updates(), workboard(), site(), fbuddy(), pcClock(), pcDisk(), pcRAM(), pcOS(), pcWebView(), FirefoxInstall()}
}

func webSpec(typ, title string, t targets.ID) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: "ecosystem", Title: title, Privacy: engine.PrivacyNet, Timeout: 20 * time.Second, Targets: []targets.ID{t}}
}

func pcSpec(typ, title string) engine.Spec {
	return engine.Spec{Type: typ, V: 1, Group: "system", Title: title, Privacy: engine.PrivacyOS, Timeout: 5 * time.Second}
}

// --- Our services ---

// Update compares the ChatGoose of this person with the released one.
type Update struct{ Seen, Latest string }

func (u Update) Outdated() bool {
	return u.Seen != "" && u.Latest != "" && platform.CompareVersions(u.Seen, u.Latest) < 0
}

func updates() engine.Check {
	return engine.Func{S: webSpec("eco.updates", "Обновления ChatGoose", targets.Updates), F: func(ctx context.Context, env *engine.Env) engine.Result {
		f := env.Net.Get(ctx, targets.Get(targets.Updates).Host, targets.PathUpdates, netx.FetchOptions{KeepBody: updatesMax + 1})
		r := network.FetchResult(targets.Get(targets.Updates), f)
		if !f.OK() {
			r.Data = Update{}
			return r
		}
		u := Update{Seen: seenVersion(env.ChatGoose)}
		if len(f.Body) <= updatesMax {
			u.Latest = latest(f.Body)
		}
		if u.Latest == "" {
			return engine.Result{Status: wire.StatusWarn, Summary: "Файл обновлений не читается", Fields: r.Fields, Data: u}
		}
		r = engine.Result{Status: wire.StatusOK, Data: u, Fields: []engine.Field{engine.Text("latest", "Последняя версия", u.Latest)}}
		if u.Seen != "" {
			r.Fields = append(r.Fields, engine.Text("seen", "Стоит у вас", u.Seen))
		}
		switch {
		case u.Seen == "":
			r.Status, r.Summary = wire.StatusInfo, "Последняя версия "+u.Latest+". Какая стоит у вас, Hub ещё не знает"
		case u.Outdated():
			r.Status, r.Summary = wire.StatusWarn, fmt.Sprintf("Стоит %s, уже вышла %s", u.Seen, u.Latest)
		default:
			r.Summary = "Стоит последняя версия " + u.Seen
		}
		return r
	}}
}

// seenVersion takes the number out of "chat-extension/3.33.9".
func seenVersion(s string) string {
	v, ok := strings.CutPrefix(s, "chat-extension/")
	if !ok || v == "" || len(v) > 24 || strings.Trim(v, "0123456789.") != "" {
		return ""
	}
	return v
}

func latest(body []byte) string {
	var m struct {
		Addons map[string]struct {
			Updates []struct {
				Version string `json:"version"`
			} `json:"updates"`
		} `json:"addons"`
	}
	if json.Unmarshal(body, &m) != nil {
		return ""
	}
	best := ""
	for _, u := range m.Addons[extension].Updates {
		if v := seenVersion("chat-extension/" + u.Version); v != "" && (best == "" || platform.CompareVersions(v, best) > 0) {
			best = v
		}
	}
	return best
}

func workboard() engine.Check {
	return engine.Func{S: webSpec("eco.workboard", "Workboard", targets.Workboard), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.Workboard)
		f := env.Net.Get(ctx, t.Host, targets.PathHealth, netx.FetchOptions{})
		return service(t, f)
	}}
}

func site() engine.Check {
	return engine.Func{S: webSpec("eco.site", "Сайт ChatGoose", targets.Site), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.Site)
		f := env.Net.Get(ctx, t.Host, targets.PathSite, netx.FetchOptions{Method: http.MethodHead})
		return service(t, f)
	}}
}

// service is a row about one of our sites; Data says whether it works.
func service(t targets.Target, f *netx.Fetch) engine.Result {
	r := network.FetchResult(t, f)
	if f.Status >= 500 {
		r.Status = wire.StatusFail
	}
	r.Data = r.Status == wire.StatusOK
	return r
}

// FBuddyState is what became of a small file from a site behind Cloudflare.
type FBuddyState int

const (
	FBuddyUnknown FBuddyState = iota
	FBuddyOK
	FBuddyCut
	FBuddyDown
)

// fbuddy downloads a service file of Cloudflare: FBuddy itself is not asked for
// anything. The question is whether the file arrives to the last byte.
func fbuddy() engine.Check {
	return engine.Func{S: webSpec("eco.fbuddy", "FBuddy", targets.FBuddy), F: func(ctx context.Context, env *engine.Env) engine.Result {
		t := targets.Get(targets.FBuddy)
		var (
			f     *netx.Fetch
			state FBuddyState
		)
		for range 2 { // one broken connection is not a finding yet
			f = env.Net.Get(ctx, t.Host, targets.PathCloudCSS, netx.FetchOptions{})
			switch {
			case f.OK() && f.Bytes >= cssBytes:
				state = FBuddyOK
			case f.Err != nil && f.Stage == netx.StageBody:
				state = FBuddyCut
			case f.Err != nil:
				state = FBuddyDown
			default:
				state = FBuddyUnknown
			}
			if state == FBuddyOK || state == FBuddyUnknown {
				break
			}
		}
		r := network.FetchResult(t, f)
		if state == FBuddyUnknown {
			r.Status, r.Summary, r.Err = wire.StatusUnknown, "Отвечает, но проверочный файл недоступен", nil
		}
		r.Data = state
		return r
	}}
}

// --- The computer ---

func pcClock() engine.Check {
	s := pcSpec("pc.clock", "Часы компьютера")
	s.Timeout, s.Targets = 15*time.Second, []targets.ID{targets.Hub}
	return engine.Func{S: s, F: func(ctx context.Context, env *engine.Env) engine.Result {
		for _, id := range []targets.ID{targets.Hub, targets.DiagCom} {
			path := targets.PathRobots
			if id != targets.Hub {
				path = targets.PathPing
			}
			f := env.Net.Get(ctx, targets.Get(id).Host, path, netx.FetchOptions{})
			if off := network.DateOffset(f, time.Now()); off != nil {
				return clockResult(id, *off)
			}
		}
		return engine.Result{Status: wire.StatusUnknown, Summary: "Время сервера узнать не удалось"}
	}}
}

func clockResult(id targets.ID, off time.Duration) engine.Result {
	r := engine.Result{Target: id, Status: wire.StatusOK, Summary: "Идут верно", Data: off, Fields: []engine.Field{engine.Number("offset_s", "Расхождение, с", int64(off.Round(time.Second).Seconds()))}}
	if off.Abs() > clockWarn {
		r.Status = wire.StatusWarn
		if off.Abs() > clockFail {
			r.Status = wire.StatusFail
		}
		word := "отстают"
		if off < 0 {
			word = "спешат"
		}
		r.Summary = word + " на " + span(off.Abs())
		r.Summary = strings.ToUpper(r.Summary[:2]) + r.Summary[2:]
	}
	return r
}

func span(d time.Duration) string {
	if d < 2*time.Minute {
		return fmt.Sprintf("%d с", int(d.Seconds()))
	}
	if d < 2*time.Hour {
		return fmt.Sprintf("%d мин", int(d.Minutes()))
	}
	return fmt.Sprintf("%d ч", int(d.Hours()))
}

func gib(n int64) string {
	return engine.Decimal(float64(n)/(1<<30)) + " ГБ"
}

func pcDisk() engine.Check {
	return engine.Func{S: pcSpec("pc.disk", "Место на диске"), F: func(_ context.Context, env *engine.Env) engine.Result {
		free, err := env.Platform.DiskFree()
		if err != nil {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Система не сообщила свободное место"}
		}
		r := engine.Result{Status: wire.StatusOK, Summary: "Свободно " + gib(free), Data: free, Fields: []engine.Field{engine.Bytes("free", "Свободно", free)}}
		switch {
		case free < diskFail:
			r.Status = wire.StatusFail
		case free < diskWarn:
			r.Status = wire.StatusWarn
		}
		return r
	}}
}

func pcRAM() engine.Check {
	return engine.Func{S: pcSpec("pc.ram", "Свободная память"), F: func(_ context.Context, env *engine.Env) engine.Result {
		m, err := env.Platform.Memory()
		if err != nil {
			return engine.Result{Status: wire.StatusUnknown, Summary: "Система не сообщила свободную память"}
		}
		r := engine.Result{Status: wire.StatusOK, Summary: fmt.Sprintf("Свободно %s из %s", gib(m.Free), gib(m.Total)), Data: m, Fields: []engine.Field{engine.Bytes("free", "Свободно", m.Free), engine.Bytes("total", "Всего", m.Total)}}
		if m.Free < ramWarn {
			r.Status = wire.StatusWarn
		}
		return r
	}}
}

func pcOS() engine.Check {
	return engine.Func{S: pcSpec("pc.os", "Система"), F: func(_ context.Context, env *engine.Env) engine.Result {
		app := engine.AppInfo("", "", env.Platform.Info())
		return engine.Result{Status: wire.StatusInfo, Summary: app.OS, Fields: []engine.Field{engine.Text("os", "Версия", app.OS)}}
	}}
}

func pcWebView() engine.Check {
	s := pcSpec("pc.webview", "Компонент WebView2")
	s.Platform = []string{"windows"}
	return engine.Func{S: s, F: func(_ context.Context, env *engine.Env) engine.Result {
		v, err := env.Platform.WebView()
		if err != nil {
			return engine.Result{Status: wire.StatusInfo, Summary: "Не установлен. Doctor работает и без него"}
		}
		return engine.Result{Status: wire.StatusInfo, Summary: v, Fields: []engine.Field{engine.Text("version", "Версия", v)}}
	}}
}

// Firefox is what is known without opening a profile.
type Firefox struct {
	Asked   bool // the system tells about installed programs
	Version string
}

func (f Firefox) TooOld() bool {
	return f.Version != "" && platform.CompareVersions(f.Version, MinFirefox) < 0
}

// FirefoxInstall reads only the version of the program.
func FirefoxInstall() engine.Check {
	s := pcSpec("firefox.install", "Версия Firefox")
	s.Group = "firefox"
	return engine.Func{S: s, F: func(_ context.Context, env *engine.Env) engine.Result {
		v, err := env.Platform.Firefox()
		switch {
		case err == platform.ErrAbsent:
			return engine.Result{Status: wire.StatusWarn, Summary: "Не найден. Firefox из Microsoft Store отсюда не виден", Data: Firefox{Asked: true}}
		case err != nil:
			return engine.Skip("Система не сообщает версию Firefox")
		}
		f := Firefox{Asked: true, Version: v}
		r := engine.Result{Status: wire.StatusOK, Summary: "Firefox " + v, Data: f, Fields: []engine.Field{engine.Text("version", "Версия", v), engine.Text("needed", "Нужна не ниже", MinFirefox)}}
		if f.TooOld() {
			r.Status, r.Summary = wire.StatusFail, fmt.Sprintf("Firefox %s, а нужен %s или новее", v, MinFirefox)
		}
		return r
	}}
}
