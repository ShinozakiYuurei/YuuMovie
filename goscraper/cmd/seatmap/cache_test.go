package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestSharedPreview(t *testing.T) {
	old := fetchPlan
	defer func() { fetchPlan = old; refresh = time.Time{}; cache = map[string]entry{}; sessions = nil }()
	path := "/seat-plan/mcl/018/123"
	refresh = time.Now().Add(time.Hour)
	sessions = map[string]time.Time{path: time.Now().Add(10 * time.Minute)}
	var calls atomic.Int32
	fetchPlan = func(context.Context, string, string, string) []byte {
		calls.Add(1)
		time.Sleep(30 * time.Millisecond)
		return []byte("test")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /seat-plan/{source}/{cinema}/{show}", serve)
	run := func(p string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", p, nil))
		return w
	}
	c := make(chan *httptest.ResponseRecorder, 12)
	for range 12 {
		go func() { c <- run(path) }()
	}
	for range 12 {
		w := <-c
		if w.Code != 200 || w.Body.String() != "test" || w.Header().Get("X-Seat-TTL") != "15" {
			t.Fatal(w)
		}
	}
	if run(path).Header().Get("X-Seat-Cache") != "HIT" || calls.Load() != 1 {
		t.Fatal("duplicate upstream request")
	}
	if run(path+"4").Code != 404 {
		t.Fatal("unknown show served")
	}
	sessions[path] = time.Now().Add(-time.Second)
	if run(path).Code != 404 {
		t.Fatal("expired show served")
	}
}
