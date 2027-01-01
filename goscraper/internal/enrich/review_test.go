package enrich

import (
	"encoding/json"
	"testing"
	"time"
)

func TestReviewReplacesStaleScores(t *testing.T) {
	for id, v := range reviewedListings {
		item := buildPlan([]Movie{{ID: id, NameZh: "Test"}})[0]
		row := &Entry{Douban: &Douban{ID: "999", Rating: floatPtr(8)}}
		run := &doubanIDRun{blocked: true}
		new(Runner).refreshDouban(t.Context(), row, item, "Test", time.Now(), Options{ForceRefresh: true}, run, &Result{})
		if d := row.Douban; d.ID != v.id || d.Rating != nil || d.NotFound != (v.id == "") || d.QueriedWith != "verified" {
			t.Fatalf("%s %+v", id, d)
		}
	}
}
func TestRollingSubjectBudget(t *testing.T) {
	now := time.Now().UTC()
	var c Cache
	for i := 0; i < 18; i++ {
		if !c.DoubanBudget.reserve(now) {
			t.Fatal(i)
		}
	}
	data, _ := json.Marshal(c)
	var next Cache
	if err := json.Unmarshal(data, &next); err != nil {
		t.Fatal(err)
	}
	b := &next.DoubanBudget
	if b.reserve(now.Add(59*time.Minute)) || !b.reserve(now.Add(time.Hour)) {
		t.Fatal("window")
	}
	b.RetryAfter = now.Add(3 * time.Hour)
	if b.reserve(now.Add(2*time.Hour)) || !b.reserve(b.RetryAfter) {
		t.Fatal("backoff")
	}
}
