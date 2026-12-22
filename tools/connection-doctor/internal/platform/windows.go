//go:build windows

package platform

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"connection-doctor/internal/dnsq"
)

var (
	iphlpapi = windows.NewLazySystemDLL("iphlpapi.dll")
	winhttp  = windows.NewLazySystemDLL("winhttp.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procGetBestRoute2   = iphlpapi.NewProc("GetBestRoute2")
	procIcmpCreateFile  = iphlpapi.NewProc("IcmpCreateFile")
	procIcmpCloseHandle = iphlpapi.NewProc("IcmpCloseHandle")
	procIcmpSendEcho2   = iphlpapi.NewProc("IcmpSendEcho2")
	procIEProxyConfig   = winhttp.NewProc("WinHttpGetIEProxyConfigForCurrentUser")
	procGlobalFree      = kernel32.NewProc("GlobalFree")
	procGlobalMemory    = kernel32.NewProc("GlobalMemoryStatusEx")
)

func New() Platform { return win{} }

type win struct{}

func (win) Info() Info {
	major, minor, build := windows.RtlGetNtVersionNumbers()
	return Info{Platform: "windows", OS: fmt.Sprintf("%d.%d.%d", major, minor, build)}
}

// Adapters lists connected adapters. MAC, GUID, SSID and the connection name are
// in the same system structure and are deliberately left there.
func (win) Adapters() ([]Adapter, error) {
	const flags = windows.GAA_FLAG_SKIP_ANYCAST | windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_FRIENDLY_NAME
	size := uint32(32 << 10)
	var buf []byte
	for range 4 {
		buf = make([]byte, size)
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])), &size)
		if err == nil {
			break
		}
		if !errors.Is(err, windows.ERROR_BUFFER_OVERFLOW) {
			return nil, err
		}
		buf = nil
	}
	if buf == nil {
		return nil, windows.ERROR_BUFFER_OVERFLOW
	}
	var out []Adapter
	for aa := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])); aa != nil; aa = aa.Next {
		if aa.OperStatus != windows.IfOperStatusUp || aa.IfType == windows.IF_TYPE_SOFTWARE_LOOPBACK {
			continue
		}
		a := Adapter{Index: int(aa.IfIndex), Driver: windows.UTF16PtrToString(aa.Description), MTU: int(aa.Mtu)}
		if a.Index == 0 {
			a.Index = int(aa.Ipv6IfIndex)
		}
		a.Type = windowsType(aa.IfType, a.Driver)
		a.VPN = vpnLike(a.Driver, a.Type)
		for u := aa.FirstUnicastAddress; u != nil; u = u.Next {
			if ip, ok := netip.AddrFromSlice(u.Address.IP()); ok && !ip.IsLinkLocalUnicast() {
				if ip.Unmap().Is4() {
					a.V4 = true
				} else {
					a.V6 = true
				}
			}
		}
		for d := aa.FirstDnsServerAddress; d != nil; d = d.Next {
			// Site-local entries are placeholders Windows adds when IPv6 has no DNS.
			if ip, ok := netip.AddrFromSlice(d.Address.IP()); ok && !isSiteLocal(ip) {
				a.DNS = append(a.DNS, ip.Unmap())
			}
		}
		if a.V4 || a.V6 {
			out = append(out, a)
		}
	}
	return out, nil
}

func isSiteLocal(a netip.Addr) bool {
	b := a.As16()
	return a.Is6() && !a.Is4In6() && b[0] == 0xfe && b[1]&0xc0 == 0xc0
}

func windowsType(ifType uint32, driver string) AdapterType {
	if reVirtual.MatchString(driver) {
		return TypeVirtual
	}
	switch ifType {
	case windows.IF_TYPE_ETHERNET_CSMACD:
		return TypeEthernet
	case windows.IF_TYPE_IEEE80211:
		return TypeWiFi
	case 243, 244: // IF_TYPE_WWANPP, IF_TYPE_WWANPP2
		return TypeMobile
	case windows.IF_TYPE_PPP, windows.IF_TYPE_TUNNEL, 53: // 53 is IF_TYPE_PROP_VIRTUAL, used by Wintun
		return TypeTunnel
	}
	return TypeOther
}

