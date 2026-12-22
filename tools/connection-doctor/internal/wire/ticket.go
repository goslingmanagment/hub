package wire

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strings"
)

var (
	reTicket = regexp.MustCompile(`(?i)(?:^|[^A-Z0-9])(CGD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})(?:-([a-z]+))?(?:[^A-Z0-9-]|-|$)`)
	reSuiteQ = regexp.MustCompile(`(?i)[&#?]suite=([a-z]+)`)
)

// ParseTicket finds a ticket and an optional preset in a pasted code, a full
// /d/ link or a downloaded file name, including the "(1)" and " (2)" suffixes
// browsers add to repeated downloads. Unknown presets are ignored.
func ParseTicket(s string) (ticket, preset string) {
	m := reTicket.FindStringSubmatch(s)
	if m == nil {
		return "", ""
	}
	ticket = strings.ToUpper(m[1])
	if p := strings.ToLower(m[2]); KnownPreset(p) {
		preset = p
	}
	if q := reSuiteQ.FindStringSubmatch(s); q != nil && KnownPreset(strings.ToLower(q[1])) {
		preset = strings.ToLower(q[1])
	}
	return ticket, preset
}

// TicketFromArgv0 reads the ticket from the name of the running file. Only the
// last path element counts: a folder name must not supply a code.
func TicketFromArgv0(argv0 string) (ticket, preset string) {
	return ParseTicket(argv0[strings.LastIndexAny(argv0, `/\`)+1:])
}

// TicketHash is the only trace of a ticket that reaches the disk.
func TicketHash(ticket string) string {
	sum := sha256.Sum256([]byte(ticket))
	return hex.EncodeToString(sum[:])
}

// TicketHint is what the window may show: enough to tell two codes apart.
func TicketHint(ticket string) string {
	if len(ticket) < 8 {
		return ""
	}
	return ticket[:8] + "-…"
}
