// Package dnsq sends one DNS question over a socket and reads address hints from
// HTTPS records. Ordinary lookups go through the system resolver instead.
package dnsq

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

var ErrMismatch = errors.New("dns: answer does not match the question")

func build(id uint16, host string, qtype dnsmessage.Type) ([]byte, error) {
	name, err := dnsmessage.NewName(host + ".")
	if err != nil {
		return nil, err
	}
	b := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: id, RecursionDesired: true})
	b.StartQuestions()
	b.Question(dnsmessage.Question{Name: name, Type: qtype, Class: dnsmessage.ClassINET})
	b.StartAdditionals()
	var h dnsmessage.ResourceHeader
	h.SetEDNS0(1232, dnsmessage.RCodeSuccess, false)
	b.OPTResource(h, dnsmessage.OPTResource{})
	return b.Finish()
}

// Exchange asks over conn, which is either a connected UDP or a TCP socket.
func Exchange(ctx context.Context, conn net.Conn, host string, qtype dnsmessage.Type) (*dnsmessage.Message, error) {
	if dl, ok := ctx.Deadline(); ok {
		conn.SetDeadline(dl)
	} else {
		conn.SetDeadline(time.Now().Add(3 * time.Second))
	}
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	id := uint16(rand.Uint32())
	q, err := build(id, host, qtype)
	if err != nil {
		return nil, err
	}
	_, packet := conn.(net.PacketConn)
	buf := make([]byte, 64<<10)
	if packet {
		if _, err := conn.Write(q); err != nil {
			return nil, err
		}
		for {
			n, err := conn.Read(buf)
			if err != nil {
				return nil, err
			}
			if m, err := parse(buf[:n], id); err == nil {
				return m, nil
			}
		}
	}
	if _, err := conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(q))), q...)); err != nil {
		return nil, err
	}
	if _, err := io.ReadFull(conn, buf[:2]); err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint16(buf))
	if _, err := io.ReadFull(conn, buf[:n]); err != nil {
		return nil, err
	}
	return parse(buf[:n], id)
}

func parse(b []byte, id uint16) (*dnsmessage.Message, error) {
	var m dnsmessage.Message
	if err := m.Unpack(b); err != nil {
		return nil, err
	}
	if m.ID != id || !m.Response {
		return nil, ErrMismatch
	}
	return &m, nil
}

// LookupHTTPS asks each server in turn for the HTTPS record of host and returns
// the address hints. A truncated UDP answer is repeated over TCP.
func LookupHTTPS(ctx context.Context, servers []netip.Addr, host string) ([]netip.Addr, error) {
	last := errors.New("dns: no servers")
	for _, srv := range servers {
		m, err := ask(ctx, "udp", srv, host)
		if err == nil && m.Truncated {
			m, err = ask(ctx, "tcp", srv, host)
		}
		if err == nil {
			return Hints(m), nil
		}
		last = err
		if ctx.Err() != nil {
			break
		}
	}
	return nil, last
}

func ask(ctx context.Context, network string, srv netip.Addr, host string) (*dnsmessage.Message, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var d net.Dialer
	c, err := d.DialContext(ctx, network, netip.AddrPortFrom(srv, 53).String())
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return Exchange(ctx, c, host, dnsmessage.TypeHTTPS)
}

// Hints collects ipv4hint and ipv6hint of every HTTPS record in the answer.
func Hints(m *dnsmessage.Message) []netip.Addr {
	var out []netip.Addr
	for _, r := range m.Answers {
		if h, ok := r.Body.(*dnsmessage.HTTPSResource); ok {
			out = append(out, svcbHints(&h.SVCBResource)...)
		}
	}
	return out
}

func svcbHints(r *dnsmessage.SVCBResource) []netip.Addr {
	var out []netip.Addr
	for key, size := range map[dnsmessage.SVCParamKey]int{dnsmessage.SVCParamIPv4Hint: 4, dnsmessage.SVCParamIPv6Hint: 16} {
		v, _ := r.GetParam(key)
		for ; len(v) >= size; v = v[size:] {
			a, _ := netip.AddrFromSlice(v[:size])
			out = append(out, a)
		}
	}
	return out
}

// HintsFromRDATA reads the hints from raw record data, as macOS returns it.
func HintsFromRDATA(rdata []byte) []netip.Addr {
	// Wrap the data into a one-record message and let dnsmessage do the parsing.
	b := binary.BigEndian.AppendUint16(nil, 0) // ID
	b = append(b, 0x80, 0, 0, 0, 0, 1, 0, 0, 0, 0)
	b = append(b, 0) // root name
	b = binary.BigEndian.AppendUint16(b, uint16(dnsmessage.TypeHTTPS))
	b = binary.BigEndian.AppendUint16(b, uint16(dnsmessage.ClassINET))
	b = append(b, 0, 0, 0, 0)
	b = binary.BigEndian.AppendUint16(b, uint16(len(rdata)))
	b = append(b, rdata...)
	var m dnsmessage.Message
	if m.Unpack(b) != nil {
		return nil
	}
	return Hints(&m)
}
