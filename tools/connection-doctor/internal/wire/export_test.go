package wire

import (
	"context"
	"time"
)

// Delays plays n delivery rounds on a virtual clock and returns the pauses.
func Delays(s *Sender, n int) []time.Duration {
	now := time.Now()
	s.now = func() time.Time { return now }
	var out []time.Duration
	for range n {
		d := s.round(context.Background())
		out = append(out, d)
		now = now.Add(d)
	}
	return out
}