func sockaddrInet(a netip.Addr) windows.RawSockaddrInet {
	var s windows.RawSockaddrInet
	a = a.Unmap()
	if a.Is4() {
		v := (*windows.RawSockaddrInet4)(unsafe.Pointer(&s))
		v.Family, v.Addr = windows.AF_INET, a.As4()
	} else {
		v := (*windows.RawSockaddrInet6)(unsafe.Pointer(&s))
		v.Family, v.Addr = windows.AF_INET6, a.As16()
	}
	return s
}

// Route asks which adapter and next hop Windows would pick (GetBestRoute2).
func (w win) Route(to netip.Addr) (Route, error) {
	dst := sockaddrInet(to)
	var (
		row windows.MibIpForwardRow2
		src windows.RawSockaddrInet
	)
	code, _, _ := procGetBestRoute2.Call(0, 0, 0, uintptr(unsafe.Pointer(&dst)), 0, uintptr(unsafe.Pointer(&row)), uintptr(unsafe.Pointer(&src)))
	if code != 0 {
		return Route{}, windows.Errno(code)
	}
	list, err := w.Adapters()
	if err != nil {
		return Route{}, err
	}
	a, ok := findAdapter(list, int(row.InterfaceIndex))
	if !ok {
		return Route{}, ErrUnsupported
	}
	return Route{Adapter: a, Gateway: nonZero(&row.NextHop)}, nil
}

func nonZero(s *windows.RawSockaddrInet) bool {
	if s.Family == windows.AF_INET {
		return (*windows.RawSockaddrInet4)(unsafe.Pointer(s)).Addr != [4]byte{}
	}
	return (*windows.RawSockaddrInet6)(unsafe.Pointer(s)).Addr != [16]byte{}
}

type ieProxyConfig struct {
	AutoDetect    int32
	AutoConfigURL *uint16
	Proxy         *uint16
	Bypass        *uint16
}

func (win) Proxy() (Proxy, error) {
	var c ieProxyConfig
	if r, _, err := procIEProxyConfig.Call(uintptr(unsafe.Pointer(&c))); r == 0 {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return Proxy{}, nil // never configured
		}
		return Proxy{}, err
	}
	out := Proxy{Auto: c.AutoDetect != 0, PAC: c.AutoConfigURL != nil}
	if c.Proxy != nil {
		out.Enabled, out.HostClass = true, hostClass(firstProxy(windows.UTF16PtrToString(c.Proxy)))
	}
	for _, p := range []*uint16{c.AutoConfigURL, c.Proxy, c.Bypass} {
		if p != nil {
			procGlobalFree.Call(uintptr(unsafe.Pointer(p)))
		}
	}
	return out, nil
}

// Services asks for the state of exactly five names. The handle allows nothing
// but reading the state, so no rights beyond an ordinary user are needed.
func (win) Services() ([]Service, error) {
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return nil, err
	}
	defer windows.CloseServiceHandle(scm)
	out := make([]Service, 0, len(DPIServices))
	for _, name := range DPIServices {
		out = append(out, Service{Name: name, State: serviceState(scm, name)})
	}
	return out, nil
}

func serviceState(scm windows.Handle, name string) string {
	n, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return "unknown"
	}
	h, err := windows.OpenService(scm, n, windows.SERVICE_QUERY_STATUS)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return "absent"
	}
	if err != nil {
		return "unknown"
	}
	defer windows.CloseServiceHandle(h)
	var (
		st     windows.SERVICE_STATUS_PROCESS
		needed uint32
	)
	if err := windows.QueryServiceStatusEx(h, windows.SC_STATUS_PROCESS_INFO, (*byte)(unsafe.Pointer(&st)), uint32(unsafe.Sizeof(st)), &needed); err != nil {
		return "unknown"
	}
	if st.CurrentState == windows.SERVICE_STOPPED {
		return "stopped"
	}
	return "running"
}

