package vpnprobe

import (
	"strings"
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
		"fine":                      {func(*Facts) {}, CodeOK, wire.StatusOK},
		"one ping lost":             {func(f *Facts) { f.Lost = 1 }, CodeOK, wire.StatusOK},
		"two lost":                  {func(f *Facts) { f.Lost = 2 }, CodeLossy, wire.StatusWarn},
		"silent tail":               {func(f *Facts) { f.Lost, f.Tail = 9, 9 }, CodeCut, wire.StatusFail},
		"no big packets":            {func(f *Facts) { f.BigFits, f.Down.OK = false, false }, CodeMTU, wire.StatusFail},
		"nothing fits, file passes": {func(f *Facts) { f.BigFits, f.SmallFits = false, false }, CodeTiny, wire.StatusWarn},
		"nothing fits at all":       {func(f *Facts) { f.BigFits, f.SmallFits, f.Down.OK = false, false, false }, CodeTiny, wire.StatusFail},
		"nothing fits, no file":     {func(f *Facts) { f.BigFits, f.SmallFits, f.Down, f.Up = false, false, Transfer{}, Transfer{} }, CodeTiny, wire.StatusFail},
		"nothing fits, then dead":   {func(f *Facts) { f.BigFits, f.SmallFits, f.Down.OK, f.DeadAfter = false, false, false, true }, CodeCut, wire.StatusFail},
		"transfer kills it":         {func(f *Facts) { f.Down.OK, f.DeadAfter = false, true }, CodeCut, wire.StatusFail},
		"transfer fails":            {func(f *Facts) { f.Up.OK = false }, CodeLossy, wire.StatusFail},
		"no echo":                   {func(f *Facts) { f.Echo = false }, CodeHandshake, wire.StatusFail},
		"no handshake":              {func(f *Facts) { f.Handshake, f.Echo = false, false }, CodeNoHandshake, wire.StatusFail},
		"no handshake, no pings":    {func(f *Facts) { f.Handshake, f.Echo, f.Answered = false, false, 0 }, CodeDown, wire.StatusFail},
		"the system cannot ping":    {func(f *Facts) { f.Handshake, f.Echo, f.Answered, f.Pinged = false, false, 0, 0 }, CodeNoHandshake, wire.StatusFail},
		"closed":                    {func(f *Facts) { f.Handshake, f.Echo, f.Refused = false, false, true }, CodePortClosed, wire.StatusFail},
		"through a foreign VPN":     {func(f *Facts) { f.Handshake, f.Echo, f.Underlay = false, false, UnderlayForeign }, CodeNoHandshake, wire.StatusWarn},
		"fine, but a foreign VPN":   {func(f *Facts) { f.Underlay = UnderlayForeign }, CodeOK, wire.StatusOK},
		"Hub gave no key":           {func(f *Facts) { *f = Facts{Trouble: "x"} }, CodeUnknown, wire.StatusUnknown},
		"stopped after a good run":  {func(f *Facts) { f.Trouble = "x" }, CodeUnknown, wire.StatusUnknown},
	} {
		f := good
		c.edit(&f)
		if v := Judge(f); v.Code != c.code || v.Status != c.status {
			t.Errorf("%s: %s %s", name, v.Code, v.Status)
		}
	}
	for _, c := range []struct {
		p            Prod
		code, status string
	}{
		{Prod{Listening: true, Fresh: true}, "", ""},
		{Prod{Fresh: true}, "vpn_prod_down", wire.StatusFail},
		{Prod{Listening: true}, "vpn_prod_idle", wire.StatusOK}, // nobody is at work: not a fault
		{Prod{Listening: true, Fresh: true, Age: time.Hour}, "vpn_prod_unknown", wire.StatusUnknown},
	} {
		if v, _ := JudgeProd(Facts{Prod: &c.p}); v.Code != c.code || v.Status != c.status {
			t.Errorf("%+v: %q %s", c.p, v.Code, v.Status)
		}
	}
	busy := good
	busy.Down, busy.Up = Transfer{}, Transfer{}
	if v := Judge(busy); v.Code != CodeOK || strings.Contains(v.Detail, "256 КБ в обе стороны прошли") {
		t.Errorf("promises what was not measured: %+v", v)
	}
}
