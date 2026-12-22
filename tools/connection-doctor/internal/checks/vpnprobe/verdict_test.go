package vpnprobe

import (
	"testing"
	"time"

	"connection-doctor/internal/wire"
)

func TestJudge(t *testing.T) {
	good := Facts{Node: "vpn-test", Mode: "wg", Underlay: UnderlayDirect, Pinged: 3, Answered: 3, Handshake: true, Echo: true, Sent: 30, SmallFits: true, BigFits: true, MTUTested: true, Down: Transfer{Tried: true, OK: true}, Up: Transfer{Tried: true, OK: true}}
	for name, c := range map[string]struct {
		edit   func(*Facts)
		code   string
		status string
	}{
		"fine":                     {func(*Facts) {}, CodeOK, wire.StatusOK},
		"one ping lost":            {func(f *Facts) { f.Lost = 1 }, CodeOK, wire.StatusOK},
		"two lost":                 {func(f *Facts) { f.Lost = 2 }, CodeLossy, wire.StatusWarn},
		"silent tail":              {func(f *Facts) { f.Lost, f.Tail = 9, 9 }, CodeCut, wire.StatusFail},
		"no big packets":           {func(f *Facts) { f.BigFits, f.Down.OK = false, false }, CodeMTU, wire.StatusFail},
		"nothing fits":             {func(f *Facts) { f.BigFits, f.SmallFits = false, false }, CodeOK, wire.StatusOK},
		"transfer kills it":        {func(f *Facts) { f.Down.OK, f.DeadAfter = false, true }, CodeCut, wire.StatusFail},
		"transfer fails":           {func(f *Facts) { f.Up.OK = false }, CodeLossy, wire.StatusFail},
		"no echo":                  {func(f *Facts) { f.Echo = false }, CodeHandshake, wire.StatusFail},
		"no handshake":             {func(f *Facts) { f.Handshake, f.Echo = false, false }, CodeNoHandshake, wire.StatusFail},
		"no handshake, no pings":   {func(f *Facts) { f.Handshake, f.Echo, f.Answered = false, false, 0 }, CodeDown, wire.StatusFail},
		"the system cannot ping":   {func(f *Facts) { f.Handshake, f.Echo, f.Answered, f.Pinged = false, false, 0, 0 }, CodeNoHandshake, wire.StatusFail},
		"closed":                   {func(f *Facts) { f.Handshake, f.Echo, f.Refused = false, false, true }, CodePortClosed, wire.StatusFail},
		"through a foreign VPN":    {func(f *Facts) { f.Handshake, f.Echo, f.Underlay = false, false, UnderlayForeign }, CodeNoHandshake, wire.StatusWarn},
		"fine, but a foreign VPN":  {func(f *Facts) { f.Underlay = UnderlayForeign }, CodeOK, wire.StatusOK},
		"Hub gave no key":          {func(f *Facts) { *f = Facts{Trouble: "x"} }, CodeUnknown, wire.StatusUnknown},
		"stopped after a good run": {func(f *Facts) { f.Trouble = "x" }, CodeUnknown, wire.StatusUnknown},
	} {
		f := good
		c.edit(&f)
		if v := Judge(f); v.Code != c.code || v.Status != c.status {
			t.Errorf("%s: %s %s", name, v.Code, v.Status)
		}
	}
	for want, p := range map[string]*Prod{
		"": {Listening: true, Fresh: true}, "vpn_prod_down": {Fresh: true}, "vpn_prod_idle": {Listening: true}, "vpn_prod_unknown": {Listening: true, Fresh: true, Age: time.Hour},
	} {
		if v, _ := JudgeProd(Facts{Prod: p}); v.Code != want {
			t.Errorf("%+v: %q", *p, v.Code)
		}
	}
}
