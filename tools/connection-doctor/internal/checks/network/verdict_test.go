package network

import (
	"testing"

	"connection-doctor/internal/wire"
)

func TestJudge(t *testing.T) {
	good := Facts{DNS: Yes, Small: Yes, Big: Yes, HTTP: Yes, Diag: true, Neutral: Yes, Direct: Yes, Out3k: Yes, In64k: VolumeOK, Diag64k: VolumeOK, APIStatus: 200, ControlsUp: 3, Controls: 3}
	dead := Facts{DNS: Yes, Small: No, Big: No, HTTP: No, Neutral: No, Direct: No, ControlsUp: 3, Controls: 3}
	with := func(f Facts, edit func(*Facts)) Facts { edit(&f); return f }
	for _, c := range []struct {
		name, code, status string
		f                  Facts
	}{
		{"all good", "healthy", wire.StatusOK, good},
		{"backup names not set up yet", "healthy", wire.StatusOK, with(good, func(f *Facts) { f.Diag, f.Direct, f.Diag64k = false, Unknown, VolumeUnknown })},
		{"light run during an outage has no volume test", "healthy", wire.StatusOK, with(good, func(f *Facts) { f.In64k, f.Diag64k = VolumeUnknown, VolumeUnknown })},
		{"firewall on the computer", "local_filter", wire.StatusFail, with(dead, func(f *Facts) { f.LocalFilter = true })},
		{"no internet", "all_down", wire.StatusFail, with(dead, func(f *Facts) { f.ControlsUp = 0 })},
		{"resolver lies", "dns_ru", wire.StatusFail, with(dead, func(f *Facts) { f.DNS, f.Direct, f.Neutral = No, Yes, Yes })},
		{"sni filter", "name_ru", wire.StatusFail, with(dead, func(f *Facts) { f.Neutral, f.Diag = Yes, true })},
		{"sni filter seen by the neutral name only", "name_ru", wire.StatusFail, with(dead, func(f *Facts) { f.Neutral = Yes })},
		{"big hello lost", "big_packets_or_zapret", wire.StatusFail, with(good, func(f *Facts) { f.Big, f.HTTP = No, No })},
		{"3 KB request lost", "big_packets_or_zapret", wire.StatusFail, with(good, func(f *Facts) { f.Out3k = No })},
		{"download cut", "volume_cut", wire.StatusFail, with(good, func(f *Facts) { f.In64k, f.CutAt = VolumeCut, 16384 })},
		{"address unreachable", "ip_or_route", wire.StatusFail, dead},
		{"server error", "api_5xx", wire.StatusFail, with(good, func(f *Facts) { f.APIStatus = 502 })},
		{"site answers, api silent", "mixed", wire.StatusWarn, with(good, func(f *Facts) { f.APIStatus = apiSilent })},
		{"handshake fine, no answer", "mixed", wire.StatusWarn, with(good, func(f *Facts) { f.HTTP = No })},
		{"nothing measured", "mixed", wire.StatusUnknown, Facts{}},
	} {
		if v := Judge(c.f)[0]; v.Code != c.code || v.Status != c.status {
			t.Errorf("%s: %s/%s, want %s/%s", c.name, v.Code, v.Status, c.code, c.status)
		}
	}
	extra := Judge(with(good, func(f *Facts) { f.Issuer, f.Intercepted = "Kaspersky", true }))
	if len(extra) != 3 || extra[1].Code != "https_inspected" || extra[2].Code != "dns_intercepted" || wire.Worst(extra) != wire.StatusWarn {
		t.Errorf("side verdicts: %+v", extra)
	}
}
