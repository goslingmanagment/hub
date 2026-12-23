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
	if v.Fault {
		return "Записываю сбой…"
	}
	switch v.Wizard {
	case abdiff.StageBefore:
		return "Шаг 1 из 2: запоминаю сеть как есть. VPN пока не трогайте"
	case abdiff.StageOffer:
		return "Сеть запомнил. Проверить VPN-туннель до переключения? Это минута на сервер. Или пропустите этот шаг"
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
	switch v.Wizard {
	case abdiff.StageOffer:
		return "Пропустить"
	case abdiff.StageWait, abdiff.StageRemind:
		return "Проверить второй шаг"
	}
	return "До и после VPN"
}

// TunnelButton is the caption of the button that has our VPN servers tried, empty when
// the comparison does not offer it now.
func (v View) TunnelButton() string {
	if v.Wizard == abdiff.StageOffer {
		return "Проверить VPN-туннель"
	}
	return ""
}

// AsksToGoOn tells whether the comparison waits for a person: its button works then.
func (v View) AsksToGoOn() bool {
	return v.Wizard == abdiff.StageOffer || v.Wizard == abdiff.StageWait || v.Wizard == abdiff.StageRemind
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
	case d.State == wire.DeliverySpent:
		return "Код исчерпан, Hub по нему отчёты больше не берёт. Попросите новую ссылку. Готовые отчёты остались в списке"
	}
	line := "Код принят, отчётов ещё нет"
	switch {
	case d.State == wire.DeliveryRetry && d.Daily:
		line = fmt.Sprintf("Hub на сегодня больше не берёт отчётов. Ждут отправки: %d, повторю сам", d.Pending)
	case d.State == wire.DeliveryRetry:
		line = fmt.Sprintf("Ещё не отправлено: %d. Повторяю сам", d.Pending)
	case !d.SentAt.IsZero():
		line = "Отправлено в Hub в " + d.SentAt.Format(clock)
	case d.Rejected > 0:
		line = ""
	}
	if d.Rejected > 0 {
		line = strings.TrimSpace(fmt.Sprintf("Hub не принял отчётов: %d. Найдите их в списке и сохраните. %s", d.Rejected, line))
	}
	return line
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
	closeQuestion  = "Отчёт ещё не ушёл. Закрыть программу? Он отправится при следующем запуске с тем же кодом."
	closeMemory    = "Отчёт ещё не ушёл, а сохранить его на диск не вышло: вместе с окном он пропадёт. Закрыть программу?"
	closeHopeless  = "Есть отчёты, которые Hub не взял: код больше не действует. Нужные сохраните сейчас. Закрыть программу?"
	AlreadyRunning = "ChatGoose Doctor уже открыт."
	BadTicket      = "Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."
	NoWindow       = "Не удалось открыть окно"
	Copied         = "Отчёт скопирован"
	CopyFailed     = "Буфер обмена занят, попробуйте ещё раз"
	Saved          = "Отчёт сохранён"
	SaveFailed     = "Не удалось сохранить файл"
	NoReport       = "Этого отчёта уже нет в списке. Выберите другой"
	OpenFailed     = "Не удалось открыть браузер. Откройте ссылку из сообщения ещё раз"
)

// FileName is offered for the saved report.
func (k Kept) FileName() string {
	return "chatgoose-doctor-" + k.At.Format("2006-01-02-150405") + "-" + k.Suite + ".json"
}

// AsksForCode tells whether the window shows the field for the code.
func (v View) AsksForCode() bool { return v.Ticket == "" || v.hopeless() }
