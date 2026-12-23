package testbed

import (
	"crypto/aes"
	"crypto/cipher"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"connection-doctor/internal/targets"
)

// Diag plays the static probes of our nginx: agency-site/deploy/server-nginx.sh.
// The times are short here.
type Diag struct {
	Drip       time.Duration // the whole stream
	DripAtOnce bool          // not a byte until the end, then everything
	Hold       time.Duration
	HoldLong   time.Duration
	Blob       time.Duration // slows the 8 MiB file down to this time
	Sink       time.Duration // delay before the answer
	Busy       bool          // 429 to everything heavy
	Next       http.Handler
}

func (d *Diag) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch path {
	case targets.PathDrip, targets.PathHold, targets.PathHoldLong, targets.PathBlob, targets.PathSink:
		if d.Busy {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
	}
	switch path {
	case targets.PathDrip:
		const size = 512
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Content-Length", strconv.Itoa(40*size))
		if d.DripAtOnce && !wait(r, d.Drip) {
			return
		}
		for i := range 40 {
			fmt.Fprintf(w, "%-510s\n\n", fmt.Sprintf("id: %d\ndata: %d ", i+1, i+1))
			w.(http.Flusher).Flush()
			if !d.DripAtOnce && !wait(r, d.Drip/40) {
				return
			}
		}
	case targets.PathHold:
		if wait(r, d.Hold) {
			io.WriteString(w, `{"held":true}`)
		}
	case targets.PathHoldLong:
		if wait(r, d.HoldLong) {
			io.WriteString(w, `{"held":true}`)
		}
	case targets.PathBlob:
		b := blob()
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		const pieces = 64
		for i := range pieces {
			w.Write(b[i*len(b)/pieces : (i+1)*len(b)/pieces])
			if d.Blob > 0 && !wait(r, d.Blob/pieces) {
				return
			}
		}
	case targets.PathSink:
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.ContentLength < 0 {
			w.WriteHeader(http.StatusLengthRequired)
			return
		}
		if n, err := io.Copy(io.Discard, r.Body); err != nil || n != r.ContentLength {
			return
		}
		if wait(r, d.Sink) {
			w.WriteHeader(http.StatusNoContent)
		}
	default:
		if d.Next != nil {
			d.Next.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	}
}

func wait(r *http.Request, d time.Duration) bool {
	if d <= 0 {
		return true
	}
	select {
	case <-r.Context().Done():
		return false
	case <-time.After(d):
		return true
	}
}

// blob is the very file the server has: AES-CTR noise under a public key.
var blob = sync.OnceValue(func() []byte {
	c, err := aes.NewCipher([]byte("chatgoosedoctor!"))
	if err != nil {
		panic(err)
	}
	b := make([]byte, targets.BlobBytes)
	cipher.NewCTR(c, make([]byte, aes.BlockSize)).XORKeyStream(b, b)
	return b
})
