//go:build !nowebview && (windows || darwin)

package ui

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"connection-doctor/internal/app"
)

// The page built from ../../ui. Only dist/.keep is in the repository, so the
// module compiles before the page is built.
//
//go:embed all:dist
var dist embed.FS

// The page talks to this program and to nothing else.
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"

const (
	windowWidth  = 940
	windowHeight = 760
	minWidth     = 640
	minHeight    = 480
)

// web is the window drawn by the web view of the system.
type web struct {
	config  app.Config
	app     *app.App
	bridge  *Bridge
	wails   *application.App
	window  *application.WebviewWindow
	dir     string // what the web view keeps while the window is open
	title   string
	cancel  context.CancelFunc
	stopped sync.Once
	asking  atomic.Bool
	closing atomic.Bool // the person has agreed to close, or nothing is lost
	plain   atomic.Bool // the plain window has taken over
}

// Wails shows the window and returns the exit code when it is closed. Without a
// web view it opens the plain window instead, where there is one.
func Wails(c app.Config) int {
	release, first := c.Platform.Lock()
	defer release()
	if !first {
		return alreadyRunning()
	}
	page, err := fs.Sub(dist, "dist")
	if err == nil {
		_, err = fs.Stat(page, "index.html")
	}
	if err != nil || !webViewReady(c.Platform) {
		return withoutWebView(c)
	}
	data, err := c.Platform.DataDir()
	if err != nil {
		data = filepath.Join(os.TempDir(), "ChatGoose Doctor")
	}
	w := &web{config: c, dir: filepath.Join(data, "webview")}
	os.RemoveAll(w.dir) // a crash may have left it
	return w.run(page)
}

func (w *web) run(page fs.FS) int {
	// Wails would replace the program with another file when it finds this.
	os.Unsetenv("WAILS_UPDATER_HELPER")

	c := w.config
	c.UI = "wails"
	w.app = app.New(c)
	w.bridge = newBridge(w.app, w)
	ctx, cancel := context.WithCancel(context.Background())
	w.cancel = cancel

	w.wails = application.New(application.Options{
		Name:         "ChatGoose Doctor",
		Services:     []application.Service{application.NewService(w.bridge)},
		Assets:       application.AssetOptions{Handler: http.FileServerFS(page), Middleware: harden, DisableLogging: true},
		Logger:       slog.New(slog.DiscardHandler),
		ErrorHandler: w.failed,
		ShouldQuit:   w.mayClose,
		OnShutdown:   w.stop,
		// Its own handler asks the question of mayClose; a signal must just end the program.
		DisableDefaultSignalHandler: true,
		Mac:                         application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
		Windows: application.WindowsOptions{
			WndClass:            webClassName,
			WebviewUserDataPath: w.dir,
			// Wails turns SmartScreen of the web view off with this same switch. By the
			// description of WebView2 the last one given counts, so this one should
			// leave SmartScreen alone. Not yet seen on a live Windows.
			AdditionalBrowserArgs: []string{"--disable-features=Translate"},
		},
	})
	setMenu(w.wails)

	w.title = w.app.View().Title()
	w.window = w.wails.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: "main", Title: w.title, URL: "/",
		Width: windowWidth, Height: windowHeight, MinWidth: minWidth, MinHeight: minHeight,
		BackgroundColour: paper(),
		// What is not on this list is allowed by Wails without a question.
		Permissions: map[application.PermissionType]application.Permission{
			application.PermissionMicrophone:    application.PermissionDeny,
			application.PermissionCamera:        application.PermissionDeny,
			application.PermissionGeolocation:   application.PermissionDeny,
			application.PermissionNotifications: application.PermissionDeny,
			application.PermissionClipboardRead: application.PermissionDeny,
		},
	})
	w.window.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if !w.mayClose() {
			e.Cancel()
		}
	})
	// The checks start when the page can show them. Until then the plain window can
	// still take over without a second copy of everything.
	var started sync.Once
	late := time.AfterFunc(webViewPatience, w.takeOver)
	w.window.OnWindowEvent(events.Common.WindowRuntimeReady, func(*application.WindowEvent) {
		started.Do(func() {
			if !late.Stop() {
				return
			}
			w.app.Start(ctx, true)
			w.changed()
			go w.bridge.watch(ctx, w.changed)
		})
	})

	err := w.wails.Run() // on macOS the program ends inside
	w.stop()
	w.sweep()
	if err != nil {
		return 1
	}
	return 0
}

func (w *web) changed() {
	if t := w.app.View().Title(); t != w.title {
		w.title = t
		w.window.SetTitle(t)
	}
	w.wails.Event.Emit("changed")
}

// harden adds the policy to every answer. The page loads its own files and calls
// Go; it has no other business.
func harden(next http.Handler) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		h := rw.Header()
		h.Set("Content-Security-Policy", policy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(rw, r)
	})
}

// --- Closing ---

// mayClose answers at once: it may run on the thread that would draw the question.
func (w *web) mayClose() bool {
	if w.closing.Load() || !w.app.Unsent() {
		w.closing.Store(true)
		return true
	}
	if w.asking.CompareAndSwap(false, true) {
		go w.askToClose()
	}
	return false
}

func (w *web) askToClose() {
	d := w.wails.Dialog.Question().SetTitle("ChatGoose Doctor").SetMessage(w.app.CloseQuestion()).AttachToWindow(w.window)
	yes := d.AddButton("Закрыть").OnClick(func() {
		w.closing.Store(true)
		go w.wails.Quit()
	})
	no := d.AddButton("Не закрывать").OnClick(func() { w.asking.Store(false) })
	d.SetDefaultButton(yes)
	d.SetCancelButton(no)
	d.Show()
}

// stop ends everything: sockets, subscriptions and timers.
func (w *web) stop() {
	w.stopped.Do(func() {
		w.cancel()
		done := make(chan struct{})
		go func() { w.app.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	})
}

// sweep removes the folder of the web view. Its processes need a moment to let go.
func (w *web) sweep() {
	for range 10 {
		if os.RemoveAll(w.dir) == nil {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// --- When the web view does not work ---

// failed gets every complaint of Wails. After a fatal one Wails ends the program as
// soon as this call returns, so the plain window lives inside it.
func (w *web) failed(err error) {
	if fatal := (*application.FatalError)(nil); errors.As(err, &fatal) {
		w.openPlain()
	}
}

// takeOver opens the plain window when the page has not come up in time.
func (w *web) takeOver() {
	w.window.Hide()
	w.openPlain()
}

// openPlain never returns: the program ends together with the plain window.
func (w *web) openPlain() {
	if !w.plain.CompareAndSwap(false, true) {
		select {}
	}
	w.stop()
	code := withoutWebView(w.config)
	w.sweep()
	os.Exit(code)
}

// --- What the page asks from the system ---

func (w *web) Copy(text string) bool { return w.wails.Clipboard.SetText(text) }

func (w *web) Clipboard() string {
	text, _ := w.wails.Clipboard.Text()
	return text
}

func (w *web) Save(name string, body []byte) (bool, error) {
	path, err := w.wails.Dialog.SaveFile().SetFilename(name).AddFilter("JSON", "*.json").AttachToWindow(w.window).PromptForSingleSelection()
	if err != nil && strings.Contains(err.Error(), "cancelled") {
		return false, nil
	}
	if err != nil || path == "" {
		return false, err
	}
	return true, os.WriteFile(path, body, 0o600)
}

func (w *web) Open(url string) error { return openURL(url) }
