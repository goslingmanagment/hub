//go:build !nofx

package firefox

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"time"

	"connection-doctor/internal/checks/ecosystem"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/wire"
)

// Built says whether this program can look into the profile.
const Built = true

func Checks() []engine.Check { return []engine.Check{ecosystem.FirefoxInstall(), profile()} }

// Facts about the main profile.
type Facts struct {
	Trouble string // why nothing was read
	Prefs   map[string]value
	Addon   string // version of ChatGoose; empty when it is not in this profile
	NoAddon bool
}

func (f Facts) number(name string, usual int64) int64 {
	if v, ok := f.Prefs[name]; ok {
		return v.number
	}
	return usual
}

func (f Facts) yes(name string, usual bool) bool {
	if v, ok := f.Prefs[name]; ok {
		return v.yes
	}
	return usual
}

func profile() engine.Check {
	s := engine.Spec{Type: typeProfile, V: 1, Group: Suite, Title: "Сетевые настройки Firefox и ChatGoose", Privacy: engine.PrivacyBrowser, Timeout: 15 * time.Second, OptIn: true}
	return engine.Func{S: s, F: func(_ context.Context, env *engine.Env) engine.Result {
		protected := func(why string) engine.Result {
			r := engine.Skip(why)
			r.Err = &engine.CheckError{Class: CodeProtected, Stage: "open"}
			return r
		}
		// The first question goes to the system, not to the disk.
		if env.Platform.Info().Platform == "macos" {
			return protected("macOS защищает файлы Firefox, а лишних прав программа не просит")
		}
		dir, err := env.Platform.FirefoxHome()
		if errors.Is(err, platform.ErrProtected) {
			return protected("Система защищает файлы Firefox, а лишних прав программа не просит")
		} else if err != nil {
			return engine.Skip("Не нужна на этой системе")
		}
		return read(dir)
	}}
}

// why explains a refusal without the path: it contains the name of the user.
func why(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "нет на месте"
	case errors.Is(err, fs.ErrPermission):
		return "система не дала открыть"
	case errors.Is(err, errDetour), errors.Is(err, errNotAllowed):
		return "лежит не там, где обычно"
	case errors.Is(err, errTooBig):
		return "слишком большой"
	}
	return "не читается"
}

func read(dir string) engine.Result {
	trouble := func(text string) engine.Result {
		return engine.Result{Status: wire.StatusUnknown, Summary: text, Data: Facts{Trouble: text}}
	}
	g, err := newGate(dir)
	if err != nil {
		return trouble("Папка профилей Firefox " + why(err))
	}
	defer g.close()
	profiles, err := g.ini(fileProfiles)
	if err != nil {
		return trouble("Список профилей Firefox " + why(err))
	}
	installs, _ := g.ini(fileInstalls) // old versions have none
	name, count := mainProfile(profiles, installs)
	if name == "" || !g.admit(name) {
		return trouble("Основной профиль Firefox не определяется")
	}
	var f Facts
	if f.Prefs, err = g.prefs(name + "/" + filePrefs); err != nil {
		return trouble("Файл настроек Firefox " + why(err))
	}
	r := engine.Result{Status: wire.StatusOK, Fields: []engine.Field{engine.Number("profiles", "Профилей", int64(count))}}
	if c, err := g.ini(name + "/" + fileCompat); err == nil && len(c) > 0 {
		if v := reVersion.FindString(c[0].keys["LastVersion"]); v != "" {
			r.Fields = append(r.Fields, engine.Text("profile_version", "Последний раз открыт в Firefox", v))
		}
	}
	f.Addon, err = g.addonVersion(name + "/" + fileAddon)
	f.NoAddon = errors.Is(err, fs.ErrNotExist)
	switch {
	case err == nil:
		r.Fields = append(r.Fields, engine.Text("chatgoose", "ChatGoose", f.Addon))
	case f.NoAddon:
		r.Fields = append(r.Fields, engine.Tone(engine.Text("chatgoose", "ChatGoose", "не установлен"), "warn"))
	default:
		r.Fields = append(r.Fields, engine.Text("chatgoose", "ChatGoose", why(err)))
	}
	for _, p := range shown {
		v, ok := f.Prefs[p.name]
		switch {
		case !ok:
		case v.kind == 'n':
			r.Fields = append(r.Fields, engine.Number(p.key, p.label, v.number))
		default:
			r.Fields = append(r.Fields, engine.Bool(p.key, p.label, v.yes))
		}
	}
	r.Summary, r.Data = fmt.Sprintf("Сетевых настроек изменено: %d из %d, остальные обычные", len(f.Prefs), len(wanted)), f
	if vs := Judge(f); vs[0].Status != wire.StatusOK {
		r.Status, r.Summary = vs[0].Status, r.Summary+". "+vs[0].Title
	}
	return r
}

