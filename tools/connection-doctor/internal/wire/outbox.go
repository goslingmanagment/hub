package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	outboxMaxEntries = 20
	outboxMaxBytes   = 2 << 20
	outboxTTL        = 24 * time.Hour
)

// Outbox is a folder of plain files: the sanitised report and the SHA-256 of the
// ticket it belongs to. There is nothing secret in it, so nothing is encrypted.
type Outbox struct {
	dir string
	now func() time.Time
	mu  sync.Mutex
	mem []Entry // what the disk refused to take: it lives until the window closes
}

type Entry struct {
	V            int       `json:"v"`
	TicketSHA256 string    `json:"ticket_sha256"`
	CreatedAt    time.Time `json:"createdAt"`
	Suite        string    `json:"suite"`
	Phase        string    `json:"phase"`
	EpisodeID    string    `json:"episodeId"`
	Body         string    `json:"body"`

	name string
	size int64
}

// ID names the entry inside the folder.
func (e Entry) ID() string { return e.name }

// NewOutbox does not touch the disk: the folder appears with the first report. With
// an empty name everything stays in memory.
func NewOutbox(dir string) *Outbox { return &Outbox{dir: dir, now: time.Now} }

// ErrNotStored: the disk is full or closed to us. The report is in the queue all the
// same, but only until the window closes.
var ErrNotStored = errors.New("outbox: kept in memory only")

// Put stores a report for the given ticket hash and drops what exceeds the limits.
func (o *Outbox) Put(ticketHash string, env *Envelope, body []byte) error {
	if len(ticketHash) != 64 {
		return errors.New("outbox: ticket hash expected")
	}
	if HasSecret(string(body)) {
		return ErrSecret
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	e := Entry{
		V: 1, TicketSHA256: ticketHash, CreatedAt: now.UTC(), Suite: env.Suite,
		Phase: env.Run.Phase, EpisodeID: env.Run.EpisodeID, Body: string(body),
	}
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	e.name, e.size = fmt.Sprintf("%013d-%s-%s.json", now.UnixMilli(), env.Run.EpisodeID, env.Run.Phase), int64(len(raw))
	if err := o.write(e.name, raw); err != nil {
		o.mem = append(o.mem, e)
		o.load()
		return fmt.Errorf("%w: %w", ErrNotStored, err)
	}
	o.load()
	return nil
}

func (o *Outbox) write(name string, raw []byte) error {
	if o.dir == "" {
		return errors.New("no folder")
	}
	if err := os.MkdirAll(o.dir, 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(o.dir, name+".tmp")
	err := os.WriteFile(tmp, raw, 0o600)
	if err == nil {
		err = os.Rename(tmp, filepath.Join(o.dir, name))
	}
	if err != nil {
		os.Remove(tmp) // a full disk leaves a part of it
	}
	return err
}

// OnlyInMemory tells whether some reports of this ticket would be lost with the window.
func (o *Outbox) OnlyInMemory(ticketHash string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.load()
	return slices.ContainsFunc(o.mem, func(e Entry) bool { return e.TicketSHA256 == ticketHash })
}

// Pending returns the reports of this ticket, oldest first. Reports of other
// tickets stay on disk until they expire and are never sent.
func (o *Outbox) Pending(ticketHash string) []Entry {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.DeleteFunc(o.load(), func(e Entry) bool { return e.TicketSHA256 != ticketHash })
}

func (o *Outbox) Remove(id string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.drop(id)
}

func (o *Outbox) drop(id string) {
	o.mem = slices.DeleteFunc(o.mem, func(e Entry) bool { return e.name == id })
	if o.dir != "" && id != "" && filepath.Base(id) == id {
		os.Remove(filepath.Join(o.dir, id))
	}
}

// load reads the folder oldest first and enforces age, count and size limits.
func (o *Outbox) load() []Entry {
	var files []os.DirEntry
	if o.dir != "" {
		files, _ = os.ReadDir(o.dir)
	}
	old := func(e Entry) bool { age := o.now().Sub(e.CreatedAt); return age > outboxTTL || age < -outboxTTL }
	o.mem = slices.DeleteFunc(o.mem, old)
	keep := slices.Clone(o.mem)
	for _, f := range files {
		path := filepath.Join(o.dir, f.Name())
		if !strings.HasSuffix(f.Name(), ".json") {
			if strings.HasSuffix(f.Name(), ".tmp") {
				os.Remove(path)
			}
			continue
		}
		var e Entry
		raw, err := os.ReadFile(path)
		if err != nil || json.Unmarshal(raw, &e) != nil || e.V != 1 || e.Body == "" || old(e) {
			os.Remove(path)
			continue
		}
		e.name, e.size = f.Name(), int64(len(raw))
		keep = append(keep, e)
	}
	slices.SortFunc(keep, func(a, b Entry) int { return strings.Compare(a.name, b.name) }) // names start with the time
	total := int64(0)
	for i := len(keep) - 1; i >= 0; i-- {
		total += keep[i].size
		if len(keep)-i > outboxMaxEntries || total > outboxMaxBytes {
			for _, extra := range keep[:i+1] {
				o.drop(extra.name)
			}
			return keep[i+1:]
		}
	}
	return keep
}
