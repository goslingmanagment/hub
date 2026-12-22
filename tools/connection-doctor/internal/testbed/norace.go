//go:build !race || !arm64

package testbed

import "testing"

// Narrow only matters to the race detector on arm64: see race.go.
func Narrow(f func()) { f() }

// Parallel is t.Parallel: see race.go.
func Parallel(t *testing.T) { t.Parallel() }
