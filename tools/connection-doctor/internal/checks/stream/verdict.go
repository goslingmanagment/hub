package stream

import (
	"fmt"
	"strings"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

// Facts are everything the verdicts depend on.
type Facts struct {
	Pings    *Pings
	Drip     *Patience
	Hold     *Patience
	HoldLong *Patience
	RuLong   *Patience
	Down     *Transfer
	Up       *Transfer
}

func find[T any](done []engine.Done, typ string) *T {
	v, ok := engine.Find[T](done, typ)
	if !ok {
		return nil
	}
	return &v
}

func factsOf(done []engine.Done) Facts {
	return Facts{
		Pings: find[Pings](done, "stream.jitter"), Drip: find[Patience](done, "stream.drip"),
		Hold: find[Patience](done, "stream.hold"), HoldLong: find[Patience](done, "stream.hold_long"),
		RuLong: find[Patience](done, "stream.ru_long"), Down: find[Transfer](done, "stream.down"), Up: find[Transfer](done, "stream.up_voice"),
	}
}

func Verdicts(done []engine.Done) []engine.Verdict { return Judge(factsOf(done)) }

func where(p *Patience) string {
	if p.Broken < 2 {
		return "на запасном адресе"
	}
	return "на обоих запасных адресах"
}

func about(d time.Duration) string { return fmt.Sprintf("%d с", int(d.Round(time.Second).Seconds())) }

// Judge lists every finding, the worst first.
func Judge(f Facts) []engine.Verdict {
	var (
		out    []engine.Verdict
		tested int
	)
	add := func(code, status, title, detail string, evidence ...string) {
		out = append(out, engine.NewVerdict(code, status, title, detail, evidence...))
	}
	patience := func(p *Patience, cut, shaky func(*Patience)) {
		if p == nil {
			return
		}
		switch p.State {
		case Fine, Slow:
			tested++
		case Shaky:
			tested++
			shaky(p)
		case Cut:
			tested++
			cut(p)
		}
	}
	patience(f.Drip, func(p *Patience) {
		add("stream_cut", wire.StatusFail, "Длинный ответ обрывается", "Поток на 20 секунд прервался "+where(p)+", через "+about(p.After)+". Так пропадают ответы AI на полуслове", "stream.drip")
	}, func(p *Patience) {
		add("stream_unstable", wire.StatusWarn, "Длинный ответ иногда обрывается", "На одном адресе поток прервался, на втором дошёл целиком", "stream.drip")
	})
	if f.Drip != nil && f.Drip.State == Slow {
		add("stream_uneven", wire.StatusWarn, "Поток идёт рывками", "События дошли все, но с паузой дольше 2 секунд", "stream.drip")
	}
	quiet := func(typ, length string) (func(*Patience), func(*Patience)) {
		return func(p *Patience) {
				add("silence_cut", wire.StatusFail, "Тихое соединение обрывается", "Пока сервер думал "+length+", связь пропала "+where(p)+". Так теряются ответы AI, которые долго готовятся", typ)
			}, func(p *Patience) {
				add("silence_unstable", wire.StatusWarn, "Тихое соединение иногда обрывается", "На одном адресе связь пропала, на втором ответ дождались", typ)
			}
	}
	cut, shaky := quiet("stream.hold", "минуту")
	patience(f.Hold, cut, shaky)
	cut, shaky = quiet("stream.hold_long", "почти две минуты")
	patience(f.HoldLong, cut, shaky)
	patience(f.RuLong, func(p *Patience) {
		if p.Broken < 2 {
			add("ru_long_cut", wire.StatusWarn, "Соединение с Hub оборвалось", "Одно соединение прервалось через "+about(p.After)+". "+noSecond(p.Second), "stream.ru_long")
			return
		}
		detail := "Два соединения подряд оборвались, второе через " + about(p.After)
		if f.Drip != nil && f.Drip.State == Fine {
			detail += ". На запасном адресе поток дошёл целиком, значит дело в имени gosling-agency.ru"
		}
		add("ru_long_cut", wire.StatusFail, "Соединение с Hub долго не живёт", detail, "stream.ru_long", "stream.drip")
	}, func(p *Patience) {
		add("ru_long_unstable", wire.StatusWarn, "Соединение с Hub один раз оборвалось", "Второе выдержало все 20 запросов", "stream.ru_long")
	})
	transfer := func(t *Transfer, typ, cutCode, slowCode, what, norm string) {
		if t == nil {
			return
		}
		switch t.State {
		case Cut:
			tested++
			add(cutCode, wire.StatusFail, what+" обрывается", "Проверочный файл не прошёл целиком", typ)
		case Shaky:
			tested++
			add(cutCode, wire.StatusWarn, what+" иногда обрывается", "Первая попытка прервалась, вторая прошла", typ)
		case Slow:
			tested++
			add(slowCode, wire.StatusWarn, what+" медленная", fmt.Sprintf("%s Мбит/с. Норма: %s", engine.Decimal(t.Mbps), norm), typ)
		case Fine:
			tested++
		}
	}
	transfer(f.Down, "stream.down", "download_cut", "download_slow", "Загрузка", "8 МБ за 20 секунд")
	transfer(f.Up, "stream.up_voice", "upload_cut", "upload_slow", "Отправка", "голосовое на 2 МБ за 16 секунд")
	var swell []string
	for _, x := range []struct {
		t   *Transfer
		typ string
	}{{f.Down, "stream.down"}, {f.Up, "stream.up_voice"}} {
		if x.t != nil && x.t.Known && x.t.Swell > swellLimit {
			swell = append(swell, x.typ)
		}
	}
	if len(swell) > 0 {
		add("bufferbloat", wire.StatusWarn, "Под нагрузкой всё начинает тормозить", "Пока что-то качается или отправляется, остальные запросы ждут на 0,3 секунды дольше", append(swell, "stream.jitter")...)
	}
	if p := f.Pings; p != nil && p.Sent > 0 {
		tested++
		switch {
		case p.Loss() > lossLimit:
			status := wire.StatusWarn
			if p.Lost*2 > p.Sent {
				status = wire.StatusFail
			}
			add("requests_lost", status, "Часть запросов теряется", fmt.Sprintf("Без ответа %d из %d", p.Lost, p.Sent), "stream.jitter")
		case p.Jitter() > jitterLimit:
			add("jitter_high", wire.StatusWarn, "Отклик скачет", fmt.Sprintf("Обычно %d мс, а худшие запросы %d мс", p.P(50).Milliseconds(), p.P(95).Milliseconds()), "stream.jitter")
		}
	}
	passed, missed := steps(f)
	all := []string{"stream.jitter", "stream.drip", "stream.hold", "stream.hold_long", "stream.ru_long", "stream.down", "stream.up_voice"}
	switch {
	case len(out) > 0:
		return engine.BySeverity(out)
	case spareSilent(f):
		add("stream_unknown", wire.StatusUnknown, "Поток не проверен", "Запасные адреса не ответили или заняты, вывода нет", all...)
	case tested == 0:
		add("stream_unknown", wire.StatusUnknown, "Поток не проверен", "Данных для вывода не хватило", all...)
	case len(missed) > 0:
		add("stream_partial", wire.StatusUnknown, "Поток проверен не полностью", "Прошли: "+strings.Join(passed, ", ")+". Не проверены: "+strings.Join(missed, ", "), all...)
	default:
		add("stream_ok", wire.StatusOK, "Длинные ответы и передача в порядке", fineText(f), all...)
	}
	return out
}

// steps lists what has passed and what was not measured: our server was busy, a name
// did not answer, or the check was stopped. Only the steps of the started suite count.
func steps(f Facts) (passed, missed []string) {
	add := func(name string, ok bool) {
		if ok {
			passed = append(passed, name)
		} else {
			missed = append(missed, name)
		}
	}
	quiet := func(p *Patience) bool { return p != nil && p.State == Fine }
	moved := func(t *Transfer) bool { return t != nil && t.State == Fine }
	if f.HoldLong != nil {
		add("почти две минуты тишины", quiet(f.HoldLong))
	}
	if f.HoldLong == nil || f.Drip != nil || f.Hold != nil {
		add("поток на 20 секунд", quiet(f.Drip))
		add("минута тишины", quiet(f.Hold))
		add("одно соединение с Hub 20 секунд", quiet(f.RuLong))
		add("загрузка 8 МБ", moved(f.Down))
		add("отправка 2 МБ", moved(f.Up))
		add("ровность отклика", f.Pings != nil && f.Pings.Sent > 0)
	}
	return passed, missed
}

// spareSilent: the .ru check alone does not prove that streams work.
func spareSilent(f Facts) bool {
	seen, fine := 0, 0
	for _, p := range []*Patience{f.Drip, f.Hold, f.HoldLong} {
		if p != nil {
			seen++
			if p.State == Fine {
				fine++
			}
		}
	}
	return seen > 0 && fine == 0
}

func fineText(f Facts) string {
	if f.HoldLong != nil && f.Drip == nil {
		return "Ответ дошёл после почти двух минут тишины"
	}
	text := "Поток, минута тишины и файлы проходят целиком"
	if f.Down != nil && f.Up != nil && f.Down.State == Fine && f.Up.State == Fine {
		text += fmt.Sprintf(". Вниз %.0f Мбит/с, вверх %.0f Мбит/с", f.Down.Mbps, f.Up.Mbps)
	}
	return text
}
