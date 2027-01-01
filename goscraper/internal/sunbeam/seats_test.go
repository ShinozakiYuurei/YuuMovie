package sunbeam

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/fetch"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/model"
)

func sampleSeatPayload(showID string, statusA1, statusA2 string) string {
	seat1 := `{"t":10,"p":{"k":["seat","prices","disabled"],"v":[{"t":1,"s":"1"},{"a":[{"t":0,"s":1}]},{"t":0,"s":0}]}}`
	seat2 := `{"t":10,"p":{"k":["seat","prices","disabled"],"v":[{"t":1,"s":"2"},{"a":[{"t":0,"s":1}]},{"t":0,"s":0}]}}`
	seatW := `{"t":10,"p":{"k":["seat","prices","disabled"],"v":[{"t":1,"s":"W1"},{"a":[{"t":0,"s":1}]},{"t":0,"s":0}]}}`
	seat3 := `{"t":10,"p":{"k":["seat","prices","disabled"],"v":[{"t":1,"s":"3"},{"a":[]},{"t":0,"s":2}]}}`
	rowA := `{"t":10,"p":{"k":["rowLabel","seats"],"v":[{"t":1,"s":"A"},{"a":[` + seat1 + `,` + seat2 + `,` + seatW + `,` + seat3 + `]}]}}`
	pricingData := `{"t":10,"p":{"k":["pricingLayout"],"v":[{"a":[` + rowA + `]}]}}`
	statusMap := `{"t":10,"p":{"k":["A1","A2"],"v":[{"t":1,"s":"` + statusA1 + `"},{"t":1,"s":"` + statusA2 + `"}]}}`
	showTime := `{"t":10,"p":{"k":["id"],"v":[{"t":0,"s":` + showID + `}]}}`
	data := `{"t":10,"p":{"k":["showTime","seatStatusMap","pricingData"],"v":[` + showTime + `,` + statusMap + `,` + pricingData + `]}}`
	result := `{"t":10,"p":{"k":["data"],"v":[` + data + `]}}`
	return `{"t":10,"p":{"k":["result"],"v":[` + result + `]}}`
}

func TestParseSeatCounts(t *testing.T) {
	free, sold, ok := parseSeatCounts([]byte(sampleSeatPayload("10588", "available", "sold")), "10588")
	if !ok || free != 1 || sold != 1 {
		t.Fatalf("got free=%d sold=%d ok=%v, want 1/1/true", free, sold, ok)
	}
	if _, _, ok := parseSeatCounts([]byte(sampleSeatPayload("99999", "available", "sold")), "10588"); ok {
		t.Fatal("expected ok=false on mismatched showID")
	}
}

func TestFillSeatAvailability(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-tsr-serverFn") != "true" {
			http.Error(w, "missing header", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(sampleSeatPayload("10588", "available", "sold")))
	}))
	defer srv.Close()
	future := time.Now().Add(24 * time.Hour).Format(time.RFC3339)
	shows := []model.Show{{
		ID:      "sunbeam-10588",
		Date:    time.Now().Add(24 * time.Hour).Format("2006-01-02"),
		StartAt: future,
		SoldOut: model.BoolPtr(false),
	}}
	s := &Scraper{Client: fetch.New(), SeatEndpoint: srv.URL}
	s.fillSeatAvailability(context.Background(), shows)
	if shows[0].Seats == nil || *shows[0].Seats != 2 {
		t.Fatalf("Seats = %v, want 2", shows[0].Seats)
	}
	if !shows[0].RemainRate.Set || shows[0].RemainRate.Value != 0.5 {
		t.Fatalf("RemainRate = %+v, want 0.5", shows[0].RemainRate)
	}
	if shows[0].SoldOut == nil || *shows[0].SoldOut {
		t.Fatalf("SoldOut = %v, want false", shows[0].SoldOut)
	}
}

