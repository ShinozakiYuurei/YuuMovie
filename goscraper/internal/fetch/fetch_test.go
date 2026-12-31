package fetch

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTPErrorPreservesBoundedBodyAndRetryAfter(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "2")
		w.WriteHeader(http.StatusBadRequest)
		io.WriteString(w, `{"code":1309,"msg":"subject_ip_rate_limit"}`)
	}))
	defer server.Close()

	client := New(WithRetries(0))
	_, err := client.Get(context.Background(), server.URL)
	var status *ErrStatus
	if !errors.As(err, &status) {
		t.Fatalf("error = %v, want ErrStatus", err)
	}
	if status.Status != http.StatusBadRequest || !strings.Contains(string(status.Body), "1309") || status.RetryAfter != 2*time.Second {
		t.Fatalf("status = %+v", status)
	}
}

func TestHTTP429HonorsRetryAfter(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		io.WriteString(w, "ok")
	}))
	defer server.Close()

	client := New(WithRetries(1))
	client.jitter = func() time.Duration { return time.Millisecond }
	start := time.Now()
	body, err := client.Get(context.Background(), server.URL)
	if err != nil || string(body) != "ok" {
		t.Fatalf("response = %q, error = %v", body, err)
	}
	if got := requests.Load(); got != 2 {
		t.Fatalf("request count = %d, want 2", got)
	}
	if elapsed := time.Since(start); elapsed < time.Second {
		t.Fatalf("retried before Retry-After: %v", elapsed)
	}
}
