package app

import (
	"fmt"
	"strings"
	"time"

	"connection-doctor/internal/checks/abdiff"
	"connection-doctor/internal/wire"
)

// The window and the terminal only print these strings; all wording lives here.

func duration(d time.Duration) string {
	d = d.Round(time.Second)
	if d < time.Minute {
		return fmt.Sprintf("%d с", int(d.Seconds()))
	}
	if d < time.Hour {
		return fmt.Sprintf("%d мин %d с", int(d.Minutes()), int(d.Seconds())%60)
	}
	return fmt.Sprintf("%d ч %d мин", int(d.Hours()), int(d.Minutes())%60)
}

const clock = "15:04"

func (v View) Title() string {
	t := "ChatGoose Doctor " + v.Version
	if v.Subject != "" {
		t += ", " + v.Subject
	}
	return t
}

// Status is the main line of the window.
func (v View) Status(now time.Time) string {
	switch v.Wizard {
	case abdiff.StageBefore:
		return "Шаг 1 из 2: запоминаю сеть как есть. VPN пока не трогайте"
	case abdiff.StageProbe:
		return "Шаг 1 из 2: " + v.Busy + ". VPN пока не трогайте"
	case abdiff.StageWait:
		return "Теперь включите или выключите VPN. Я сам замечу и проверю снова"
	case abdiff.StageRemind:
		return "Пока ничего не изменилось. Если VPN уже переключён, нажмите «Проверить второй шаг»"
	case abdiff.StageAfter:
		return "Шаг 2 из 2: проверяю сеть после переключения"
	case abdiff.StagePost:
		return "Почти готово: ещё две минуты слежу, не пропадёт ли Hub"
	}
	w := v.Watch
	if !w.Outage.IsZero() {
		return "Обрыв: Hub не отвечает " + duration(now.Sub(w.Outage))
	}
	if v.Busy != "" {
		return v.Busy + "…"
	}
	if w.Since.IsZero() {
		return "Готов к проверке"
	}
	s := fmt.Sprintf("Связь есть. Дежурю с %s. Обрывов: %d", w.Since.Format(clock), w.Outages)
	if w.Previews != "" {
		s += ". " + w.Previews
	} else {
		s += ". Снимаю первые данные…"
	}
	return s
}

var presetTitles = map[string]string{
	"outage": "Дежурство", "chatter": "Смена чаттера", "onboarding": "Компьютер новичка", "contentops": "ContentOps", "vpn": "Сравнение с VPN",
}

// PresetTitle says what the window does by itself.
func (v View) PresetTitle() string { return presetTitles[v.Preset] }

// UpdateLine offers a newer version, or is empty.
func (v View) UpdateLine() string {
	if v.UpdateVersion == "" {
		return ""
	}
	return "Вышла новая версия " + v.UpdateVersion
}

// UpdateButton is the caption of the button that opens the download page.
func (v View) UpdateButton() string {
	if v.UpdateVersion == "" {
		return ""
	}
	return "Скачать версию " + v.UpdateVersion
}

// WizardButton is the caption of the VPN button.
func (v View) WizardButton() string {
	if v.Wizard == abdiff.StageWait || v.Wizard == abdiff.StageRemind {
		return "Проверить второй шаг"
	}
	return "До и после VPN"
}

// DeliveryLine says where the reports are.
func (v View) DeliveryLine() string {
	d := v.Delivery
	switch {
	case v.Revoked:
		return "Ссылка больше не действует, попросите новую. Проверки продолжаются"
	case v.Ticket == "" && v.Held == 0:
		return "Без кода отчёты остаются на этом компьютере"
	case v.Ticket == "":
		return fmt.Sprintf("Готовых отчётов: %d. Вставьте код из ссылки, и я их отправлю", v.Held)
	case d.State == wire.DeliveryRejected:
		return "Hub не принял отчёт. Сохраните его кнопкой «Сохранить .json»"
	case d.State == wire.DeliveryRetry:
		return fmt.Sprintf("Ещё не отправлено: %d. Повторяю сам", d.Pending)
	case !d.SentAt.IsZero():
		return "Отправлено в Hub в " + d.SentAt.Format(clock)
	}
	return "Код принят, отчётов ещё нет"
}

// Journal lists the findings, the newest on top.
func (v View) Journal() string {
	if len(v.Lines) == 0 {
		return "Первые результаты появятся через минуту."
	}
	var b strings.Builder
	for i := len(v.Lines) - 1; i >= 0; i-- {
		l := v.Lines[i]
		for j, t := range l.Text {
			lead := "       "
			if j == 0 {
				lead = l.At.Format(clock) + "  "
			}
			b.WriteString(lead + t + "\r\n")
		}
		b.WriteString("\r\n")
	}
	return strings.TrimRight(b.String(), "\r\n")
}

// About is the explanation above the JSON.
const About = "Это весь отчёт целиком, до последнего байта. Кроме него в запросе уходит только код из вашей ссылки."

const (
	CloseQuestion  = "Отчёт ещё не ушёл. Закрыть программу? Он отправится при следующем запуске с тем же кодом."
	AlreadyRunning = "ChatGoose Doctor уже открыт."
	BadTicket      = "Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."
	NoWindow       = "Не удалось открыть окно"
	Copied         = "Отчёт скопирован"
	CopyFailed     = "Буфер обмена занят, попробуйте ещё раз"
	Saved          = "Отчёт сохранён"
	SaveFailed     = "Не удалось сохранить файл"
	OpenFailed     = "Не удалось открыть браузер. Откройте ссылку из сообщения ещё раз"
)

// FileName is offered for the saved report.
func FileName(now time.Time) string {
	return "chatgoose-doctor-" + now.Format("2006-01-02-1504") + ".json"
}

// AsksForCode tells whether the window shows the field for the code.
func (v View) AsksForCode() bool { return v.Ticket == "" || v.Revoked }
