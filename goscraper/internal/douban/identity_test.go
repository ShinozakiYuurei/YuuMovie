package douban

import "testing"

func TestListingMatchCrossVersion(t *testing.T) {
	tests := []struct {
		name             string
		zh               string
		en               string
		year             int
		candidateTitle   string
		candidateYear    int
		imdbOriginalYear int
		want             bool
	}{
		{
			name:           "A Taxi Driver must not use the Advocate score",
			zh:             "逆權司機 (bcSunday)",
			en:             "A Taxi Driver (bcSunday)",
			year:           2026,
			candidateTitle: "辩护人",
			candidateYear:  2013,
			imdbOriginalYear: 2017,
			want:           false,
		},
		{
			name:             "verified classic reissue keeps its original score",
			zh:               "月黑高飛",
			en:               "The Shawshank Redemption",
			year:             2026,
			candidateTitle:   "肖申克的救赎",
			candidateYear:    1994,
			imdbOriginalYear: 1994,
			want:             true,
		},
		{
			name:           "Royal Ballet recording rejects older unrelated Swan Lake",
			zh:             "天鵝湖 (The Royal Ballet 2026 – 2027)",
			en:             "SWAN LAKE (The Royal Ballet 2026 – 2027)",
			year:           2027,
			candidateTitle: "天鹅湖",
			candidateYear:  1998,
			want:           false,
		},
		{
			name:           "Royal Ballet recording rejects a different Ballet company",
			zh:             "天鵝湖 (The Royal Ballet 2026 – 2027)",
			en:             "SWAN LAKE (The Royal Ballet 2026 – 2027)",
			year:           2027,
			candidateTitle: "Paris Opera Ballet: Swan Lake",
			candidateYear:  2026,
			want:           false,
		},
		{
			name:           "current Royal Ballet recording is accepted",
			zh:             "天鵝湖 (The Royal Ballet 2026 – 2027)",
			en:             "SWAN LAKE (The Royal Ballet 2026 – 2027)",
			year:           2027,
			candidateTitle: "Royal Ballet: Swan Lake",
			candidateYear:  2026,
			want:           true,
		},
		{
			name:             "recording with no company marker needs a matching IMDb year",
			zh:               "天鵝湖 (The Royal Ballet 2026 – 2027)",
			en:               "SWAN LAKE (The Royal Ballet 2026 – 2027)",
			year:             2027,
			candidateTitle:   "Swan Lake",
			candidateYear:    2026,
			imdbOriginalYear: 2026,
			want:             true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := ListingMatch(test.zh, test.en, test.year, test.candidateTitle, test.candidateYear, test.imdbOriginalYear); got != test.want {
				t.Fatalf("ListingMatch() = %v, want %v", got, test.want)
			}
		})
	}
}

func TestPickListingCardSkipsUnmatchedFirstSuggestion(t *testing.T) {
	cards := []Card{
		{ID: "wrong", Title: "辩护人", Year: "2013"},
		{ID: "right", Title: "A Taxi Driver", Year: "2017"},
	}
	got := pickListingCard(cards, "逆權司機 (bcSunday)", "A Taxi Driver (bcSunday)", 2026, 2017)
	if got == nil || got.ID != "right" {
		t.Fatalf("selected card = %+v, want the verified 2017 card", got)
	}
}
