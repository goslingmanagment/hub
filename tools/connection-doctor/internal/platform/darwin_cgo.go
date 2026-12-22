//go:build darwin && cgo

package platform

/*
#cgo LDFLAGS: -framework CoreFoundation -framework SystemConfiguration
#include <CoreFoundation/CoreFoundation.h>
#include <SystemConfiguration/SystemConfiguration.h>
#include <dispatch/dispatch.h>
#include <dns_sd.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <unistd.h>

typedef struct { int enabled, automatic, pac; char host[256]; } cg_proxy;

static int cg_flag(CFDictionaryRef d, CFStringRef key) {
	int v = 0;
	CFNumberRef n = CFDictionaryGetValue(d, key);
	if (n && CFGetTypeID(n) == CFNumberGetTypeID()) CFNumberGetValue(n, kCFNumberIntType, &v);
	return v;
}

static int cg_proxies(cg_proxy *out) {
	memset(out, 0, sizeof *out);
	CFDictionaryRef d = SCDynamicStoreCopyProxies(NULL);
	if (!d) return -1;
	struct { CFStringRef on, host; } kinds[] = {
		{kSCPropNetProxiesHTTPSEnable, kSCPropNetProxiesHTTPSProxy},
		{kSCPropNetProxiesHTTPEnable, kSCPropNetProxiesHTTPProxy},
		{kSCPropNetProxiesSOCKSEnable, kSCPropNetProxiesSOCKSProxy},
	};
	for (int i = 0; i < 3 && !out->enabled; i++) {
		if (!cg_flag(d, kinds[i].on)) continue;
		out->enabled = 1;
		CFStringRef h = CFDictionaryGetValue(d, kinds[i].host);
		if (h && CFGetTypeID(h) == CFStringGetTypeID())
			CFStringGetCString(h, out->host, sizeof out->host, kCFStringEncodingUTF8);
	}
	out->pac = cg_flag(d, kSCPropNetProxiesProxyAutoConfigEnable);
	out->automatic = cg_flag(d, kSCPropNetProxiesProxyAutoDiscoveryEnable);
	CFRelease(d);
	return 0;
}

static void cg_dns(char *buf, size_t size) {
	buf[0] = 0;
	SCDynamicStoreRef s = SCDynamicStoreCreate(NULL, CFSTR("chatgoose-doctor"), NULL, NULL);
	if (!s) return;
	CFDictionaryRef d = SCDynamicStoreCopyValue(s, CFSTR("State:/Network/Global/DNS"));
	CFRelease(s);
	if (!d) return;
	CFArrayRef a = CFDictionaryGetValue(d, kSCPropNetDNSServerAddresses);
	if (a && CFGetTypeID(a) == CFArrayGetTypeID()) {
		for (CFIndex i = 0; i < CFArrayGetCount(a); i++) {
			char one[128];
			if (!CFStringGetCString(CFArrayGetValueAtIndex(a, i), one, sizeof one, kCFStringEncodingUTF8)) continue;
			if (strlen(buf) + strlen(one) + 2 > size) break;
			strlcat(buf, one, size);
			strlcat(buf, "\n", size);
		}
	}
	CFRelease(d);
}

static int cg_is_wifi(const char *bsd) {
	int wifi = 0;
	CFArrayRef all = SCNetworkInterfaceCopyAll();
	if (!all) return 0;
	CFStringRef want = CFStringCreateWithCString(NULL, bsd, kCFStringEncodingUTF8);
	for (CFIndex i = 0; i < CFArrayGetCount(all); i++) {
		SCNetworkInterfaceRef n = CFArrayGetValueAtIndex(all, i);
		CFStringRef name = SCNetworkInterfaceGetBSDName(n);
		if (name && CFEqual(name, want)) {
			CFStringRef type = SCNetworkInterfaceGetInterfaceType(n);
			wifi = type && CFEqual(type, kSCNetworkInterfaceTypeIEEE80211);
		}
	}
	CFRelease(want);
	CFRelease(all);
	return wifi;
}

typedef struct { SCDynamicStoreRef store; dispatch_queue_t queue; } cg_watch;

static void cg_changed(SCDynamicStoreRef s, CFArrayRef keys, void *info) {
	char b = 1;
	(void)!write((int)(intptr_t)info, &b, 1);
}

// cg_watch_start makes the system write one byte to fd after every change.
static int cg_watch_start(cg_watch *w, int fd) {
	fcntl(fd, F_SETFL, O_NONBLOCK);
	SCDynamicStoreContext ctx = {0, (void *)(intptr_t)fd, NULL, NULL, NULL};
	w->store = SCDynamicStoreCreate(NULL, CFSTR("chatgoose-doctor"), cg_changed, &ctx);
	if (!w->store) return -1;
	const void *patterns[] = {
		CFSTR("State:/Network/Interface/[^/]+/(IPv4|IPv6|Link)"),
		CFSTR("State:/Network/Global/(IPv4|IPv6|DNS|Proxies)"),
	};
	CFArrayRef p = CFArrayCreate(NULL, patterns, 2, &kCFTypeArrayCallBacks);
	Boolean ok = SCDynamicStoreSetNotificationKeys(w->store, NULL, p);
	CFRelease(p);
	w->queue = dispatch_queue_create("chatgoose-doctor.net", DISPATCH_QUEUE_SERIAL);
	return ok && SCDynamicStoreSetDispatchQueue(w->store, w->queue) ? 0 : -1;
}

static void cg_nop(void *x) {}

static void cg_watch_stop(cg_watch *w) {
	if (!w->store) return;
	SCDynamicStoreSetDispatchQueue(w->store, NULL);
	if (w->queue) {
		dispatch_sync_f(w->queue, NULL, cg_nop); // let a running callback finish
		dispatch_release(w->queue);
	}
	CFRelease(w->store);
}

typedef struct { int err, done, len; unsigned char data[4096]; } cg_record;

static void cg_record_cb(DNSServiceRef ref, DNSServiceFlags flags, uint32_t ifi, DNSServiceErrorType err,
	const char *name, uint16_t type, uint16_t cls, uint16_t len, const void *data, uint32_t ttl, void *ctx) {
	cg_record *r = ctx;
	r->err = err;
	r->done = 1;
	if (err == kDNSServiceErr_NoError && type == kDNSServiceType_HTTPS && len <= sizeof r->data) {
		memcpy(r->data, data, len);
		r->len = len;
	}
}

static int cg_query_https(const char *host, int timeout_ms, cg_record *r) {
	memset(r, 0, sizeof *r);
	DNSServiceRef ref;
	DNSServiceErrorType e = DNSServiceQueryRecord(&ref, kDNSServiceFlagsReturnIntermediates | kDNSServiceFlagsTimeout, 0,
		host, kDNSServiceType_HTTPS, kDNSServiceClass_IN, cg_record_cb, r);
	if (e != kDNSServiceErr_NoError) return e;
	struct pollfd p = {DNSServiceRefSockFD(ref), POLLIN, 0};
	while (!r->done) {
		int n = poll(&p, 1, timeout_ms);
		if (n <= 0) { r->err = kDNSServiceErr_Timeout; break; }
		e = DNSServiceProcessResult(ref);
		if (e != kDNSServiceErr_NoError) { r->err = e; break; }
	}
	DNSServiceRefDeallocate(ref);
	return r->err;
}
*/
import "C"

