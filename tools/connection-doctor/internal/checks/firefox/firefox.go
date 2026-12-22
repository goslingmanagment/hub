// Package firefox looks at the network settings of Firefox and at the installed
// ChatGoose. It reads five files, each through one gate, and only after the user
// pressed the button that names them. Nothing in the profile is ever listed,
// changed or copied.
package firefox

import "connection-doctor/internal/engine"

const (
	Suite = "firefox"

	typeProfile = "firefox.profile"

	// CodeProtected: the system guards the files, and Doctor does not ask for more.
	CodeProtected = "os_protected"
	CodeNotBuilt  = "not_in_build"
)

// Consent is shown before the check starts. It lists everything that is read.
const Consent = `Проверить настройки Firefox? Прочитаю пять файлов и ничего в них не изменю:

profiles.ini и installs.ini: какой профиль основной
compatibility.ini: версия Firefox в профиле
prefs.js: только 12 сетевых настроек
расширение ChatGoose: только номер версии

Настройки: DNS через HTTPS (network.trr.mode, network.trr.uri, doh-rollout.mode, doh-rollout.self-enabled, doh-rollout.disable-heuristics), прокси (network.proxy.type, network.proxy.socks_remote_dns), протоколы (network.http.http3.enable, network.http.http2.enabled, network.dns.disableIPv6, security.tls.version.min, security.tls.version.max).

Пароли, куки, историю и вкладки программа не открывает. Адреса серверов DNS и прокси в отчёт не попадают.`

func Verdicts(done []engine.Done) []engine.Verdict {
	for _, d := range done {
		if d.Spec.Type == typeProfile {
			return judge(d.Result)
		}
	}
	return judge(engine.Result{})
}
