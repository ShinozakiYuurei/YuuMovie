package douban

import (
	"errors"
	"testing"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/fetch"
)

func TestDecodeSubject(t *testing.T) {
	t.Run("HTTP 400 with code 1309 is a source limit", func(t *testing.T) {
		status := &fetch.ErrStatus{Status: 400, Body: []byte(`{"code":1309,"msg":"subject_ip_rate_limit"}`)}
		got, err := decodeSubject("1292052", nil, status)
		if got != nil || !errors.Is(err, ErrSubjectBlocked) {
			t.Fatalf("subject = %+v, error = %v", got, err)
		}
	})
	t.Run("HTTP 429 is a source limit", func(t *testing.T) {
		if _, err := decodeSubject("1292052", nil, &fetch.ErrStatus{Status: 429}); !errors.Is(err, ErrSubjectBlocked) {
			t.Fatalf("error = %v", err)
		}
	})
	t.Run("unrated valid subject counts as checked", func(t *testing.T) {
		subject, err := decodeSubject("123", []byte(`{"id":"123","title":"Movie","rating":{"value":0,"count":0}}`), nil)
		if err != nil || subject == nil || subject.Rating != nil {
			t.Fatalf("subject = %+v, error = %v", subject, err)
		}
	})
	t.Run("rating must belong to the requested ID", func(t *testing.T) {
		body := []byte(`{"id":"123","title":"Movie","rating":{"value":7.2,"count":20}}`)
		if subject, err := decodeSubject("124", body, nil); subject != nil || err == nil {
			t.Fatalf("subject = %+v, error = %v", subject, err)
		}
		subject, err := decodeSubject("123", body, nil)
		if err != nil || subject == nil || subject.Rating == nil || *subject.Rating != 7.2 {
			t.Fatalf("subject = %+v, error = %v", subject, err)
		}
	})
}
