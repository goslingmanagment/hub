//go:build noawg

package vpnprobe

import (
	"context"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

// Built says whether this program can raise a tunnel.
const Built = false

type opener struct{}

// Run answers without doing anything: the tunnel is not compiled in.
func Run(_ context.Context, c Config) engine.Report {
	r := engine.Skip("В этой версии программы пробы VPN нет")
	r.Err = &engine.CheckError{Class: CodeNotInBuild, Stage: "run"}
	return single(c.Env, r, engine.NewVerdict(CodeNotInBuild, wire.StatusUnknown, "Пробы VPN нет в этой версии", "Скачайте более новую версию программы", "vpn.probe"))
}
