package awg

import (
	"sync"

	"github.com/amnezia-vpn/amneziawg-go/v3/tun"
)

// Primed holds back the first read of the device until the settings are in. The
// library reads the padding S4 once before it waits for a packet, so without
// this the first packet of either side leaves with the padding of plain
// WireGuard, and the other side drops it.
type Primed struct {
	tun.Device
	ready chan struct{}
	open  sync.Once
	asked bool // only the single reader of the device touches it
}

func Prime(d tun.Device) *Primed { return &Primed{Device: d, ready: make(chan struct{})} }

// Ready lets the reader start over with the settings of this moment.
func (p *Primed) Ready() { p.open.Do(func() { close(p.ready) }) }

func (p *Primed) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	if !p.asked {
		p.asked = true
		<-p.ready
		return 0, nil
	}
	return p.Device.Read(bufs, sizes, offset)
}

func (p *Primed) Close() error {
	p.Ready()
	return p.Device.Close()
}
