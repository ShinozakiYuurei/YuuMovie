package enrich

import (
	"testing"
	"time"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/douban"
)

func TestSelectDoubanCatchup(t *testing.T) {
	now := time.Now()
	cutoff := now.Add(-time.Hour)
	cache := &Cache{Entries: map[string]*Entry{
		"recent": {Douban: &Douban{ID: "1", At: now}},
		"stale":  {Douban: &Douban{ID: "2", At: cutoff.Add(-time.Hour)}},
		"older":  {Douban: &Douban{ID: "3"}},
		"miss":   {Douban: &Douban{NotFound: true}},
	}}
	todo := []*planItem{{Key: "stale"}, {Key: "recent"}, {Key: "older"}, {Key: "miss"}, {Key: "unknown"}}
	r := &Runner{}
	got := r.selectWork(todo, cache, nil, now, Options{ForceRefresh: true, DoubanOnly: true, DoubanSince: cutoff})
	if len(got) != 2 || got[0].Key != "older" || got[1].Key != "stale" {
		t.Fatalf("selected %v, want older then stale", got)
	}
}

func TestSelectDoubanCatchupDeduplicatesIDs(t *testing.T) {
	cutoff := time.Now()
	cache := &Cache{Entries: map[string]*Entry{
		"base":  {Douban: &Douban{ID: "123", At: cutoff.Add(-time.Hour)}},
		"alias": {Douban: &Douban{ID: "123", At: cutoff.Add(-time.Hour)}},
		"other": {Douban: &Douban{ID: "124", At: cutoff.Add(-time.Hour)}},
	}}
	todo := []*planItem{{Key: "base"}, {Key: "alias"}, {Key: "other"}}
	selected := (&Runner{}).selectWork(todo, cache, nil, cutoff, Options{DoubanOnly: true, DoubanSince: cutoff})
	if len(selected) != 2 {
		t.Fatalf("selected %d alias rows, want two distinct IDs", len(selected))
	}
	got := includeDoubanAliases(selected[:1], todo, cache, cutoff)
	if len(got) != 2 || got[0].Key != "base" || got[1].Key != "alias" {
		t.Fatal("ID budget must include aliases but not another subject")
	}
}

func TestNothingMoreToSayRejectsTVSeries(t *testing.T) {
	if douban.ListingMatch("玲瓏", "Nothing More To Say", 2026, "荒神录之玲珑山", 2026, 0) {
		t.Fatal("partial title must not match even in the same year")
	}
	if douban.ListingMatch("玲瓏", "Nothing More To Say", 2026, "玲珑", 2021, 0) || !douban.ListingMatch("玲瓏", "Nothing More To Say", 2026, "玲珑", 2026, 0) {
		t.Fatal("same-name series must not supply the film rating")
	}
}

func TestDoubanByIDReusesVerifiedSubjectAndDefersBlockedRequest(t *testing.T) {
	r := &Runner{store: &store{}}
	result := &Result{}
	run := &doubanIDRun{blocked: true, subjects: map[string]*douban.Subject{"123": {Rating: floatPtr(7.2)}}}
	first := &Douban{ID: "123", Rating: floatPtr(7.3)}
	alias := &Douban{ID: "123"}
	blocked := &Douban{ID: "124", Rating: floatPtr(8.0)}
	for _, row := range []*Douban{first, alias, blocked} {
		r.refreshDoubanID(t.Context(), row, "movie", run, result)
	}
	if first.At.IsZero() || alias.At.IsZero() || *first.Rating != 7.2 || *alias.Rating != 7.2 || alias.RatingState != "rated" {
		t.Fatalf("verified aliases did not refresh: %+v %+v", first, alias)
	}
	if !blocked.At.IsZero() || *blocked.Rating != 8.0 || result.DoubanChecked != 2 || result.DoubanDeferred != 1 {
		t.Fatalf("blocked check changed cache: %+v %+v", blocked, result)
	}
}
