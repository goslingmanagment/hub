package platform

import (
	"net"
	"net/netip"
)

// routeByConnect finds the adapter the system would use: a connected UDP socket
// gets its source address from the routing table and sends nothing.
func routeByConnect(to netip.Addr, adapters []Adapter) (Route, error) {
	c, err := net.Dial("udp", netip.AddrPortFrom(to, 443).String())
	if err != nil {
		return Route{}, err
	}
	defer c.Close()
	local, _ := c.LocalAddr().(*net.UDPAddr)
	ifs, err := net.Interfaces()
	if err != nil {
		return Route{}, err
	}
	for _, i := range ifs {
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && local != nil && n.IP.Equal(local.IP) {
				if ad, ok := findAdapter(adapters, i.Index); ok {
					return Route{Adapter: ad, Gateway: true}, nil
				}
			}
		}
	}
	return Route{}, ErrUnsupported
}

// families reports which address families an adapter really carries. Addresses
// themselves stay here: an IPv6 one may contain the MAC address.
func families(i net.Interface) (v4, v6 bool) {
	addrs, _ := i.Addrs()
	for _, a := range addrs {
		n, ok := a.(*net.IPNet)
		if !ok || n.IP.IsLinkLocalUnicast() {
			continue
		}
		if n.IP.To4() != nil {
			v4 = true
		} else {
			v6 = true
		}
	}
	return
}
