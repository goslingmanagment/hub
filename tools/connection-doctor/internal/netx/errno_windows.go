package netx

import "golang.org/x/sys/windows"

var (
	errRefused     = []error{windows.WSAECONNREFUSED}
	errReset       = []error{windows.WSAECONNRESET, windows.WSAECONNABORTED}
	errUnreachable = []error{windows.WSAENETUNREACH, windows.WSAEHOSTUNREACH, windows.WSAENETDOWN, windows.WSAEADDRNOTAVAIL, windows.WSAEAFNOSUPPORT}
	errFiltered    = []error{windows.WSAEACCES}
)
