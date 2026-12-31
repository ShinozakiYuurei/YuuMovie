// Read-only seat previews. Only serve sessions in the site's current schedule.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/icirena"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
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
	at, expires time.Time
	hits        int
	data        []byte
}

var mu sync.Mutex
var sessions map[string]time.Time
var houses map[string]string
var refresh time.Time
var cache = map[string]entry{}
var slots = make(chan struct{}, 6)

func scheduled(path string) bool {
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
			if now.Sub(v.at) >= time.Minute || !sessions[k].After(now) {
				delete(cache, k)
			}
		}
	}
	return sessions[path].After(now)
}

type flight struct {
	done   chan struct{}
	result entry
}

var flights = map[string]*flight{}
var fetchPlan = func(ctx context.Context, source, cinema, show string) []byte {
	if source == "mcl" {
		req, err := http.NewRequestWithContext(ctx, "GET", "https://info.mclcinema.com/PreviewSeatPlan/SeatPlan?cinemaCode="+cinema+"&filmSessionId="+show+"&language=zh-TW", nil)
		if err != nil {
			return nil
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		if err != nil || resp.StatusCode != 200 || !bytes.Contains(body, []byte("seatplan")) || len(body) >= 2<<20 {
			return nil
		}
		return body
	}
	p, err := load(ctx, source, cinema, show)
	if err != nil || len(p.Areas) == 0 {
		return nil
	}
	b, _ := json.Marshal(p)
	return b
}

// Call with mu held. All waiters share one bounded upstream operation.
func begin(path, source, cinema, show string) *flight {
	if f := flights[path]; f != nil {
		return f
	}
	if len(flights) >= 48 {
		return nil
	}
	f := &flight{done: make(chan struct{})}
	flights[path] = f
	go func() {
		defer func() { mu.Lock(); delete(flights, path); close(f.done); mu.Unlock() }()
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		case <-ctx.Done():
			return
		}
		data := fetchPlan(ctx, source, cinema, show)
		if len(data) == 0 {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		now := time.Now()
		start := sessions[path]
		if !start.After(now) {
			return
		}
		ttl := 45 * time.Second
		if start.Sub(now) < 30*time.Minute {
			ttl = 15 * time.Second
		}
		if len(cache) >= 128 {
			var oldest string
			for k, v := range cache {
				if oldest == "" || v.at.Before(cache[oldest].at) {
					oldest = k
				}
			}
			delete(cache, oldest)
		}
		f.result = entry{at: now, expires: now.Add(ttl), data: data}
		cache[path] = f.result
	}()
	return f
}
func serve(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	source, cinema, show := r.PathValue("source"), r.PathValue("cinema"), r.PathValue("show")
	mu.Lock()
	if !scheduled(path) {
		mu.Unlock()
		http.NotFound(w, r)
		return
	}
	v := cache[path]
	now := time.Now()
	status := "HIT"
	if now.Before(v.expires) {
		v.hits++
		cache[path] = v
		if v.hits >= 2 && v.expires.Sub(now) < 6*time.Second && len(flights) < 3 {
			begin(path, source, cinema, show)
		}
		mu.Unlock()
	} else {
		status = "MISS"
		if flights[path] != nil {
			status = "JOIN"
		}
		f := begin(path, source, cinema, show)
		mu.Unlock()
		if f == nil {
			http.Error(w, "busy", 503)
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-f.done:
			v = f.result
		}
		if v.data == nil {
			http.Error(w, "unavailable", 502)
			return
		}
	}
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("X-Seat-Cache", status)
	h.Set("X-Seat-Age", strconv.Itoa(int(time.Since(v.at)/time.Second)))
	h.Set("X-Seat-TTL", strconv.Itoa(int(v.expires.Sub(v.at)/time.Second)))
	h.Set("Content-Type", "application/json")
	if source == "mcl" {
		h.Set("Content-Type", "text/plain; charset=utf-8")
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
	}
	w.Write(v.data)
}
func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /seat-plan/{source}/{cinema}/{show}", serve)
	server := http.Server{Addr: "127.0.0.1:18461", Handler: mux, ReadHeaderTimeout: 3 * time.Second, WriteTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}
