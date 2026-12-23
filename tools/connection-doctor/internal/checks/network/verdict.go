package network

import (
	"fmt"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/netx"
	"connection-doctor/internal/targets"
	"connection-doctor/internal/wire"
)

// Tri is a fact that may be missing.
type Tri int

const (
	Unknown Tri = iota
	Yes
	No
)

func tri(known, v bool) Tri {
	switch {
	case !known:
		return Unknown
	case v:
		return Yes
	}
	return No
}

// Facts are everything the network verdict depends on.
type Facts struct {
	LocalFilter bool // a connection was refused on this very computer
	DNS         Tri  // the system resolver gives the right address of .ru
	Small, Big  Tri  // .ru answers a small and a big ClientHello
	HTTP        Tri  // .ru sends response headers
	Diag        bool // any diag.* name answers
	Neutral     Tri  // the address of Hub answers a foreign name
	Direct      Tri  // the expected address answers with the right name
	Out3k       Tri
	In64k       VolumeState // from .ru
	Diag64k     VolumeState
	APIStatus   int
	ControlsUp  int
	Controls    int
	Issuer      string // set when HTTPS is inspected
	Intercepted bool
	CutAt       int64
}

func factsOf(done []engine.Done) Facts {
	var f Facts
	hub := func(typ string) Tri {
		r, ok := engine.Find[Reach](done, typ)
		p, has := r[targets.Hub]
		if has && p.Class == netx.ClassFiltered {
			f.LocalFilter = true
		}
		return tri(ok && has, p.OK)
	}
	hub("net.tcp")
	f.Small, f.Big = hub("net.tls.small"), hub("net.tls.big")
	for _, typ := range []string{"net.tls.small", "net.tls.big"} {
		r, _ := engine.Find[Reach](done, typ)
		f.Diag = f.Diag || r[targets.DiagCom].OK || r[targets.DiagAgency].OK
	}
	if d, ok := engine.Find[DNSData](done, "net.dns"); ok {
		n := d[targets.Hub]
		f.DNS = tri(true, len(n.V4) > 0 && (n.Match == nil || *n.Match))
	}
	if h, ok := engine.Find[HTTPData](done, "net.http"); ok {
		f.HTTP, f.Diag = tri(true, h.Hub.OK), f.Diag || h.Diag
		f.LocalFilter = f.LocalFilter || h.Hub.Class == netx.ClassFiltered
	}
	bool3 := func(typ string) Tri { v, ok := engine.Find[bool](done, typ); return tri(ok, v) }
	f.Neutral, f.Direct, f.Out3k = bool3("net.tls.neutral"), bool3("net.direct"), bool3("net.out3k")
	f.Intercepted = bool3("dns.intercept") == Yes
	if v, ok := engine.Find[VolumeData](done, "net.in64k"); ok {
		f.In64k, f.Diag64k, f.CutAt = v.Hub, v.Diag, v.HubBytes
	}
	f.APIStatus, _ = engine.Find[int](done, "net.api")
	if c, ok := engine.Find[Reach](done, "net.controls"); ok {
		f.Controls = len(c)
		for _, p := range c {
			if p.OK {
				f.ControlsUp++
			}
		}
	}
	if i, ok := engine.Find[IssuerData](done, "net.tls.issuer"); ok && i.Inspected {
		f.Issuer = i.Org
	}
	return f
}

// Verdicts reads the finished network suite.
func Verdicts(done []engine.Done) []engine.Verdict { return Judge(factsOf(done)) }

// HubAnswers says whether Hub sent an answer over the network, whatever its status.
func HubAnswers(done []engine.Done) Tri { return factsOf(done).HTTP }

