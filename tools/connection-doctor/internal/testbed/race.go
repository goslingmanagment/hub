//go:build race && arm64

package testbed

import (
	"runtime"
	"sync"
	"testing"
)

var narrow sync.Mutex

// Narrow runs f, which creates a network stack of gVisor, as if the computer had
// one core. Under the race detector on arm64 a slip in gVisor's assembler
// (pkg/sync/race_arm64.s) makes every worker of the stack spin instead of sleep;
// this way there is one worker. Normal builds are not affected.
func Narrow(f func()) {
	narrow.Lock()
	defer narrow.Unlock()
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	f()
}

// Parallel leaves tests with several stacks one after another here: a dozen
// spinning workers would starve the one core that Narrow leaves.
func Parallel(*testing.T) {}
