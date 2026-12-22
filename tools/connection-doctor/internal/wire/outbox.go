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

// NewOutbox does not touch the disk: the folder appears with the first report.
func NewOutbox(dir string) *Outbox { return &Outbox{dir: dir, now: time.Now} }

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
	raw, err := json.Marshal(Entry{
		V: 1, TicketSHA256: ticketHash, CreatedAt: now.UTC(), Suite: env.Suite,
		Phase: env.Run.Phase, EpisodeID: env.Run.EpisodeID, Body: string(body),
	})
	if err != nil {
		return err
	}
	name := fmt.Sprintf("%013d-%s-%s.json", now.UnixMilli(), env.Run.EpisodeID, env.Run.Phase)
	if err := os.MkdirAll(o.dir, 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(o.dir, name+".tmp")
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, filepath.Join(o.dir, name)); err != nil {
		os.Remove(tmp)
		return err
	}
	o.load()
	return nil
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
	if id != "" && filepath.Base(id) == id {
		os.Remove(filepath.Join(o.dir, id))
	}
}

// load reads the folder oldest first and enforces age, count and size limits.
func (o *Outbox) load() []Entry {
	files, err := os.ReadDir(o.dir) // sorted by name, and names start with the time
	if err != nil {
		return nil
	}
	var keep []Entry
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
		age := time.Duration(0)
		if err == nil && json.Unmarshal(raw, &e) == nil {
			age = o.now().Sub(e.CreatedAt)
		}
		if e.V != 1 || e.Body == "" || age > outboxTTL || age < -outboxTTL {
			os.Remove(path)
			continue
		}
		e.name, e.size = f.Name(), int64(len(raw))
		keep = append(keep, e)
	}
	total := int64(0)
	for i := len(keep) - 1; i >= 0; i-- {
		total += keep[i].size
		if len(keep)-i > outboxMaxEntries || total > outboxMaxBytes {
			for _, old := range keep[:i+1] {
				os.Remove(filepath.Join(o.dir, old.name))
			}
			return keep[i+1:]
		}
	}
	return keep
}
