//go:build !windows && (nowebview || !darwin)

package main

import (
	"fmt"
	"os"

	"connection-doctor/internal/app"
)

func window(app.Config) int {
	fmt.Fprintln(os.Stderr, "This build has no window. Use --headless --suite network,previews --json report.json")
	return 2
}
