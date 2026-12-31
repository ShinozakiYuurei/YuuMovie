package main

import (
	"encoding/json"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var placeName = regexp.MustCompile("^([A-Za-z]{1,3})([0-9]{1,3})$")

// GrabTicks embeds data in Next's streamed JSON. Never execute scripts or
// return the original booking page, which also contains unrelated app data.
func parseShow(html string) plan {
	var text strings.Builder
	for _, part := range strings.Split(html, "self.__next_f.push([1,")[1:] {
		var chunk string
		if json.NewDecoder(strings.NewReader(part)).Decode(&chunk) == nil {
			text.WriteString(chunk)
		}
	}
	data := text.String()
	prefix, rest, ok := strings.Cut(data, `"seatStatus":`)
	if !ok {
		return plan{}
	}
	var info struct{ Seats map[string]string }
	if json.NewDecoder(strings.NewReader(rest)).Decode(&info) != nil || len(info.Seats) == 0 {
		return plan{}
	}
	// Small layouts are inline JSON strings. Large ones are separate text chunks.
	if _, cfg, found := strings.Cut(prefix, `"plan":{`); found {
		if _, raw, found := strings.Cut(cfg, `"config":`); found {
			var nested string
			if json.NewDecoder(strings.NewReader(raw)).Decode(&nested) == nil && strings.HasPrefix(nested, "{") {
				prefix = nested
			}
		}
	}
	var blocks []struct {
		ColDir string
		CCol   int
		Seats  map[string]struct{ Type string }
	}
	if _, raw, found := strings.Cut(prefix, `"blocks":`); found {
		json.NewDecoder(strings.NewReader(raw)).Decode(&blocks)
	}
	reverse := len(blocks) > 0 && blocks[0].ColDir == "u"
	wheel := map[string]bool{}
	for _, b := range blocks {
		for id, v := range b.Seats {
			if v.Type == "wh" {
				wheel[id] = true
			}
		}
	}
	byName := map[string]map[int]*seat{}
	var names []string
	width := 0
	for id, code := range info.Seats {
		pair := placeName.FindStringSubmatch(id)
		if pair == nil {
			return plan{}
		}
		name := pair[1]
		n, _ := strconv.Atoi(pair[2])
		if n < 1 || n > 150 {
			return plan{}
		}
		width = max(width, n)
		if byName[name] == nil {
			byName[name] = map[int]*seat{}
			names = append(names, name)
		}
		// U matches the published sold count. H (held) and L (locked) are unavailable.
		state := "blocked"
		switch code {
		case "A":
			state = "free"
			if wheel[id] {
				state = "wheelchair"
			}
		case "U":
			state = "sold"
		}
		byName[name][n] = &seat{pair[2], state}
	}
	sort.Strings(names)
	var rows []row
	for _, name := range names {
		r := row{Name: name, Seats: make([]*seat, width)}
		for n, v := range byName[name] {
			col := n - 1
			if reverse {
				col = width - n
			}
			r.Seats[col] = v
		}
		rows = append(rows, r)
	}
	return plan{Areas: [][]row{rows}, Simplified: true}
}