// tcpInfoV0 is TCP_INFO_v0 of mstcpip.h.
type tcpInfoV0 struct {
	State             uint32
	Mss               uint32
	ConnectionTimeMs  uint64
	TimestampsEnabled uint8
	_                 [3]byte
	RttUs             uint32
	MinRttUs          uint32
	BytesInFlight     uint32
	Cwnd              uint32
	SndWnd            uint32
	RcvWnd            uint32
	RcvBuf            uint32
	BytesOut          uint64
	BytesIn           uint64
	BytesReordered    uint32
	BytesRetrans      uint32
	FastRetrans       uint32
	DupAcksIn         uint32
	TimeoutEpisodes   uint32
	SynRetrans        uint8
	_                 [3]byte
}

const sioTCPInfo = 0xD8000027

func (win) TCPInfo(c net.Conn) (TCPInfo, error) {
	t, ok := rawTCP(c)
	if !ok {
		return TCPInfo{}, ErrUnsupported
	}
	raw, err := t.SyscallConn()
	if err != nil {
		return TCPInfo{}, err
	}
	var (
		info    tcpInfoV0
		version uint32
		n       uint32
	)
	cerr := raw.Control(func(fd uintptr) {
		err = windows.WSAIoctl(windows.Handle(fd), sioTCPInfo, (*byte)(unsafe.Pointer(&version)), uint32(unsafe.Sizeof(version)), (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), &n, nil, 0)
	})
	if err = errors.Join(cerr, err); err != nil {
		return TCPInfo{}, err
	}
	return TCPInfo{
		MSS: int(info.Mss), RTT: time.Duration(info.RttUs) * time.Microsecond,
		SynRetrans: int(info.SynRetrans), BytesRetransmit: int64(info.BytesRetrans),
	}, nil
}

type ipOptionInformation struct {
	TTL, TOS, Flags, OptionsSize uint8
	OptionsData                  uintptr
}

type icmpEchoReply struct {
	Address  uint32
	Status   uint32
	RTT      uint32 // milliseconds
	DataSize uint16
	Reserved uint16
	Data     uintptr
	Options  ipOptionInformation
}

const (
	ipFlagDF        = 0x2
	ipSuccess       = 0
	ipPacketTooBig  = 11009
	ipReqTimedOut   = 11010
	ipTTLExpired    = 11013
	icmpReplyMargin = 8 + 16 // ICMP error payload plus IO_STATUS_BLOCK
)

type echo struct {
	from   netip.Addr
	status uint32
	rtt    time.Duration
}

// sendEcho sends one ICMP echo request; it needs no administrator rights.
func sendEcho(ctx context.Context, to netip.Addr, payload int, opt ipOptionInformation) (echo, error) {
	if !to.Unmap().Is4() {
		return echo{}, ErrUnsupported
	}
	h, _, err := procIcmpCreateFile.Call()
	if windows.Handle(h) == windows.InvalidHandle {
		return echo{}, err
	}
	defer procIcmpCloseHandle.Call(h)
	timeout := 2 * time.Second
	if dl, ok := ctx.Deadline(); ok {
		timeout = min(timeout, time.Until(dl))
	}
	if timeout <= 0 {
		return echo{}, context.DeadlineExceeded
	}
	ip := to.Unmap().As4()
	data := make([]byte, max(1, payload))
	reply := make([]byte, int(unsafe.Sizeof(icmpEchoReply{}))+payload+icmpReplyMargin)
	n, _, err := procIcmpSendEcho2.Call(h, 0, 0, 0,
		uintptr(binary.NativeEndian.Uint32(ip[:])),
		uintptr(unsafe.Pointer(&data[0])), uintptr(uint16(payload)),
		uintptr(unsafe.Pointer(&opt)),
		uintptr(unsafe.Pointer(&reply[0])), uintptr(uint32(len(reply))),
		uintptr(uint32(timeout.Milliseconds())))
	runtime.KeepAlive(data)
	if n == 0 {
		if e, ok := err.(windows.Errno); ok {
			return echo{status: uint32(e)}, nil
		}
		return echo{}, err
	}
	rep := (*icmpEchoReply)(unsafe.Pointer(&reply[0]))
	var from [4]byte
	binary.NativeEndian.PutUint32(from[:], rep.Address)
	return echo{from: netip.AddrFrom4(from), status: rep.Status, rtt: time.Duration(rep.RTT) * time.Millisecond}, nil
}

