// Package wintun is a no-op stand-in for golang.zx2c4.com/wintun.
//
// Doctor never creates an OS tunnel adapter. The stub only lets the upstream
// `tun` package compile on Windows (from v1.2, the live VPN probe) without the
// real wrapper, so the driver DLL name never ends up in the binary.
package wintun

import (
	"errors"

	"golang.org/x/sys/windows"
)

var errNoAdapter = errors.New("os tunnel adapters are not supported in this build")

const (
	AdapterNameMax  = 128
	PacketSizeMax   = 0xffff
	RingCapacityMin = 0x20000
	RingCapacityMax = 0x4000000
)

type (
	Adapter struct{}
	Session struct{}
)

func CreateAdapter(string, string, *windows.GUID) (*Adapter, error) { return nil, errNoAdapter }
func OpenAdapter(string) (*Adapter, error)                          { return nil, errNoAdapter }
func Uninstall() error                                              { return errNoAdapter }
func RunningVersion() (uint32, error)                               { return 0, errNoAdapter }

func (*Adapter) Close() error                         { return nil }
func (*Adapter) LUID() uint64                         { return 0 }
func (*Adapter) StartSession(uint32) (Session, error) { return Session{}, errNoAdapter }

func (Session) End()                                   {}
func (Session) ReadWaitEvent() windows.Handle          { return 0 }
func (Session) ReceivePacket() ([]byte, error)         { return nil, errNoAdapter }
func (Session) ReleaseReceivePacket([]byte)            {}
func (Session) AllocateSendPacket(int) ([]byte, error) { return nil, errNoAdapter }
func (Session) SendPacket([]byte)                      {}
