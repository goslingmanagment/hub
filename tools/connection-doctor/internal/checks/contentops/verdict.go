package contentops

import (
	"fmt"

	"connection-doctor/internal/checks/stream"
	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

// Facts are everything the verdicts depend on; nil means not measured.
type Facts struct {
	Reach    *bool
	Health   *Health
	Response *Response
	Download *Download
	Upload   *Speed
}

func find[T any](done []engine.Done, typ string) *T {
	if v, ok := engine.Find[T](done, typ); ok {
		return &v
	}
	return nil
}

func Verdicts(done []engine.Done) []engine.Verdict {
	return Judge(Facts{
		Reach: find[bool](done, "cops.reach"), Health: find[Health](done, "cops.health"), Response: find[Response](done, "cops.rtt"),
		Download: find[Download](done, "cops.download"), Upload: find[Speed](done, "cops.upload"),
	})
}

// Judge lists every finding, the worst first.
func Judge(f Facts) []engine.Verdict {
	var out []engine.Verdict
	add := func(code, status, title, detail string, evidence ...string) {
		out = append(out, engine.NewVerdict(code, status, title, detail, evidence...))
	}
	open := f.Reach != nil && *f.Reach || f.Health != nil && f.Health.Reached
	switch {
	case f.Reach == nil && f.Health == nil:
	case !open:
		add("cops_unreachable", wire.StatusFail, "ContentOps недоступен", "Соединение с ним не открывается", "cops.reach", "cops.health")
	case f.Health != nil && f.Health.Reached && !f.Health.OK:
		add("cops_unhealthy", wire.StatusFail, "ContentOps сообщает о неполадке", fmt.Sprintf("Сеть в порядке, сервер ответил кодом %d. Чинить надо на сервере", f.Health.Status), "cops.health")
	case f.Health != nil && !f.Health.Reached:
		add("cops_unhealthy", wire.StatusFail, "ContentOps не отвечает на запросы", "Соединение открывается, а ответа нет", "cops.reach", "cops.health")
	}
	if d := f.Download; d != nil && d.State == stream.Cut {
		add("cops_download_cut", wire.StatusFail, "Загрузка с ContentOps обрывается", "Проверочный документ не дошёл до конца", "cops.download")
	}
	if r := f.Response; r != nil && open {
		switch {
		case r.Pings.Lost > 0:
			add("cops_slow_link", wire.StatusWarn, "Часть запросов к ContentOps теряется", fmt.Sprintf("Без ответа %d из %d", r.Pings.Lost, r.Pings.Sent), "cops.rtt")
		case r.Extra() > extraLimit:
			add("cops_slow_link", wire.StatusWarn, "ContentOps отвечает медленно", fmt.Sprintf("Путь за нашим сервером добавляет %d мс. От вашего интернета это не зависит", r.Extra().Milliseconds()), "cops.rtt", "stream.jitter")
		}
	}
	if u := f.Upload; u != nil {
		switch {
		case u.State == stream.Cut:
			add("cops_upload_failed", wire.StatusFail, "Отправка файлов обрывается", fmt.Sprintf("Прошло %d из %d проверочных файлов по 2 МБ", u.Files, uploads), "cops.upload")
		case u.Chunk() > chunkNorm:
			add("cops_upload_slow", wire.StatusWarn, "Файлы будут загружаться долго", fmt.Sprintf("Каждые 50 МБ займут примерно %s, скорость %s Мбит/с. %s", span(u.Chunk()), engine.Decimal(u.Mbps), Unmeasured), "cops.upload", "cops.estimate")
		}
	}
	all := []string{"cops.reach", "cops.health", "cops.rtt", "cops.download", "cops.upload", "cops.estimate"}
	switch {
	case len(out) > 0:
		return engine.BySeverity(out)
	case !open:
		add("cops_unknown", wire.StatusUnknown, "ContentOps не проверен", "Проверка остановлена раньше времени", all...)
	case f.Upload == nil || f.Upload.Chunk() == 0:
		add("cops_unknown", wire.StatusUnknown, "ContentOps открывается, скорость не измерена", "Запасные адреса, через которые измеряем отправку, не ответили", all...)
	default:
		add("cops_ok", wire.StatusOK, "ContentOps в порядке", fmt.Sprintf("Каждые 50 МБ займут примерно %s, скорость %s Мбит/с. %s", span(f.Upload.Chunk()), engine.Decimal(f.Upload.Mbps), Unmeasured), all...)
	}
	return out
}