func (win) PingDF(ctx context.Context, to netip.Addr, payload int) (Ping, error) {
	e, err := sendEcho(ctx, to, payload, ipOptionInformation{TTL: 128, Flags: ipFlagDF})
	if err != nil {
		return Ping{}, err
	}
	switch e.status {
	case ipSuccess:
		return Ping{Reply: e.from.IsValid(), RTT: e.rtt}, nil
	case ipPacketTooBig:
		return Ping{TooBig: true}, nil
	case ipReqTimedOut:
		return Ping{}, nil
	}
	return Ping{}, fmt.Errorf("icmp status %d", e.status)
}

func (win) Hop(ctx context.Context, to netip.Addr, ttl int) (Hop, error) {
	e, err := sendEcho(ctx, to, 32, ipOptionInformation{TTL: uint8(ttl)})
	if err != nil {
		return Hop{}, err
	}
	switch e.status {
	case ipSuccess, ipTTLExpired:
		return Hop{Addr: e.from, RTT: e.rtt, Arrived: e.status == ipSuccess && e.from.IsValid()}, nil
	case ipReqTimedOut:
		return Hop{}, nil
	}
	return Hop{}, fmt.Errorf("icmp status %d", e.status)
}

func (win) DiskFree() (int64, error) {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_Profile, windows.KF_FLAG_DEFAULT)
	if err != nil {
		return 0, err
	}
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return 0, err
	}
	var free uint64 // for this user, quotas included
	if err := windows.GetDiskFreeSpaceEx(p, &free, nil, nil); err != nil {
		return 0, err
	}
	return int64(free), nil
}

type memoryStatusEx struct {
	Length, Load                 uint32
	TotalPhys, AvailPhys         uint64
	TotalPageFile, AvailPageFile uint64
	TotalVirtual, AvailVirtual   uint64
	AvailExtendedVirtual         uint64
}

func (win) Memory() (Memory, error) {
	var m memoryStatusEx
	m.Length = uint32(unsafe.Sizeof(m))
	if r, _, err := procGlobalMemory.Call(uintptr(unsafe.Pointer(&m))); r == 0 {
		return Memory{}, err
	}
	return Memory{Free: int64(m.AvailPhys), Total: int64(m.TotalPhys)}, nil
}

func (win) FirefoxHome() (string, error) {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_RoamingAppData, windows.KF_FLAG_DONT_VERIFY)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "Mozilla", "Firefox"), nil
}

// Firefox reads the version its installer leaves in the registry, "147.0 (x64 ru)".
// With several copies the newest one counts. The Microsoft Store edition writes
// this key only for itself, so it looks absent.
func (win) Firefox() (string, error) {
	best := ""
	for _, k := range []struct {
		root   registry.Key
		access uint32
	}{
		{registry.LOCAL_MACHINE, registry.QUERY_VALUE | registry.WOW64_64KEY},
		{registry.LOCAL_MACHINE, registry.QUERY_VALUE | registry.WOW64_32KEY},
		{registry.CURRENT_USER, registry.QUERY_VALUE},
	} {
		key, err := registry.OpenKey(k.root, `SOFTWARE\Mozilla\Mozilla Firefox`, k.access)
		if err != nil {
			continue
		}
		v, _, err := key.GetStringValue("CurrentVersion")
		key.Close()
		v, _, _ = strings.Cut(strings.TrimSpace(v), " ")
		if err == nil && v != "" && (best == "" || CompareVersions(v, best) > 0) {
			best = v
		}
	}
	if best == "" {
		return "", ErrAbsent
	}
	return best, nil
}

