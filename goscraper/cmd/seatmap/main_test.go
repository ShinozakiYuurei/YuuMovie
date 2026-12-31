package main

import (
	"encoding/json"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/icirena"
	"testing"
)

func TestGrab(t *testing.T) {
	b, _ := json.Marshal(`{"blocks":[{"colDir":"u","seats":{"A1":{"type":"wh"}}}],"seatStatus":{"seats":{"A1":"A","A3":"U","A4":"H","A5":"L"}}}`)
	p := parseShow("self.__next_f.push([1," + string(b) + "])")
	s := p.Areas[0][0].Seats
	if len(s) != 5 || s[0].State != "blocked" || s[1].State != "blocked" || s[2].State != "sold" || s[3] != nil || s[4].State != "wheelchair" {
		t.Fatal(s)
	}
	if len(parseShow("no plan").Areas) > 0 {
		t.Fatal("invented plan")
	}
}
func TestPositions(t *testing.T) {
	sold, free, closed := 0, 1, -2
	p := sections([]icirena.Section{{Seats: []icirena.Place{{Row: 1, Column: 1, Status: &sold}, {Row: 1, Column: 3, Status: &free}, {Row: 2, Column: 2, Status: &closed}}}})
	r := p.Areas[0]
	if r[0].Seats[0].State != "sold" || r[0].Seats[1] != nil || r[0].Seats[2].State != "free" || r[1].Seats[1].State != "blocked" {
		t.Fatal(r)
	}
}
