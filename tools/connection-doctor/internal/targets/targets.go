// Package targets is the closed catalogue of hosts Doctor may talk to. A ticket
// or a preset can only pick checks; it can never add a host, port or path.
package targets

import "net/netip"

type ID string

const (
	Hub        ID = "hub"
	DiagCom    ID = "diag_com"
	DiagAgency ID = "diag_agency"
	Chat       ID = "chatspace"
	Previews   ID = "previews"
	Fansly     ID = "fansly"
	FBuddy     ID = "fbuddy"
	ContentOps ID = "contentops"
	Updates    ID = "updates"
	Workboard  ID = "workboard"
	Site       ID = "chatgoose_site"
	DoHCanary  ID = "doh_canary"
	MozillaDoH ID = "mozilla_doh"
	Intercept  ID = "dns_intercept"
)

type Target struct {
	ID    ID
	Host  string
	Title string
}

var catalogue = map[ID]Target{
	Hub:        {Hub, "gosling-agency.ru", "Hub"},
	DiagCom:    {DiagCom, "diag.gosling-agency.com", "Запасной адрес .com"},
	DiagAgency: {DiagAgency, "diag.gosling.agency", "Запасной адрес .agency"},
	Chat:       {Chat, "chat.onlymonster.ai", "ChatSpace"},
	Previews:   {Previews, "pw365.ompcdn.com", "Превью ChatSpace"},
	Fansly:     {Fansly, "apiv3.fansly.com", "Fansly"},
	FBuddy:     {FBuddy, "apiv2.fbuddy.net", "FBuddy"},
	ContentOps: {ContentOps, "contentops.gosling-agency.ru", "ContentOps"},
	Updates:    {Updates, "ext.gosling-agency.ru", "Обновления ChatGoose"},
	Workboard:  {Workboard, "workboard.gosling-agency.ru", "Workboard"},
	Site:       {Site, "chatgoose.gosling-agency.ru", "Сайт ChatGoose"},
	DoHCanary:  {DoHCanary, "use-application-dns.net", "Запрет DNS в Firefox"},
	MozillaDoH: {MozillaDoH, "mozilla.cloudflare-dns.com", "DNS Firefox"},
	Intercept:  {Intercept, InterceptDNS, "Адрес без сервера"},
}

// NeutralName is the foreign SNI sent to the Hub address: Hub answers it with an
// immediate TLS alert, so silence means the address itself is unreachable.
const NeutralName = "example.com"

func Get(id ID) Target {
	t, ok := catalogue[id]
	if !ok {
		panic("targets: unknown id " + string(id))
	}
	return t
}

func All() []Target {
	out := make([]Target, 0, len(catalogue))
	for _, t := range catalogue {
		out = append(out, t)
	}
	return out
}

// Allowed reports whether host belongs to the catalogue.
func Allowed(host string) bool {
	for _, t := range catalogue {
		if t.Host == host {
			return true
		}
	}
	return host == NeutralName
}

// OurNames are the three names that lead to the same Hub server.
func OurNames() []Target { return []Target{Get(Hub), Get(DiagCom), Get(DiagAgency)} }

// Edge parses the expected Hub address. The RFC 5737 placeholder counts as unknown.
func Edge(s string) (netip.Addr, bool) {
	a, err := netip.ParseAddr(s)
	if err != nil || s == DefaultEdgeIPv4 || !a.Is4() {
		return netip.Addr{}, false
	}
	return a, true
}

// Fixed paths on our own servers.
const (
	PathRobots  = "/robots.txt"
	PathHealth  = "/api/v1/health"
	PathOG      = "/og.png"
	PathPing    = "/cg-diag/v1/ping"
	PathBlock   = "/cg-diag/v1/block"
	PathLatest  = "/cg-diag/v1/latest" // the newest version of Doctor for every system
	PathPage    = "/d/"                // where people download it
	PathSession = "/api/v1/diag/session"
	PathReports = "/api/v1/diag/reports"
	PathTrace   = "/cdn-cgi/trace"

	PathDrip     = "/cg-diag/v1/drip"      // server-sent events for 20 s
	PathHold     = "/cg-diag/v1/hold"      // 60 s of silence, then an answer
	PathHoldLong = "/cg-diag/v1/hold-long" // 110 s of silence
	PathBlob     = "/cg-diag/v1/blob"      // 8 MiB
	PathSink     = "/cg-diag/v1/sink"      // takes up to 3 MiB and answers 204
	PathVPNProbe = "/api/v1/diag/vpn-probe"

	PathUpdates     = "/chat-extension/firefox/updates.json"
	PathSite        = "/"
	PathCloudCSS    = "/cdn-cgi/styles/cf.errors.css" // a service file of every site behind Cloudflare
	PathCopsHealth  = "/healthz"
	PathCopsMethods = "/api/v1/auth/methods"
	PathCopsOpenAPI = "/api/v1/openapi.json"
)

// Test files of our own nginx. The size alone proves a complete download; the
// hash also proves that nobody rewrote it.
const (
	BlockBytes  = 64 << 10
	BlockSHA256 = "cb99dfc4c203f9c369ae89634c1925c803d57860acb874490355e88249a887c3"
	BlobBytes   = 8 << 20
	BlobSHA256  = "cf39a7e22c0c4b0bab346079ffe043967887e7d55580f034fe782663392c5ed9"
)
