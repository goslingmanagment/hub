//go:build nofx

package firefox

import (
	"context"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/wire"
)

// Built says whether this program can look into the profile.
const Built = false

// Checks answers without doing anything: the reader is not compiled in.
func Checks() []engine.Check {
	return []engine.Check{engine.Func{
		S: engine.Spec{Type: typeProfile, V: 1, Group: Suite, Title: "Настройки Firefox", Privacy: engine.PrivacyBrowser, Timeout: 5 * time.Second, OptIn: true},
		F: func(context.Context, *engine.Env) engine.Result {
			r := engine.Skip("В этой версии программы проверки Firefox нет")
			r.Err = &engine.CheckError{Class: CodeNotBuilt, Stage: "run"}
			return r
		},
	}}
}

func judge(engine.Result) []engine.Verdict {
	return []engine.Verdict{engine.NewVerdict(CodeNotBuilt, wire.StatusUnknown, "Проверки Firefox нет в этой версии", "Скачайте более новую версию программы", typeProfile)}
}