func (win) WebView() (string, error) {
	if v := WebView2Version(); v != "" {
		return v, nil
	}
	return "", ErrAbsent
}

// LookupHTTPS asks the configured DNS servers directly: GetAddrInfo cannot
// return HTTPS records.
func (w win) LookupHTTPS(ctx context.Context, host string) ([]netip.Addr, error) {
	list, err := w.Adapters()
	if err != nil {
		return nil, err
	}
	return dnsq.LookupHTTPS(ctx, systemDNS(list), host)
}

// Go callbacks for Windows are never freed, so one is shared by all watchers.
var watchers struct {
	sync.Mutex
	once sync.Once
	cb   uintptr
	list map[int]func()
	next int
}

func onNetworkChange(_ uintptr, _ uintptr, _ uint32) uintptr {
	watchers.Lock()
	defer watchers.Unlock()
	for _, f := range watchers.list {
		f()
	}
	return 0
}

// Watch subscribes to adapter and route changes. changed must not block.
func (win) Watch(ctx context.Context, changed func()) error {
	watchers.once.Do(func() {
		watchers.cb = windows.NewCallback(onNetworkChange)
		watchers.list = map[int]func(){}
	})
	watchers.Lock()
	id := watchers.next
	watchers.next++
	watchers.list[id] = changed
	watchers.Unlock()
	defer func() {
		watchers.Lock()
		delete(watchers.list, id)
		watchers.Unlock()
	}()
	var iface, routes windows.Handle
	if err := windows.NotifyIpInterfaceChange(windows.AF_UNSPEC, watchers.cb, nil, false, &iface); err != nil {
		return err
	}
	defer windows.CancelMibChangeNotify2(iface)
	if err := windows.NotifyRouteChange2(windows.AF_UNSPEC, watchers.cb, nil, false, &routes); err != nil {
		return err
	}
	defer windows.CancelMibChangeNotify2(routes)
	<-ctx.Done()
	return nil
}

func (win) DataDir() (string, error) {
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, windows.KF_FLAG_DEFAULT)
	return filepath.Join(base, "ChatGoose", "Doctor"), err
}

// Lock holds a named mutex; Windows frees it when the process ends.
func (win) Lock() (func(), bool) {
	name, _ := windows.UTF16PtrFromString(`Local\ChatGooseDoctor`)
	h, err := windows.CreateMutex(nil, false, name)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		windows.CloseHandle(h)
		return func() {}, false
	}
	if err != nil {
		return func() {}, true
	}
	return func() { windows.CloseHandle(h) }, true
}

// WebView2Version reads the installed runtime version, or "" when there is none.
// On 64-bit Windows the machine-wide key lives in the 32-bit view, hence the
// explicit WOW64_32KEY. The window of v1.0 falls back to Win32 on "".
func WebView2Version() string {
	const path = `SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
	for _, k := range []struct {
		root   registry.Key
		access uint32
	}{
		{registry.LOCAL_MACHINE, registry.QUERY_VALUE | registry.WOW64_32KEY},
		{registry.CURRENT_USER, registry.QUERY_VALUE},
	} {
		key, err := registry.OpenKey(k.root, path, k.access)
		if err != nil {
			continue
		}
		v, _, err := key.GetStringValue("pv")
		key.Close()
		if err == nil && v != "" && v != "0.0.0.0" {
			return v
		}
	}
	return ""
}

// Sizes from the Windows SDK for x64. A wrong layout would corrupt memory, so it
// does not compile.
var (
	_ [88]byte = [unsafe.Sizeof(tcpInfoV0{})]byte{}
	_ [16]byte = [unsafe.Sizeof(ipOptionInformation{})]byte{}
	_ [40]byte = [unsafe.Sizeof(icmpEchoReply{})]byte{}
	_ [32]byte = [unsafe.Sizeof(ieProxyConfig{})]byte{}
	_ [64]byte = [unsafe.Sizeof(memoryStatusEx{})]byte{}
)
