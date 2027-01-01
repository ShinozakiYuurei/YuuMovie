package sunbeam

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/model"
)

// seatPreviewURL points to the public read-only seat preview server function
// used by goscraper/cmd/seatmap/sunbeam.go. The function id can change on a
// site rebuild, so callers degrade gracefully on non-200 or mismatched payloads.
const seatPreviewEndpoint = "https://www.sunbeamwhampoa.com/_serverFn/be6f00aeb6f148ab2bc5947506d70239ba6b03055a07dd82bc2e09cfc579c004"

type rscNode struct {
	T int
	S any
	A []rscNode
	P struct {
		K []string
		V []rscNode
	}
}

func (n rscNode) field(k string) rscNode {
	for i, key := range n.P.K {
		if key == k && i < len(n.P.V) {
			return n.P.V[i]
		}
	}
	return rscNode{}
}

func (n rscNode) label() string {
	switch x := n.S.(type) {
	case string:
		return x
	case float64:
		if n.T == 0 {
			return strconv.Itoa(int(x))
		}
	}
	return ""
}

func seatPreviewURL(base, showID, date string) string {
	payload := `{"t":{"t":10,"i":0,"p":{"k":["data"],"v":[{"t":10,"i":1,"p":{"k":["showTimeId","date"],"v":[{"t":0,"s":` + showID + `},{"t":1,"s":"` + date + `"}]},"o":0}]},"o":0},"f":127,"m":[]}`
	return base + "?payload=" + url.QueryEscape(payload) + "&createServerFn"
}

// parseSeatCounts counts regular sellable and sold seats in a Sunbeam preview
// response. Wheelchair spots (W prefix) and blocked/unpriced slots are excluded
// to stay consistent with cmd/seatmap/sunbeam.go and components/SeatPlan.tsx.
func parseSeatCounts(raw []byte, showID string) (free, sold int, ok bool) {
	var root rscNode
	if json.Unmarshal(raw, &root) != nil {
		return 0, 0, false
	}
	data := root.field("result").field("data")
	states := data.field("seatStatusMap")
	if states.T != 10 || data.field("showTime").field("id").label() != showID {
		return 0, 0, false
	}
	for _, line := range data.field("pricingData").field("pricingLayout").A {
		rowName := line.field("rowLabel").label()
		for _, cell := range line.field("seats").A {
			num := cell.field("seat").label()
			if num == "" {
				continue
			}
			switch states.field(rowName + num).label() {
			case "sold":
				sold++
			case "", "available":
				if len(cell.field("prices").A) > 0 && cell.field("disabled").S != float64(2) && !strings.HasPrefix(num, "W") {
					free++
				}
			}
		}
	}
	if free+sold <= 0 {
		return 0, 0, false
	}
	return free, sold, true
}

func (s *Scraper) fillSeatAvailability(ctx context.Context, shows []model.Show) {
	endpoint := s.SeatEndpoint
	if endpoint == "" {
		endpoint = seatPreviewEndpoint
	}
	now := time.Now()
	const concurrency = 4
	sem := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	headers := map[string]string{"x-tsr-serverFn": "true"}
	for i := range shows {
		start, err := time.Parse(time.RFC3339, shows[i].StartAt)
		if err == nil && start.Before(now) {
			continue
		}
		showID := strings.TrimPrefix(shows[i].ID, "sunbeam-")
		if showID == "" || shows[i].Date == "" {
			continue
		}
		if _, err := strconv.Atoi(showID); err != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int, sid, date string) {
			defer wg.Done()
			defer func() { <-sem }()
			body, err := s.Client.GetWithHeaders(ctx, seatPreviewURL(endpoint, sid, date), headers)
			if err != nil {
				return
			}
			free, sold, ok := parseSeatCounts(body, sid)
			if !ok {
				return
			}
			total := free + sold
			rate := float64(free) / float64(total)
			shows[idx].Seats = &total
			shows[idx].RemainRate = model.SomeNullable(rate)
			shows[idx].SoldOut = model.BoolPtr(free == 0)
		}(i, showID, shows[i].Date)
	}
	wg.Wait()
}

