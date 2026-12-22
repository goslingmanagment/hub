//go:build !nowebview

package ui

import (
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"

	"connection-doctor/internal/app"
	"connection-doctor/internal/platform"
)

// A cold start of WebView2 on an old disk takes several seconds.
const webViewPatience = 30 * time.Second

// webViewReady looks for WebView2 before Wails does: Wails would offer to
// download it, and Doctor installs nothing.
func webViewReady(p platform.Platform) bool {
	_, err := p.WebView()
	return err == nil
}

func withoutWebView(c app.Config) int { return basicWindow(c) }

// The menu is for macOS only.
func setMenu(*application.App) {}

// paper is the background until the page is drawn: --paper of ui/src/app.css.
func paper() application.RGBA {
	if w32.IsCurrentlyDarkMode() {
		return application.NewRGB(0x1c, 0x1b, 0x17)
	}
	return application.NewRGB(0xf7, 0xf3, 0xea)
}
