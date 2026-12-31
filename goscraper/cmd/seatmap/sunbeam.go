package main

import (
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Public read-only preview from the showtime page. The function id can change on a site rebuild.
const sunbeamPreview = "https://www.sunbeamwhampoa.com/_serverFn/be6f00aeb6f148ab2bc5947506d70239ba6b03055a07dd82bc2e09cfc579c004"

func sunbeamURL(show string) string {
	mu.Lock()
	start := sessions["/seat-plan/sunbeam/1/"+show]
	mu.Unlock()
	date := start.In(time.FixedZone("HKT", 8*3600)).Format("2006-01-02")
	payload := `{"t":{"t":10,"i":0,"p":{"k":["data"],"v":[{"t":10,"i":1,"p":{"k":["showTimeId","date"],"v":[{"t":0,"s":` + show + `},{"t":1,"s":"` + date + `"}]},"o":0}]},"o":0},"f":127,"m":[]}`
	return sunbeamPreview + "?payload=" + url.QueryEscape(payload) + "&createServerFn"
}

// The page serializes object properties as parallel key and value lists.
type node struct {
	T int
	S any
	A []node
	P struct {
		K []string
		V []node
	}
}

func (n node) field(k string) node {
	for i, key := range n.P.K {
		if key == k && i < len(n.P.V) {
			return n.P.V[i]
		}
	}
	return node{}
}
func (n node) label() string {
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
func parseSunbeam(raw []byte, show string) plan {
	var root node
	if json.Unmarshal(raw, &root) != nil {
		return plan{}
	}
	d := root.field("result").field("data")
	states := d.field("seatStatusMap")
	if states.T != 10 || d.field("showTime").field("id").label() != show {
		return plan{}
	}
	var rows []row
	for _, line := range d.field("pricingData").field("pricingLayout").A {
		r := row{Name: line.field("rowLabel").label()}
		for _, cell := range line.field("seats").A {
			num := cell.field("seat").label()
			if num == "" {
				r.Seats = append(r.Seats, nil)
				continue
			}
			state := "blocked"
			switch states.field(r.Name + num).label() {
			case "sold":
				state = "sold"
			case "", "available":
				if len(cell.field("prices").A) > 0 && cell.field("disabled").S != float64(2) {
					state = "free"
					if strings.HasPrefix(num, "W") {
						state = "wheelchair"
					}
				}
			}
			r.Seats = append(r.Seats, &seat{num, state})
		}
		if len(r.Seats) > 0 {
			rows = append(rows, r)
		}
	}
	if len(rows) == 0 {
		return plan{}
	}
	return plan{Areas: [][]row{rows}}
}
