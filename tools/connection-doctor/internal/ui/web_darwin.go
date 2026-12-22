//go:build !nowebview

package ui

import (
	"fmt"
	"math"
	"os"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"connection-doctor/internal/app"
	"connection-doctor/internal/platform"
)

const webClassName = ""

// WKWebView is a part of macOS and there is no other window to open instead.
const webViewPatience = math.MaxInt64

func webViewReady(platform.Platform) bool { return true }

func withoutWebView(app.Config) int {
	fmt.Fprintln(os.Stderr, app.NoWindow+". Use --headless --suite network,previews --json report.json")
	return 1
}

// alreadyRunning says so in a dialog: the first copy cannot be raised from here.
func alreadyRunning() int {
	a := application.New(application.Options{Name: "ChatGoose Doctor"})
	a.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		d := a.Dialog.Info().SetTitle("ChatGoose Doctor").SetMessage(app.AlreadyRunning)
		d.AddButton("Понятно").SetAsDefault().OnClick(func() { go a.Quit() })
		d.Show()
	})
	if err := a.Run(); err != nil {
		return 1
	}
	return 0
}

func openURL(url string) error { return application.Get().Browser.OpenURL(url) }

// paper is painted by WKWebView itself, from color-scheme of the page.
func paper() application.RGBA { return application.RGBA{} }

// setMenu keeps what a Mac program must have: copying, closing and quitting work
// from the keyboard only through the menu.
func setMenu(a *application.App) {
	bar := a.NewMenu()
	add := func(m *application.Menu, role application.Role, label string) {
		m.AddRole(role)
		m.FindByRole(role).SetLabel(label)
	}
	own := bar.AddSubmenu("ChatGoose Doctor")
	add(own, application.Hide, "Скрыть ChatGoose Doctor")
	add(own, application.HideOthers, "Скрыть остальные")
	own.AddSeparator()
	add(own, application.Quit, "Завершить ChatGoose Doctor")
	edit := bar.AddSubmenu("Правка")
	add(edit, application.Undo, "Отменить")
	add(edit, application.Redo, "Повторить")
	edit.AddSeparator()
	add(edit, application.Cut, "Вырезать")
	add(edit, application.Copy, "Скопировать")
	add(edit, application.Paste, "Вставить")
	add(edit, application.SelectAll, "Выбрать все")
	window := bar.AddSubmenu("Окно")
	add(window, application.Minimise, "Свернуть")
	add(window, application.CloseWindow, "Закрыть")
	a.Menu.Set(bar)
}
