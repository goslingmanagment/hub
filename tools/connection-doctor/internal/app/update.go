package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"connection-doctor/internal/platform"
	"connection-doctor/internal/targets"
)

// Only released versions are compared: a build of a developer has no newer one.
var reVersion = regexp.MustCompile(`^\d{1,4}\.\d{1,4}\.\d{1,4}$`)

// release is a version newer than this program and the page that offers it.
type release struct{ version, page string }

// checkUpdate asks our site once, at the start, whether a newer version is out.
// The request carries no ticket. Nothing is downloaded or replaced: the window
// only offers to open the page.
func (a *App) checkUpdate(ctx context.Context) {
	for _, id := range []targets.ID{targets.DiagCom, targets.DiagAgency} {
		site := "https://" + targets.Get(id).Host
		v, err := a.latest(ctx, site+targets.PathLatest)
		if err != nil {
			continue
		}
		if newer(v, a.Version) {
			a.edit(func(*View) { a.newest = release{version: v, page: site + targets.PathPage} })
		}
		return
	}
}

// latest reads the version published for this system, or "" when there is none.
func (a *App) latest(ctx context.Context, url string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", a.client.UserAgent)
	res, err := a.client.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", errors.New("latest version: " + strconv.Itoa(res.StatusCode))
	}
	var all map[string]struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 16<<10)).Decode(&all); err != nil {
		return "", err
	}
	return all[a.Env.Platform.Info().Platform].Version, nil
}

func newer(published, ours string) bool {
	return reVersion.MatchString(published) && reVersion.MatchString(ours) && platform.CompareVersions(published, ours) > 0
}
