package awg

import (
	"encoding/base64"
	"testing"
	"time"
)

// The same vectors are in tests/connectivity-vpn-probe.test.ts of Hub. When one
// side changes the derivation, both tests must change together.
func TestSlotVectors(t *testing.T) {
	seed := make([]byte, KeyBytes)
	for i := range seed {
		seed[i] = byte(i)
	}
	for _, v := range []struct {
		slot                       Slot
		private, preshared, public string
		address, target            string
	}{
		{Slot{"vpn-test", "awg31", 490000, 0}, "cKgZ9JDJLZFjtP/PFRi9iqcKttoawqvqt00qLVr1AnQ=", "Gnq5I9klWhSHcYvoxM4FZ4/gRs1n9129hZkMXYM+25Y=", "", "198.18.240.10/32", "198.18.240.1"},
		{Slot{"vpn-test", "awg31", 490001, 99}, "+FAdVyoD5bbrW1vnVQ31s8xp7ouIBFUtvSH9+70HNFQ=", "NBk345LlTNHb8IWHRy8aQZnwkeAEeR4Wu0qSc9x8Ld0=", "", "198.18.241.109/32", "198.18.241.1"},
		{Slot{"vpn-test", "wg", 490000, 42}, "sBnnlct6FwU6Bp2mvtrb61OKShZF5gd0AkGtC9B2q1w=", "/35T/sScy8dpX1HXAfSSdzwBG9I9ku70Dx3ll9UeBNM=", "", "198.18.240.52/32", "198.18.240.1"},
	} {
		priv, err := v.slot.Private(seed)
		if err != nil {
			t.Fatal(err)
		}
		psk, _ := v.slot.Preshared(seed)
		if got := base64.StdEncoding.EncodeToString(priv[:]); got != v.private {
			t.Errorf("%+v: private %s, want %s", v.slot, got, v.private)
		}
		if got := base64.StdEncoding.EncodeToString(psk[:]); got != v.preshared {
			t.Errorf("%+v: preshared %s, want %s", v.slot, got, v.preshared)
		}
		if priv[0]&7 != 0 || priv[31]&0xc0 != 0x40 {
			t.Errorf("%+v: the key is not clamped", v.slot)
		}
		if v.slot.Address().String() != v.address || Target(v.slot.Epoch).String() != v.target {
			t.Errorf("%+v: %s, %s", v.slot, v.slot.Address(), Target(v.slot.Epoch))
		}
	}
}

func TestEpoch(t *testing.T) {
	at := time.Unix(490000*3600, 0)
	if EpochAt(at) != 490000 || EpochAt(at.Add(-time.Second)) != 489999 || EpochAt(at.Add(time.Hour-time.Second)) != 490000 {
		t.Error("an epoch is one hour of Unix time")
	}
}