// shown orders the settings and names them. A setting left as usual is not shown.
var shown = []struct{ name, key, label string }{
	{"network.trr.mode", "trr_mode", "DNS через HTTPS, режим"},
	{"network.trr.uri", "trr_custom", "Свой сервер DNS через HTTPS"},
	{"doh-rollout.mode", "doh_rollout_mode", "DNS через HTTPS, выбор Mozilla"},
	{"doh-rollout.self-enabled", "doh_self_enabled", "DNS через HTTPS включён Mozilla"},
	{"doh-rollout.disable-heuristics", "doh_heuristics_off", "Проверки Mozilla выключены"},
	{"network.proxy.type", "proxy_type", "Прокси, вид"},
	{"network.proxy.socks_remote_dns", "proxy_dns", "DNS через прокси"},
	{"network.http.http3.enable", "http3", "HTTP/3"},
	{"network.http.http2.enabled", "http2", "HTTP/2"},
	{"network.dns.disableIPv6", "ipv6_off", "IPv6 выключен"},
	{"security.tls.version.min", "tls_min", "TLS не ниже, номер"},
	{"security.tls.version.max", "tls_max", "TLS не выше, номер"},
}

func judge(r engine.Result) []engine.Verdict {
	if f, ok := r.Data.(Facts); ok {
		return Judge(f)
	}
	code, title := "firefox_unknown", "Настройки Firefox не проверены"
	if r.Err != nil && r.Err.Class == CodeProtected {
		code = CodeProtected
	}
	return []engine.Verdict{engine.NewVerdict(code, wire.StatusUnknown, title, r.Summary, typeProfile)}
}

// Values from the sources of Firefox.
const (
	trrOnly   = 3 // network.trr.mode: no other DNS is allowed
	proxyHand = 1 // network.proxy.type: set by hand; 2 is a script, 4 is found by itself, 5 is the system's
	proxyFile = 2
	proxyAuto = 4
	tls12     = 3 // security.tls.version.*
	tls13     = 4
)

// Judge lists what in the settings can break our sites, the worst first.
func Judge(f Facts) []engine.Verdict {
	if f.Trouble != "" {
		return []engine.Verdict{engine.NewVerdict("firefox_unknown", wire.StatusUnknown, "Настройки Firefox не проверены", f.Trouble, typeProfile)}
	}
	var out []engine.Verdict
	add := func(code, status, title, detail string) {
		out = append(out, engine.NewVerdict(code, status, title, detail, typeProfile))
	}
	if f.number("security.tls.version.max", tls13) < tls12 {
		add("firefox_tls_old", wire.StatusFail, "В Firefox отключены современные протоколы шифрования", "Наши сайты так не откроются. Верните security.tls.version.max к обычному значению")
	}
	if f.number("network.trr.mode", 0) == trrOnly {
		add("firefox_doh_only", wire.StatusWarn, "Firefox ходит только через DNS по HTTPS", "Если провайдер его режет, не откроется ни один сайт. Помогает обычная защита DNS вместо максимальной")
	}
	if t := f.number("network.proxy.type", 5); t == proxyHand || t == proxyFile || t == proxyAuto {
		add("firefox_proxy", wire.StatusWarn, "В Firefox включён прокси", "Firefox ходит не той дорогой, что остальные программы, и проверки сети его не видят")
	}
	if !f.yes("network.http.http2.enabled", true) {
		add("firefox_http2_off", wire.StatusWarn, "В Firefox выключен HTTP/2", "Страницы с множеством превью будут открываться медленно")
	}
	if f.NoAddon {
		add("chatgoose_missing", wire.StatusWarn, "В основном профиле Firefox нет ChatGoose", "Поставьте расширение или откройте тот профиль, где оно есть")
	}
	if len(out) == 0 {
		add("firefox_ok", wire.StatusOK, "Настройки Firefox обычные", "Свой DNS, прокси и старые протоколы не мешают")
	}
	return engine.BySeverity(out)
}
