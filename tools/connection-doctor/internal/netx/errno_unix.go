//go:build unix

package netx

import "syscall"

var (
	errRefused     = []error{syscall.ECONNREFUSED}
	errReset       = []error{syscall.ECONNRESET, syscall.ECONNABORTED, syscall.EPIPE}
	errUnreachable = []error{syscall.ENETUNREACH, syscall.EHOSTUNREACH, syscall.ENETDOWN, syscall.EADDRNOTAVAIL, syscall.EAFNOSUPPORT}
	errFiltered    = []error{syscall.EACCES, syscall.EPERM}
)
