// Read-only seat previews. Only serve sessions in the site's current schedule.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/icirena"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

var origins = map[string]string{"broadway": "https://www.cinema.com.hk/hk/show/", "cgv": "https://cgv.com.hk/zh/show/", "cineart": "https://cinearthouse.com.hk/hk/show/"}
var client = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var missing = errors.New("no plan")

type seat struct {
	Number string `json:"number"`
	State  string `json:"state"`
}
type row struct {
	Name  string  `json:"name"`
	Seats []*seat `json:"seats"`
}
type plan struct {
	House      string  `json:"house,omitempty"`
	Areas      [][]row `json:"areas"`
	Simplified bool    `json:"simplified"`
}

func sections(groups []icirena.Section) plan {
	var p plan
	for _, group := range groups {
		var rows []row
		for _, s := range group.Seats {
			if s.Row < 1 || s.Row > 100 || s.Column < 1 || s.Column > 200 || s.Status == nil {
				return plan{}
			}
			for len(rows) < s.Row {
				rows = append(rows, row{Seats: []*seat{}})
			}
			r := &rows[s.Row-1]
			r.Name = s.RowName
			for len(r.Seats) < s.Column {
				r.Seats = append(r.Seats, nil)
			}
			state := "blocked"
			switch *s.Status {
			case 0:
				state = "sold"
			case 1:
				state = "free"
				if s.Flag == 4 || s.Flag == 12 {
					state = "wheelchair"
				}
			}
			if r.Seats[s.Column-1] != nil {
				return plan{}
			}
			r.Seats[s.Column-1] = &seat{s.ColumnName, state}
		}
		width := 0
		for _, r := range rows {
			width = max(width, len(r.Seats))
		}
		for i := range rows {
			for len(rows[i].Seats) < width {
				rows[i].Seats = append(rows[i].Seats, nil)
			}
		}
		if width > 0 {
			p.Areas = append(p.Areas, rows)
		}
	}
	return p
}
func load(ctx context.Context, source, cinema, show string) (plan, error) {
	if source == "goldenscene" || source == "lumen" {
		return movie6(ctx, source, cinema, show)
	}
	if cfg, ok := icirena.Channels[source]; ok {
		groups, err := icirena.New(cfg, icirena.Options{}).SeatMap(ctx, cinema, show)
		return sections(groups), err
	}
	origin, ok := origins[source]
	target := origin + show
	if source == "sunbeam" {
		target = sunbeamURL(show)
	} else if !ok {
		return plan{}, missing
	}
	req, err := http.NewRequestWithContext(ctx, "GET", target, nil)
	if err != nil {
		return plan{}, err
	}
	if source == "sunbeam" {
		req.Header.Set("x-tsr-serverFn", "true")
	}
	resp, err := client.Do(req)
	if err != nil {
		return plan{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return plan{}, missing
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 5<<20))
	if err != nil {
		return plan{}, err
	}
	if source == "sunbeam" {
		return parseSunbeam(b, show), nil
	}
	return parseShow(string(b)), nil
}

type entry struct {
	expires time.Time
	data    []byte
}

var mu sync.Mutex
var sessions map[string]time.Time
var houses map[string]string
var refresh time.Time
var cache = map[string]entry{}
var slots = make(chan struct{}, 6)

func lookup(path string) ([]byte, bool) {
	mu.Lock()
	defer mu.Unlock()
	now := time.Now()
	if now.After(refresh) {
		refresh = now.Add(30 * time.Second)
		var shows []struct {
			ID, CinemaID, Source, HouseName string
			StartAt                         time.Time
		}
		if raw, err := os.ReadFile("data/shows.json"); err == nil && json.Unmarshal(raw, &shows) == nil {
			sessions = map[string]time.Time{}
			houses = map[string]string{}
			for _, s := range shows {
				if s.Source == "lumen" {
					houses[s.ID] = s.HouseName
				}
				sessions["/seat-plan/"+s.Source+"/"+strings.TrimPrefix(s.CinemaID, s.Source+"-")+"/"+strings.TrimPrefix(s.ID, s.Source+"-")] = s.StartAt
			}
		}
		for k, v := range cache {
			if !now.Before(v.expires) {
				delete(cache, k)
			}
		}
	}
	if !sessions[path].After(now) {
		return nil, false
	}
	if v := cache[path]; now.Before(v.expires) {
		return v.data, true
	}
	return nil, true
}
func serve(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	data, ok := lookup(path)
	if !ok {
		http.NotFound(w, r)
		return
	}
	if data == nil {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			http.Error(w, "busy", 503)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		p, err := load(ctx, r.PathValue("source"), r.PathValue("cinema"), r.PathValue("show"))
		if err != nil || len(p.Areas) == 0 {
			http.Error(w, "unavailable", 502)
			return
		}
		data, _ = json.Marshal(p)
		mu.Lock()
		cache[path] = entry{time.Now().Add(45 * time.Second), data}
		mu.Unlock()
	}
	w.Header().Set("Cache-Control", "public, max-age=15")
	w.Header().Set("Content-Type", "application/json")
	w.Write(data)
}
func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /seat-plan/{source}/{cinema}/{show}", serve)
	server := http.Server{Addr: "127.0.0.1:18461", Handler: mux, ReadHeaderTimeout: 3 * time.Second, WriteTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}
