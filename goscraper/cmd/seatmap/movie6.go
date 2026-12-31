package main

import (
	"context"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/lumen"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/lux"
)

func movie6(ctx context.Context, source, cinema, session string) (plan, error) {
	mu.Lock()
	start := sessions["/seat-plan/"+source+"/"+cinema+"/"+session]
	house := houses[source+"-"+session]
	mu.Unlock()
	if source == "lumen" && house == "" {
		house = lumen.SessionHouse(ctx, session)
	}
	preview, err := lux.PreviewFor(ctx, source, session, house, start)
	if err != nil {
		return plan{}, err
	}
	if house != "" {
		preview.House = house
	}
	return positionRows(preview)
}

// Multiple segments (including wheelchair bays) can share one physical row.
func positionRows(p lux.Preview) (plan, error) {
	width, height := 0, 0
	for _, s := range p.Seats {
		width = max(width, s.X+1)
		height = max(height, s.Y+1)
	}
	rows := make([]row, height)
	for i := range rows {
		rows[i].Seats = make([]*seat, width)
	}
	for _, s := range p.Seats {
		r := &rows[s.Y]
		if r.Seats[s.X] != nil {
			return plan{}, missing
		}
		r.Name = s.Row
		r.Seats[s.X] = &seat{s.Number, s.State}
	}
	return plan{Areas: [][]row{rows}, House: p.House}, nil
}
