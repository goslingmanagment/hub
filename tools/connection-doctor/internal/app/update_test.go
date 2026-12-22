package app

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"sync"
	"testing"
	"time"

	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/testbed"
)

func TestNewer(t *testing.T) {
	for _, c := range []struct {
		published, ours string
		want            bool
	}{
		{"1.0.1", "1.0.0", true}, {"1.10.0", "1.9.9", true}, {"2.0.0", "1.99.0", true},
		{"1.0.0", "1.0.0", false}, {"1.0.0", "1.0.1", false},
		{"", "1.0.0", false}, {"1.0", "0.1.0", false}, {"9.9.9-<b>", "1.0.0", false},
		{"1.0.0", "0.0.0-dev", false},
	} {
		if got := newer(c.published, c.ours); got != c.want {
			t.Errorf("%q against %q: %t", c.published, c.ours, got)
		}
	}
}

// site is our download page: it counts the questions and what they carried.
type site struct {
	mu     sync.Mutex
	asked  int
	secret string
	answer string
}

func (s *site) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != targets.PathLatest {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.asked++
	s.secret += r.Header.Get("Authorization") + r.Header.Get("Cookie") + r.URL.RawQuery
	io.WriteString(w, s.answer)
}

func TestUpdateBanner(t *testing.T) {
	const both = `{"windows":{"version":"1.2.0","url":"/tools/a.exe","sha256":"x","size":1},"macos":{"version":"1.1.0","url":"/tools/a.zip"}}`
	for name, c := range map[string]struct {
		system, ticket, answer string
		noCom                  bool // the first name of the site does not exist
		version, page          string
	}{
		"with a ticket":     {"windows", ticket, both, false, "1.2.0", "https://diag.gosling-agency.com/d/#" + ticket},
		"without a ticket":  {"macos", "", both, false, "1.1.0", "https://diag.gosling-agency.com/d/"},
		"over the spare":    {"windows", ticket, both, true, "1.2.0", "https://diag.gosling.agency/d/#" + ticket},
		"not for this one":  {"linux", ticket, both, false, "", ""},
		"a broken answer":   {"windows", ticket, `<html>`, false, "", ""},
		"a strange version": {"windows", ticket, `{"windows":{"version":"9.9.9 https://evil.example"}}`, false, "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			dns := map[string][]netip.Addr{targets.Get(targets.DiagAgency).Host: testbed.Addrs("198.51.100.77")}
			if !c.noCom {
				dns[targets.Get(targets.DiagCom).Host] = testbed.Addrs("198.51.100.78")
			}
			b, s := testbed.New(t, dns), &site{answer: c.answer}
			b.Handler = s
			a := New(Config{Version: "1.0.0", UI: "wails", Ticket: c.ticket, Net: b.Stack(), Platform: &platform.Fake{Sys: platform.Info{Platform: c.system}, Dir: t.TempDir()}})
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			a.checkUpdate(ctx)
			if v := a.View(); v.UpdateVersion != c.version || v.UpdateURL != c.page || (v.UpdateLine() == "") != (c.version == "") {
				t.Errorf("offers %q at %q", v.UpdateVersion, v.UpdateURL)
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.asked == 0 || s.secret != "" {
				t.Errorf("asked %d times, gave away %q", s.asked, s.secret)
			}
		})
	}
}
