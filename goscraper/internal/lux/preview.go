package lux

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/protobuf"
)

const goldenID = "31f5dd29-078a-4d7b-9adc-3d9310747c0d"
const lumenID = "4dce8cee-2d1a-420b-9b18-6fb5271204d5"

var errPreview = errors.New("no matching seat preview")

type Position struct {
	X, Y               int
	Row, Number, State string
}
type Preview struct {
	Seats []Position
	House string
}

// Reuse the read-only client and each day's session IDs when switching shows.
var previewClient = newGRPCClient()
var scheduleMu sync.Mutex
var days = make(map[string]struct {
	raw     []byte
	expires time.Time
})

func previewDay(ctx context.Context, g *grpcClient, token, venue string, day time.Time) ([]byte, error) {
	key := venue + day.Format("20060102")
	scheduleMu.Lock()
	hit := days[key]
	scheduleMu.Unlock()
	if time.Now().Before(hit.expires) {
		return hit.raw, nil
	}
	raw, err := g.call(ctx, schedulePath, schedulePayload(venue, day.Unix()), token)
	if err == nil && len(raw) > 0 {
		scheduleMu.Lock()
		for k, v := range days {
			if time.Now().After(v.expires) {
				delete(days, k)
			}
		}
		hit.raw = raw
		hit.expires = time.Now().Add(5 * time.Minute)
		days[key] = hit
		scheduleMu.Unlock()
	}
	return raw, err
}

// Both HK Movie 6 feeds use the same show UUID. Golden Scene also provides
// its own session UUID in field 10. Lumen must match the advertised room and time.
func PreviewFor(ctx context.Context, source, session, house string, start time.Time) (Preview, error) {
	venue := goldenID
	if source == "lumen" {
		venue = lumenID
		if house == "" {
			return Preview{}, errPreview
		}
	} else if source != "goldenscene" {
		return Preview{}, errPreview
	}
	g := previewClient
	token, err := g.token(ctx)
	if err != nil {
		return Preview{}, err
	}
	hk := time.FixedZone("HKT", 28800)
	y, m, d := start.In(hk).Date()
	midnight := time.Date(y, m, d, 0, 0, 0, 0, hk)
	raw, err := previewDay(ctx, g, token, venue, midnight)
	if err != nil {
		return Preview{}, err
	}
	id := matchShow(raw, venue, session, house, start.Unix())
	if id == "" {
		return Preview{}, errPreview
	}
	req := protobuf.AppendString(nil, 1, id)
	detail, err := g.call(ctx, "/showpb.ShowAPI/Detail", req, token)
	if err != nil {
		return Preview{}, err
	}
	// A static diagram is useful even when the availability feed has no entries.
	live, _ := g.call(ctx, "/seatplanpb.SeatplanX/GetRealtimeSeatplanByShow", req, token)
	return decodePreview(detail, live, venue, id, start.Unix())
}

func nested(fields []protobuf.Field, n int) []protobuf.Field {
	f := protobuf.Find(fields, n)
	if f == nil {
		return nil
	}
	out, _ := protobuf.Decode(f.Bytes)
	return out
}
func matchShow(raw []byte, venue, session, house string, start int64) string {
	// Vista labels its 27-seat auditorium VIP House 2, Movie6 uses House 2.
	if venue == lumenID {
		house = strings.TrimPrefix(house, "VIP ")
	}
	fs, _ := protobuf.Decode(raw)
	id := ""
	for _, day := range fs {
		if day.Number != fieldDay {
			continue
		}
		items, _ := protobuf.Decode(day.Bytes)
		for _, item := range items {
			if item.Number != fieldShowBlock {
				continue
			}
			s, _ := protobuf.Decode(item.Bytes)
			if findVarint(s, showStart) != start {
				continue
			}
			if venue == goldenID {
				if session == "" || protobuf.FindText(s, 10) != session {
					continue
				}
			} else if house == "" || protobuf.FindText(s, showHouse) != house {
				continue
			}
			candidate := protobuf.FindText(s, showID)
			if id != "" && id != candidate {
				return ""
			}
			id = candidate
		}
	}
	return id
}
func axis(s []protobuf.Field, n int) int {
	f := protobuf.Find(s, n)
	if f == nil {
		return 0
	}
	v := f.Float64()
	if f.Wire != protobuf.WireFixed64 || math.IsNaN(v) || v < 0 || v > 200 {
		return -1
	}
	return int(math.Round(v))
}
func decodePreview(detail, live []byte, venue, id string, start int64) (Preview, error) {
	fs, err := protobuf.Decode(detail)
	if err != nil {
		return Preview{}, err
	}
	show, layout := nested(fs, 1), nested(fs, 2)
	if protobuf.FindText(show, 5) != id || protobuf.FindText(show, 7) != venue || findVarint(show, 2) != start || protobuf.FindText(layout, 2) != venue || protobuf.FindText(layout, 3) != protobuf.FindText(show, 11) || findVarint(layout, 13) != 1 {
		return Preview{}, errPreview
	}
	status := map[string]int64{}
	ls, _ := protobuf.Decode(live)
	snapshot := nested(ls, 1)
	if protobuf.FindText(snapshot, 4) == id && protobuf.FindText(snapshot, 2) == venue && protobuf.FindText(snapshot, 3) == protobuf.FindText(layout, 3) && findVarint(snapshot, 11) == 0 {
		for _, f := range snapshot {
			if f.Number == 12 {
				pair, _ := protobuf.Decode(f.Bytes)
				status[protobuf.FindText(pair, 1)] = findVarint(pair, 2)
			}
		}
	}
	p := Preview{House: protobuf.FindText(show, 1)}
	for _, r := range layout {
		if r.Number != 14 {
			continue
		}
		line, _ := protobuf.Decode(r.Bytes)
		for _, group := range line {
			if group.Number != 7 {
				continue
			}
			members, _ := protobuf.Decode(group.Bytes)
			for _, member := range members {
				if member.Number != 1 {
					continue
				}
				s, _ := protobuf.Decode(member.Bytes)
				x, y := axis(s, 2), axis(s, 1)
				if x < 0 || y < 0 {
					return Preview{}, errPreview
				}
				key := protobuf.FindText(s, 5)
				state := "unknown"
				// Static status 1 means an ordinary seat, never evidence that it is free.
				if findVarint(s, 7) == 5 {
					state = "wheelchair"
				}
				if code, ok := status[key]; ok {
					switch code {
					case 1:
						state = "free"
					case 4:
						state = "sold"
					case 5:
						state = "wheelchair"
					case 0:
						state = "blocked"
					}
				}
				p.Seats = append(p.Seats, Position{X: x, Y: y, Row: protobuf.FindText(line, 6), Number: protobuf.FindText(s, 6), State: state})
			}
		}
	}
	if len(p.Seats) == 0 || int64(len(p.Seats)) != findVarint(layout, 9) {
		return Preview{}, errPreview
	}
	return p, nil
}
