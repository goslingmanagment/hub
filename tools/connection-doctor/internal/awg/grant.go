package awg

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// Secret is a base64 value that never becomes a string, so that it can be wiped.
type Secret []byte

func (s *Secret) UnmarshalJSON(b []byte) error {
	if len(b) < 2 || b[0] != '"' {
		return errors.New("a key must be a string")
	}
	b = b[1 : len(b)-1]
	out := make([]byte, base64.StdEncoding.DecodedLen(len(b)))
	n, err := base64.StdEncoding.Decode(out, b)
	if err != nil || n != KeyBytes {
		clear(out)
		return errors.New("a key must be 32 bytes in base64")
	}
	*s = out[:n]
	return nil
}

// Params are the masking parameters of AmneziaWG by its own names: Jc, S1, H1.
type Params map[string]json.RawMessage

// headerKey is the one parameter that is a secret.
const headerKey = "headerProtectionKey"

// Parameters of the device that may come from outside. Anything else could change
// more than the masking.
var knownParams = []string{
	"jc", "jmin", "jmax", "s1", "s2", "s3", "s4", "h1", "h2", "h3", "h4", "i1", "i2", "i3", "i4", "i5",
	"content_padding_addition", "rekey_after_time", "rekey_timeout", "reject_after_time", "keepalive_timeout",
	"max_handshake_attempts", "random_trailers", "disable_cookies",
}

var reParam = regexp.MustCompile(`^[ -~]+$`)

func snake(name string) string {
	var b strings.Builder
	for i, r := range name {
		if unicode.IsUpper(r) && i > 0 {
			b.WriteByte('_')
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}

// settings writes the parameters as lines of the device's own protocol.
func (p Params) settings(out *secretText) error {
	names := make([]string, 0, len(p))
	for n := range p {
		names = append(names, n)
	}
	slices.Sort(names)
	for _, name := range names {
		if name == headerKey {
			var k Secret
			if err := k.UnmarshalJSON(p[name]); err != nil {
				return err
			}
			out.key("header_protection_key", k)
			clear(k)
			continue
		}
		key := snake(name)
		if !slices.Contains(knownParams, key) {
			return fmt.Errorf("unknown masking parameter %.24q", name)
		}
		var v any
		if err := json.Unmarshal(p[name], &v); err != nil {
			return fmt.Errorf("masking parameter %s: %w", name, err)
		}
		switch x := v.(type) {
		case float64:
			if x != math.Trunc(x) || x < 0 || x > math.MaxUint32 {
				return fmt.Errorf("masking parameter %s is not a whole number", name)
			}
			out.line(key, strconv.FormatFloat(x, 'f', 0, 64))
		case string:
			if x == "" {
				continue // an unused I-packet
			}
			if len(x) > 4000 || !reParam.MatchString(x) {
				return fmt.Errorf("masking parameter %s has forbidden characters", name)
			}
			out.line(key, x)
		case bool:
			out.line(key, strconv.FormatBool(x))
		default:
			return fmt.Errorf("masking parameter %s has a wrong type", name)
		}
	}
	return nil
}

// secretText is a device configuration that can be wiped after use. The device
// itself still makes short-lived copies that Go cannot wipe; they die with the
// process, and the key they hold dies within the hour.
type secretText struct{ b []byte }

func (t *secretText) line(key, value string) {
	t.b = append(t.b, key...)
	t.b = append(t.b, '=')
	t.b = append(t.b, value...)
	t.b = append(t.b, '\n')
}

func (t *secretText) key(name string, k []byte) {
	t.b = append(t.b, name...)
	t.b = append(t.b, '=')
	t.b = hex.AppendEncode(t.b, k)
	t.b = append(t.b, '\n')
}

func (t *secretText) wipe() { clear(t.b[:cap(t.b)]); t.b = t.b[:0] }

func newSecretText() *secretText { return &secretText{b: make([]byte, 0, 32<<10)} }

// Grant is one hourly key as Hub gives it out (diagVpnProbeResponseSchema). It
// lives in memory only and is wiped after the probe.
type Grant struct {
	Node             string    `json:"node"`
	Mode             string    `json:"mode"`
	Endpoint         string    `json:"endpoint"`
	Port             int       `json:"port"`
	ServerPublicKey  Secret    `json:"serverPublicKey"`
	ClientAddress    string    `json:"clientAddress"`
	ClientPrivateKey Secret    `json:"clientPrivateKey"`
	PresharedKey     Secret    `json:"presharedKey"`
	TunnelTarget     string    `json:"tunnelTarget"`
	MTU              int       `json:"mtu"`
	AWGParams        Params    `json:"awgParams"`
	ConfigVersion    string    `json:"configVersion"`
	ExpiresAt        time.Time `json:"expiresAt"`

	self, target netip.Addr
}

var reVersion = regexp.MustCompile(`^[0-9a-f]{8}$`)

// ParseGrant reads and checks an answer of Hub. The caller wipes body.
func ParseGrant(body []byte) (*Grant, error) {
	g := &Grant{}
	if err := json.Unmarshal(body, g); err != nil {
		g.Wipe()
		return nil, errors.New("the key does not have the expected form") // the text of err may quote a key
	}
	if err := g.check(); err != nil {
		g.Wipe()
		return nil, err
	}
	return g, nil
}

func (g *Grant) check() error {
	self, err1 := netip.ParsePrefix(g.ClientAddress)
	target, err2 := netip.ParseAddr(g.TunnelTarget)
	switch {
	case len(g.ServerPublicKey) != KeyBytes, len(g.ClientPrivateKey) != KeyBytes, len(g.PresharedKey) != KeyBytes:
		return errors.New("a key is missing")
	case err1 != nil, err2 != nil, self.Bits() != 32, !Network.Contains(self.Addr()), !Network.Contains(target), self.Addr() == target:
		return errors.New("the addresses inside the tunnel are not the agreed ones")
	case g.Port < 1 || g.Port > 65535, g.Endpoint == "", g.MTU < 576 || g.MTU > 1500:
		return errors.New("the endpoint or the MTU is out of range")
	case !reVersion.MatchString(g.ConfigVersion):
		return errors.New("the settings have no version")
	}
	g.self, g.target = self.Addr(), target
	return nil
}

// Wipe zeroes every key.
func (g *Grant) Wipe() {
	clear(g.ServerPublicKey)
	clear(g.ClientPrivateKey)
	clear(g.PresharedKey)
	for _, v := range g.AWGParams {
		clear(v)
	}
	g.AWGParams = nil
}
