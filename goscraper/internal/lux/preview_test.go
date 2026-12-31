package lux

import (
	pb "github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/protobuf"
	"testing"
)

func TestMatchShow(t *testing.T) {
	var entries []byte
	for _, room := range []string{"House 3", "House 2"} {
		s := pb.AppendString(nil, 1, room)
		s = pb.AppendInt(s, 2, 1234)
		s = pb.AppendString(s, 5, "id-"+room)
		s = pb.AppendString(s, 10, "site-"+room)
		entries = pb.AppendString(entries, 3, string(s))
	}
	raw := pb.AppendString(nil, 1, string(entries))
	if matchShow(raw, lumenID, "", "VIP House 2", 1234) != "id-House 2" || matchShow(raw, lumenID, "", "", 1234) != "" {
		t.Fatal("Lumen requires the exact auditorium")
	}
	if matchShow(raw, goldenID, "site-House 3", "", 1234) != "id-House 3" || matchShow(raw, goldenID, "site-House 3", "", 1235) != "" {
		t.Fatal("mismatched session")
	}
}
func TestStaticSeatNeverImpliesAvailability(t *testing.T) {
	show := pb.AppendInt(nil, 2, 1234)
	show = pb.AppendString(show, 5, "session")
	show = pb.AppendString(show, 7, goldenID)
	show = pb.AppendString(show, 11, "room")
	seat := pb.AppendInt(pb.AppendString(nil, 5, "A1"), 7, 1)
	line := pb.AppendString(nil, 7, string(pb.AppendString(nil, 1, string(seat))))
	layout := pb.AppendString(nil, 2, goldenID)
	layout = pb.AppendString(layout, 3, "room")
	layout = pb.AppendInt(layout, 9, 1)
	layout = pb.AppendInt(layout, 13, 1)
	layout = pb.AppendString(layout, 14, string(line))
	detail := pb.AppendString(pb.AppendString(nil, 1, string(show)), 2, string(layout))
	for _, id := range []string{"other", "session", ""} {
		live := pb.AppendString(nil, 2, goldenID)
		live = pb.AppendString(live, 3, "room")
		live = pb.AppendString(live, 4, id)
		live = pb.AppendString(live, 12, string(pb.AppendInt(pb.AppendString(nil, 1, "A1"), 2, 4)))
		live = pb.AppendString(nil, 1, string(live))
		if id == "" {
			live = nil
		}
		p, err := decodePreview(detail, live, goldenID, "session", 1234)
		if err != nil {
			t.Fatal(err)
		}
		want := "unknown"
		if id == "session" {
			want = "sold"
		}
		if p.Seats[0].State != want {
			t.Fatalf("%s: %+v", id, p)
		}
	}
}
