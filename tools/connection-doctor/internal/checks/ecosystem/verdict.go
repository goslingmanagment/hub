package ecosystem

import (
	"fmt"
	"strings"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/wire"
)

// Facts are everything the verdicts depend on; nil means not measured.
type Facts struct {
	Update    *Update
	Workboard *bool
	Site      *bool
	FBuddy    *FBuddyState
	Clock     *time.Duration
	Disk      *int64
	Memory    *platform.Memory
	Firefox   *Firefox
}

func find[T any](done []engine.Done, typ string) *T {
	if v, ok := engine.Find[T](done, typ); ok {
		return &v
	}
	return nil
}

func factsOf(done []engine.Done) Facts {
	return Facts{
		Update: find[Update](done, "eco.updates"), Workboard: find[bool](done, "eco.workboard"), Site: find[bool](done, "eco.site"),
		FBuddy: find[FBuddyState](done, "eco.fbuddy"), Clock: find[time.Duration](done, "pc.clock"), Disk: find[int64](done, "pc.disk"),
		Memory: find[platform.Memory](done, "pc.ram"), Firefox: find[Firefox](done, "firefox.install"),
	}
}

func Verdicts(done []engine.Done) []engine.Verdict { return Judge(factsOf(done)) }

// Judge lists every finding, the worst first.
func Judge(f Facts) []engine.Verdict {
	var out []engine.Verdict
	add := func(code, status, title, detail string, evidence ...string) {
		out = append(out, engine.NewVerdict(code, status, title, detail, evidence...))
	}
	if x := f.Firefox; x != nil {
		switch {
		case x.TooOld():
			add("firefox_too_old", wire.StatusFail, "Firefox слишком старый", fmt.Sprintf("Стоит %s, а ChatGoose работает с %s. Обновите Firefox", x.Version, MinFirefox), "firefox.install")
		case x.Asked && x.Version == "":
			add("firefox_missing", wire.StatusWarn, "Firefox не найден", "ChatGoose работает в Firefox. Если он поставлен из Microsoft Store, система его не показывает", "firefox.install")
		}
	}
	if c := f.Clock; c != nil && c.Abs() > clockWarn {
		status := wire.StatusWarn
		if c.Abs() > clockFail {
			status = wire.StatusFail
		}
		add("clock_skew", status, "Часы компьютера врут", "Расхождение с сервером "+span(c.Abs())+". Включите установку времени через интернет", "pc.clock")
	}
	if d := f.Disk; d != nil && *d < diskWarn {
		status := wire.StatusWarn
		if *d < diskFail {
			status = wire.StatusFail
		}
		add("disk_low", status, "Заканчивается место на диске", "Свободно "+gib(*d)+". Firefox начнёт терять данные", "pc.disk")
	}
	if m := f.Memory; m != nil && m.Free < ramWarn {
		add("ram_low", wire.StatusWarn, "Не хватает памяти", fmt.Sprintf("Свободно %s из %s. Закройте лишние вкладки и программы", gib(m.Free), gib(m.Total)), "pc.ram")
	}
	if u := f.Update; u != nil {
		switch {
		case u.Outdated():
			add("chatgoose_outdated", wire.StatusWarn, "ChatGoose не обновлён", fmt.Sprintf("Стоит %s, уже вышла %s. Обычно Firefox обновляет сам в течение суток", u.Seen, u.Latest), "eco.updates")
		case u.Latest == "":
			add("updates_down", wire.StatusFail, "Обновления ChatGoose недоступны", "Файл обновлений не загрузился, новые версии не придут", "eco.updates")
		}
	}
	var down, evidence []string
	for _, s := range []struct {
		ok        *bool
		name, typ string
	}{{f.Workboard, "Workboard", "eco.workboard"}, {f.Site, "сайт ChatGoose", "eco.site"}} {
		if s.ok != nil && !*s.ok {
			down, evidence = append(down, s.name), append(evidence, s.typ)
		}
	}
	if len(down) > 0 {
		add("service_down", wire.StatusFail, "Не отвечают наши сервисы", "Не открывается: "+strings.Join(down, ", "), evidence...)
	}
	if b := f.FBuddy; b != nil {
		switch *b {
		case FBuddyCut:
			add("fbuddy_cut", wire.StatusFail, "Загрузка с FBuddy обрывается", "Файл на 24 КБ дважды не дошёл до конца", "eco.fbuddy")
		case FBuddyDown:
			add("fbuddy_down", wire.StatusFail, "FBuddy недоступен", "Соединение с ним не открывается", "eco.fbuddy")
		}
	}
	if len(out) > 0 {
		return engine.BySeverity(out)
	}
	all := []string{"eco.updates", "eco.workboard", "eco.site", "eco.fbuddy", "pc.clock", "pc.disk", "pc.ram", "firefox.install"}
	if f.Workboard == nil && f.Site == nil && f.Update == nil {
		return []engine.Verdict{engine.NewVerdict("ecosystem_unknown", wire.StatusUnknown, "Сервисы не проверены", "Проверка остановлена раньше времени", all...)}
	}
	return []engine.Verdict{engine.NewVerdict("ecosystem_ok", wire.StatusOK, "Сервисы и компьютер в порядке", "Обновления, Workboard и сайт отвечают, места и памяти хватает", all...)}
}