import (
	"context"
	"fmt"
	"net/netip"
	"os"
	"strings"
	"time"
	"unsafe"

	"connection-doctor/internal/dnsq"
)

func scDNS() []netip.Addr {
	var buf [2048]C.char
	C.cg_dns(&buf[0], C.size_t(len(buf)))
	var out []netip.Addr
	for _, s := range strings.Fields(C.GoString(&buf[0])) {
		if a, err := netip.ParseAddr(s); err == nil {
			out = append(out, a)
		}
	}
	return out
}

func scInterfaceType(name string) AdapterType {
	c := C.CString(name)
	defer C.free(unsafe.Pointer(c))
	if C.cg_is_wifi(c) != 0 {
		return TypeWiFi
	}
	return TypeEthernet
}

func scProxy() (Proxy, error) {
	var p C.cg_proxy
	if C.cg_proxies(&p) != 0 {
		return Proxy{}, ErrUnsupported
	}
	out := Proxy{Enabled: p.enabled != 0, Auto: p.automatic != 0, PAC: p.pac != 0}
	if out.Enabled {
		out.HostClass = hostClass(C.GoString(&p.host[0]))
	}
	return out, nil
}

func scWatch(ctx context.Context, changed func()) error {
	r, w, err := os.Pipe()
	if err != nil {
		return err
	}
	defer r.Close()
	defer w.Close()
	watch := (*C.cg_watch)(C.calloc(1, C.size_t(unsafe.Sizeof(C.cg_watch{}))))
	defer C.free(unsafe.Pointer(watch))
	defer C.cg_watch_stop(watch)
	if C.cg_watch_start(watch, C.int(w.Fd())) != 0 {
		return ErrUnsupported
	}
	stop := context.AfterFunc(ctx, func() { r.SetReadDeadline(time.Unix(1, 0)) })
	defer stop()
	buf := make([]byte, 64)
	for {
		if _, err := r.Read(buf); err != nil {
			return nil
		}
		changed()
	}
}

func dnssdHTTPS(ctx context.Context, host string) ([]netip.Addr, error) {
	timeout := 4 * time.Second
	if dl, ok := ctx.Deadline(); ok {
		timeout = min(timeout, time.Until(dl))
	}
	name := C.CString(host + ".")
	defer C.free(unsafe.Pointer(name))
	rec := (*C.cg_record)(C.malloc(C.size_t(unsafe.Sizeof(C.cg_record{}))))
	defer C.free(unsafe.Pointer(rec))
	switch e := C.cg_query_https(name, C.int(timeout.Milliseconds()), rec); e {
	case C.kDNSServiceErr_NoError:
		return dnsq.HintsFromRDATA(C.GoBytes(unsafe.Pointer(&rec.data[0]), rec.len)), nil
	case C.kDNSServiceErr_NoSuchRecord, C.kDNSServiceErr_NoSuchName:
		return nil, nil
	case C.kDNSServiceErr_PolicyDenied, C.kDNSServiceErr_NoAuth, C.kDNSServiceErr_NotPermitted:
		return nil, ErrProtected
	case C.kDNSServiceErr_Timeout:
		return nil, context.DeadlineExceeded
	default:
		return nil, fmt.Errorf("dns-sd: %d", int(e))
	}
}
