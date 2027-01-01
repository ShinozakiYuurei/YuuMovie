package main

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type upstreamStatus int

func (s upstreamStatus) Error() string { return http.StatusText(int(s)) }

// The three thresholds cover fresh, background refresh and error-only use.
func windows(until time.Duration) (time.Duration, time.Duration, time.Duration) {
	if until < 30*time.Minute {
		return 15 * time.Second, 45 * time.Second, time.Minute
	}
	return 45 * time.Second, 3 * time.Minute, 5 * time.Minute
}

type interest struct {
	last time.Time
	hits int
}

var demand = map[string]interest{}
var backoff = map[string]time.Time{}
var gates = map[string]chan struct{}{"broadway": make(chan struct{}, 1), "cineart": make(chan struct{}, 2), "cgv": make(chan struct{}, 2)}
var nextBroadway time.Time // protected by the Broadway gate

func acquire(ctx context.Context, gate chan struct{}) bool {
	select {
	case gate <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}
func retrieve(source, cinema, show string) []byte {
	budget, attempt := 12*time.Second, 6*time.Second
	switch source {
	case "cineart", "cgv":
		budget, attempt = 26*time.Second, 17*time.Second
	case "broadway":
		budget, attempt = 18*time.Second, 9*time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	if gate := gates[source]; gate != nil {
		if !acquire(ctx, gate) {
			return nil
		}
		defer func() { <-gate }()
	}
	for i := 0; i < 2; i++ {
		if source == "broadway" {
			wait := time.Until(nextBroadway)
			if wait > 2*time.Second {
				return nil
			}
			select {
			case <-time.After(wait):
			case <-ctx.Done():
				return nil
			}
			nextBroadway = time.Now().Add(1500 * time.Millisecond)
		}
		if !acquire(ctx, slots) {
			return nil
		}
		sub, stop := context.WithTimeout(ctx, attempt)
		data, err := fetchPlan(sub, source, cinema, show)
		stop()
		<-slots
		if err == nil {
			return data
		}
		var status upstreamStatus
		if errors.As(err, &status) && status < 500 {
			if source == "broadway" && (status == 403 || status == 429) {
				nextBroadway = time.Now().Add(30 * time.Second)
			}
			return nil
		}
		if errors.Is(err, missing) || i == 1 {
			return nil
		}
		select {
		case <-time.After(350 * time.Millisecond):
		case <-ctx.Done():
			return nil
		}
	}
	return nil
}

// Called under mu. The request continues if one of its waiters leaves.
func begin(path string) *flight {
	if f := flights[path]; f != nil {
		return f
	}
	parts := strings.Split(strings.TrimPrefix(path, "/seat-plan/"), "/")
	if len(parts) != 3 || len(flights) >= 48 || time.Now().Before(backoff[path]) {
		return nil
	}
	start := sessions[path]
	f := &flight{done: make(chan struct{})}
	flights[path] = f
	go func() {
		data := retrieve(parts[0], parts[1], parts[2])
		mu.Lock()
		defer mu.Unlock()
		defer close(f.done)
		delete(flights, path)
		now := time.Now()
		if !start.After(now) || !start.Equal(sessions[path]) {
			return
		}
		if len(data) == 0 {
			backoff[path] = now.Add(5 * time.Second)
			return
		}
		delete(backoff, path)
		if _, ok := cache[path]; !ok && len(cache) >= 128 {
			var oldest string
			for k, v := range cache {
				if oldest == "" || v.at.Before(cache[oldest].at) {
					oldest = k
				}
			}
			delete(cache, oldest)
		}
		f.result = entry{at: now, start: start, data: data}
		cache[path] = f.result
	}()
	return f
}

// Only keep recently requested, repeatedly viewed shows hot. No synthetic hits.
func warmPopular() {
	for now := range time.Tick(4 * time.Second) {
		mu.Lock()
		scheduled("")
		best, score := "", 1
		for k, d := range demand {
			if now.Sub(d.last) > 90*time.Second || !sessions[k].After(now) {
				delete(demand, k)
				continue
			}
			v := cache[k]
			ttl, _, _ := windows(sessions[k].Sub(now))
			if d.hits > score && v.data != nil && flights[k] == nil && !now.Before(backoff[k]) && now.Sub(v.at) >= ttl-5*time.Second {
				best, score = k, d.hits
			}
		}
		if best != "" && len(flights) == 0 {
			begin(best)
		}
		mu.Unlock()
	}
}

func serve(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	mu.Lock()
	if !scheduled(path) {
		mu.Unlock()
		http.NotFound(w, r)
		return
	}
	now := time.Now()
	start := sessions[path]
	v := cache[path]
	d := demand[path]
	if now.Sub(d.last) > 90*time.Second {
		d.hits = 0
	}
	d.last = now
	d.hits++
	demand[path] = d
	ttl, swr, _ := windows(start.Sub(now))
	age := now.Sub(v.at)
	status := "HIT"
	if age < ttl {
		mu.Unlock()
	} else if age < swr {
		status = "STALE"
		if len(flights) < 4 {
			begin(path)
		}
		mu.Unlock()
	} else {
		status = "MISS"
		if flights[path] != nil {
			status = "JOIN"
		}
		f := begin(path)
		mu.Unlock()
		if f != nil {
			select {
			case <-r.Context().Done():
				return
			case <-f.done:
			}
		}
		if f != nil && f.result.data != nil {
			v = f.result
		} else {
			status = "STALE-IF-ERROR"
		}
	}
	now = time.Now()
	age = now.Sub(v.at)
	ttl, swr, hard := windows(start.Sub(now))
	hard = min(hard, start.Sub(now))
	if v.data == nil || !v.start.Equal(start) || age >= hard || (status == "STALE" && age >= swr) {
		http.Error(w, "unavailable", 502)
		return
	}
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("X-Seat-Cache", status)
	h.Set("X-Seat-Age", strconv.Itoa(int(age/time.Second)))
	h.Set("X-Seat-TTL", strconv.Itoa(int(ttl/time.Second)))
	h.Set("X-Seat-Max-Age", strconv.Itoa(int(hard/time.Second)))
	h.Set("Content-Type", "application/json")
	if r.PathValue("source") == "mcl" {
		h.Set("Content-Type", "text/plain; charset=utf-8")
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
	}
	w.Write(v.data)
}
