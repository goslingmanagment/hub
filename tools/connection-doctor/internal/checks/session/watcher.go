package session

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

	"connection-doctor/internal/engine"
	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
)

// Watcher turns changes of adapters, routes, DNS and proxy into events.
type Watcher struct {
	Env  *engine.Env
	Poll time.Duration
	// OnEvent receives every change; it must not block.
	OnEvent func(kind, text string)

	addrs    map[targets.ID]netip.Addr
	resolved time.Time
	last     *state
}

type state struct {
	adapters map[string]platform.Adapter
	routes   map[targets.ID]string // no entry: address still unknown, "": no way to it
	dns      string
	proxy    platform.Proxy
}

var watched = []targets.ID{targets.Hub, targets.Chat, targets.Previews}

// Run looks after every system notification and, in case one is missed, every
// Poll interval.
func (w *Watcher) Run(ctx context.Context) {
	bump := make(chan struct{}, 1)
	go w.Env.Platform.Watch(ctx, func() {
		select {
		case bump <- struct{}{}:
		default:
		}
	})
	t := time.NewTicker(w.Poll)
	defer t.Stop()
	for {
		w.look(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-bump:
			// Several notifications come in a row; one look covers them all.
			select {
			case <-ctx.Done():
				return
			case <-time.After(min(200*time.Millisecond, w.Poll)):
			}
		}
	}
}

func (w *Watcher) look(ctx context.Context) {
	if w.addrs == nil {
		w.addrs = map[targets.ID]netip.Addr{}
	}
	if len(w.addrs) < len(watched) && time.Since(w.resolved) > 10*w.Poll {
		w.resolved = time.Now()
		for _, id := range watched {
			if _, ok := w.addrs[id]; ok {
				continue
			}
			c, cancel := context.WithTimeout(ctx, 2*time.Second)
			if a, err := w.Env.Net.Resolve(c, "ip4", targets.Get(id).Host); err == nil && len(a) > 0 {
				w.addrs[id] = a[0]
			}
			cancel()
		}
	}
	list, err := w.Env.Platform.Adapters()
	if err != nil {
		return
	}
	now := &state{adapters: map[string]platform.Adapter{}, routes: map[targets.ID]string{}}
	var dns []string
	for _, a := range list {
		now.adapters[fmt.Sprint(a.Index, a.Driver)] = a
		for _, d := range a.DNS {
			if s := d.String(); !slices.Contains(dns, s) {
				dns = append(dns, s)
			}
		}
	}
	now.dns = strings.Join(dns, ", ")
	for id, a := range w.addrs {
		now.routes[id] = ""
		if r, err := w.Env.Platform.Route(a); err == nil {
			now.routes[id] = r.Adapter.Label()
		}
	}
	now.proxy, _ = w.Env.Platform.Proxy()
	if w.last != nil {
		w.compare(w.last, now)
	}
	w.last = now
}

func (w *Watcher) compare(a, b *state) {
	for k, x := range b.adapters {
		if _, ok := a.adapters[k]; !ok {
			w.OnEvent("adapter_up", "Подключился адаптер. "+x.Label())
		}
	}
	for k, x := range a.adapters {
		if _, ok := b.adapters[k]; !ok {
			w.OnEvent("adapter_down", "Отключился адаптер. "+x.Label())
		}
	}
	for _, id := range watched {
		x, known := a.routes[id]
		y := b.routes[id]
		if !known || x == y {
			continue
		}
		if y == "" {
			y = "пути нет"
		}
		w.OnEvent("route_changed", "Маршрут, "+targets.Get(id).Title+". Теперь: "+y)
	}
	if a.dns != b.dns {
		w.OnEvent("dns_changed", "DNS системы: "+b.dns)
	}
	if a.proxy != b.proxy {
		w.OnEvent("proxy_changed", "Изменились настройки прокси")
	}
}
