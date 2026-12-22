//go:build !nowebview && (windows || darwin)

package main

import (
	"connection-doctor/internal/app"
	"connection-doctor/internal/ui"
)

func window(c app.Config) int { return ui.Wails(c) }
