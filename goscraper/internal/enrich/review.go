package enrich

// Empty IDs mean search only because suggestions belong to other productions.
type review struct {
	id, title string
	year      int
}

var reviewedListings = func() map[string]review {
	m := map[string]review{}
	add := func(r review, ids ...string) {
		for _, id := range ids {
			m[id] = r
		}
	}
	add(review{"36809919", "无名火之歃血同盟", 2026}, "mcl-15146", "broadway-1738", "bestar-b1f539932231", "cineart-1239", "cinemacity-b2c71cca1265", "emperor-2fbaba2cb40e", "sunbeam-306")
	add(review{"37231958", "残留", 2026}, "broadway-1699")
	add(review{"38500736", "绿茵追梦者", 2027}, "broadway-1763")
	add(review{"38509180", "恨世者", 2026}, "broadway-1206")
	add(review{"37861906", "烽火新闻线", 2025}, "broadway-1557")
	add(review{"38480508", "羽佳", 2026}, "mcl-15136")
	// MET Macbeth, Così fan tutte, La traviata, Pink Flamingos and Touken Ranbu live.
	add(review{}, "broadway-1562", "emperor-ffca5debe322", "mcl-15047", "broadway-1561", "emperor-a8b77a106966", "mcl-15046", "mcl-15048", "cineart-1181", "mcl-15113")
	return m
}()

func reviewed(item *planItem) (review, bool) {
	for _, id := range item.MovieIDs {
		if v, ok := reviewedListings[id]; ok {
			return v, true
		}
	}
	return review{}, false
}
func (v review) apply(row *Entry) {
	if v.id == "" {
		row.Douban = &Douban{NotFound: true, QueriedWith: "verified"}
		return
	}
	d := row.Douban
	if d == nil || d.ID != v.id || d.NotFound {
		d = &Douban{ID: v.id, RatingState: "pending"}
		row.Douban = d
	}
	d.Title = stringPtr(v.title)
	d.Year = v.year
	d.URL = "https://movie.douban.com/subject/" + v.id + "/"
	d.QueriedWith = "verified"
}