// Judge picks the first matching row and adds what is true alongside it.
func Judge(f Facts) []engine.Verdict {
	out := []engine.Verdict{primary(f)}
	if f.Issuer != "" {
		out = append(out, engine.NewVerdict("https_inspected", wire.StatusWarn, "HTTPS вскрывают по дороге", "Сертификат Hub выдал не Let's Encrypt, а "+f.Issuer, "net.tls.issuer"))
	}
	if f.Intercepted {
		// Common at Russian providers and harmless by itself, so it never colours the report.
		out = append(out, engine.NewVerdict("dns_intercepted", wire.StatusOK, "DNS перехватывают", "На запрос к адресу без сервера пришёл ответ. Это справка, а не поломка", "dns.intercept"))
	}
	return out
}

func primary(f Facts) engine.Verdict {
	hubUp := f.HTTP == Yes
	switch {
	case f.LocalFilter:
		return engine.NewVerdict("local_filter", wire.StatusFail, "Соединение запрещено на этом компьютере", "Windows или защитная программа не пускает Doctor в сеть", "net.tcp", "net.http")
	case !hubUp && !f.Diag && f.Neutral != Yes && f.Controls > 0 && f.ControlsUp == 0:
		return engine.NewVerdict("all_down", wire.StatusFail, "Нет интернета", "Не отвечают ни Hub, ни другие сайты", "net.http", "net.controls")
	case hubUp && f.Big != No && f.Small != No && f.Out3k != No && f.In64k != VolumeCut && f.In64k != VolumeSlow && f.APIStatus >= 0 && f.APIStatus < 500:
		text := "Проходят и мелкие, и большие пакеты"
		if !f.Diag {
			text += ". Запасные адреса не отвечают"
		}
		return engine.NewVerdict("healthy", wire.StatusOK, "Связь с Hub в порядке", text, "net.http")
	case !hubUp && f.DNS == No && f.Direct == Yes:
		return engine.NewVerdict("dns_ru", wire.StatusFail, "Имя Hub не находится", "DNS молчит или врёт, а сервер по прямому адресу отвечает", "net.dns", "net.direct")
	case !hubUp && f.Small != Yes && (f.Diag || f.Neutral == Yes):
		return engine.NewVerdict("name_ru", wire.StatusFail, "Блокируют имя gosling-agency.ru", "Тот же сервер под другим именем отвечает", "net.tls.small", "net.tls.neutral")
	case f.Small == Yes && (f.Big == No || f.Out3k == No):
		return engine.NewVerdict("big_packets_or_zapret", wire.StatusFail, "Большие пакеты не доходят до Hub", "Так бывает из-за размера пакета в VPN или программы обхода блокировок", "net.tls.big", "net.out3k", "net.services", "net.mtu")
	case hubUp && f.In64k == VolumeCut && (f.Diag64k == VolumeOK || f.ControlsUp > 0):
		return engine.NewVerdict("volume_cut", wire.StatusFail, "Загрузка с Hub обрывается", fmt.Sprintf("Два соединения подряд замерли, дошло %d Б из 64 КБ", f.CutAt), "net.in64k")
	case !hubUp && !f.Diag && f.Neutral == No && f.ControlsUp > 0:
		return engine.NewVerdict("ip_or_route", wire.StatusFail, "Сервер Hub недоступен", "Молчат все имена на его адресе, а другие сайты открываются", "net.tls.neutral", "net.http", "net.controls")
	case hubUp && f.APIStatus >= 500:
		return engine.NewVerdict("api_5xx", wire.StatusFail, "Ошибка на стороне Hub", fmt.Sprintf("Сеть в порядке, Hub ответил %d", f.APIStatus), "net.api")
	case f.HTTP == Unknown && f.Small == Unknown:
		return engine.NewVerdict("mixed", wire.StatusUnknown, "Проверка не закончена", "Данных для вывода не хватило", "net.http")
	}
	return engine.NewVerdict("mixed", wire.StatusWarn, "Связь с Hub нестабильна", "Часть проб прошла, часть нет. Подробности ниже", "net.http", "net.tls.small", "net.tls.big")
}
