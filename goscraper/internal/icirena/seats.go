package icirena

import (
	"context"
	"errors"
)

// The public booking page uses a different host from the film list.
const bookingAPI = "https://gopgrayesa-api.icirena.ai/sync"

type Place struct {
	Row, Column, Flag   int
	RowName, ColumnName string
	Status              *int
}
type Section struct{ Seats []Place }

func (s *Scraper) SeatMap(ctx context.Context, cinema, show string) ([]Section, error) {
	v, err := s.callAt(ctx, bookingAPI, "gop.alipic.icirena.own.schedule.getScheduleInfoV2", map[string]string{"scheduleId": show, "cinemaId": cinema})
	if err != nil {
		return nil, err
	}
	var d struct{ ScheduleKey, HallID, CinemaLinkID string }
	if s.biz(v, &d) != nil || d.ScheduleKey == "" || d.HallID == "" || d.CinemaLinkID != cinema {
		return nil, errors.New("missing schedule")
	}
	v, err = s.callAt(ctx, bookingAPI, "gop.alipic.icirena.own.seat.getSeatMap", map[string]string{"scheduleId": show, "scheduleKey": d.ScheduleKey, "cinemaLinkId": cinema, "hallId": d.HallID})
	if err != nil {
		return nil, err
	}
	var out struct{ Sections []Section }
	err = s.biz(v, &out)
	return out.Sections, err
}
