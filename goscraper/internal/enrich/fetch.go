package enrich

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/douban"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/enrichkey"
	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/imdb"
)

// fetchIMDb resolves a film to an IMDb entry and reads its score.
//
// Three query forms are prepared per name. Brackets usually hold the venue's own
// notes ((GFF), (IMAX), (The Royal Ballet 2026-2027)) and IMDb cannot search them,
// so a bracket-free form is prepared as well. Broadway also writes 4DX, CGS and
// Infinity Vision straight into the title, so a brand-stripped form is prepared too;
// the 2026 reissue of 復仇者聯盟4 measured the case where the bare name was needed.
func (r *Runner) fetchIMDb(ctx context.Context, item *planItem, doubanYear int) (*IMDb, error) {
	if stageCompany(item) != "" {
		item.Year = stageYear(item, item.Year)
	}
	queries := expandQueries(item.Queries)
	candidates, err := r.imdb.Resolve(ctx, queries, item.Year, 0, item.Cast)
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	if stageCompany(item) != "" {
		eligible := candidates[:0]
		for _, candidate := range candidates {
			if resolvedFitsListing(item, candidate) {
				eligible = append(eligible, candidate)
			}
		}
		candidates = dedupeResolved(eligible)
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	// The preferred candidate is scored first, then put through the year gate.
	//
	// The gate ORDER is deliberate: the score has to be known BEFORE the entry can
	// be vetoed, because imdb.YearGateOk only bites on an entry that has a score.
	// An unrated entry is most likely one opened for this reissue, whose year
	// naturally sits far from Douban's, and vetoing it would also veto the only
	// correct entry (the fallback depends on it ranking first). Not fetching the
	// score up front makes the two cases indistinguishable, so the extra request is
	// the cost.
	//
	// Cost is bounded: once an entry is scored and passes, no later candidate is
	// read, or 212 films at up to 5 candidates each would hammer the ratings
	// endpoint.
	first := candidates[0]
	firstRating, err := r.imdb.Ratings(ctx, first.Candidate.ID)
	r.pause(ratingPauseMin, ratingPauseMax)
	if err != nil {
		return nil, err
	}
	firstHasRating := firstRating != nil && firstRating.Rating != 0
	firstVetoed := !titleFitsListing(item, first.Candidate.Title, first.Query) ||
		firstHasRating && !imdb.YearGateOk(first.Candidate.Year, doubanYear, true,
			first.Candidate.Title, imdb.YearGateOptions{VenueName: venueName(item), HKYear: item.Year})
	if firstHasRating && !firstVetoed {
		return shapeIMDb(first, firstRating, candidates, nil), nil
	}

	// The preferred entry has no score. Falling back to an older original needs
	// POSITIVE evidence that this is a reissue, or the page shows 暫無評分. No
	// evidence means the preferred entry is kept rather than risking another film's
	// score: seven of eleven real fallbacks were exactly that mistake. The evidence
	// is Douban's year, which is why the caller must run Douban first.
	//
	// When the preferred entry was VETOED, the search continues regardless of the
	// evidence: the veto says the top entry is the wrong film and the lack of
	// evidence only says it has no score. Both cases have to look further, or
	// vetoing the first entry would end the search and score the film as nothing.
	allow := firstVetoed || imdb.IsReissueEvidence(doubanYear, item.Year)
	for _, candidate := range candidates[1:] {
		// The second gate: this candidate's year has to agree with Douban's
		// original year, or it is just another old film of the same name
		// (measured on 恨世者 and 天鵝湖).
		if !imdbFallbackAllowed(candidate, item, doubanYear, allow) {
			continue
		}
		rating, err := r.imdb.Ratings(ctx, candidate.Candidate.ID)
		r.pause(ratingPauseMin, ratingPauseMax)
		if err != nil {
			return nil, err
		}
		if rating != nil && rating.Rating != 0 {
			return shapeIMDb(candidate, rating, candidates, nil), nil
		}
	}
	return shapeIMDb(first, nil, candidates, &allow), nil
}

// stageYear reads the production season before IMDb candidate years are ranked.
// It keeps the release year as the fallback for listings with no explicit season.
func stageYear(item *planItem, fallback int) int {
	for _, name := range append([]string{item.NameZh, item.NameEn}, item.Queries...) {
		if season := enrichkey.StageSeason(name); season != "" {
			parts := strings.SplitN(season, "-", 2)
			last := parts[len(parts)-1]
			var year int
			if _, err := fmt.Sscanf(last, "%d", &year); err == nil {
				return year
			}
		}
	}
	return fallback
}

func verifiedCastOverlap(a, b string) bool {
	left := actorNames(a)
	right := actorNames(b)
	matched := 0
	for _, actor := range left {
		if containsString(right, actor) {
			matched++
		}
	}
	return matched >= 2
}

func dedupeResolved(candidates []imdb.Resolved) []imdb.Resolved {
	seen := make(map[string]bool, len(candidates))
	out := candidates[:0]
	for _, candidate := range candidates {
		if seen[candidate.Candidate.ID] {
			continue
		}
		seen[candidate.Candidate.ID] = true
		out = append(out, candidate)
	}
	return out
}

// imdbFallbackAllowed permits a scored duplicate of the current release while
// keeping older namesakes behind the reissue and Douban-year gates. Stage and
// dance listings get an additional guard so a bare old Swan Lake or Romeo and
// Juliet entry cannot replace a current Royal Ballet recording.
func imdbFallbackAllowed(candidate imdb.Resolved, item *planItem, doubanYear int, reissueEvidence bool) bool {
	if !titleFitsListing(item, candidate.Candidate.Title, candidate.Query) {
		return false
	}
	if stageCompany(item) != "" && !resolvedFitsListing(item, candidate) {
		return false
	}
	if stageCompany(item) == "" && nearYear(candidate.Candidate.Year, item.Year) {
		return doubanYear == 0 || imdb.YearGateOk(candidate.Candidate.Year, doubanYear, true, candidate.Candidate.Title,
			imdb.YearGateOptions{VenueName: venueName(item), HKYear: item.Year})
	}
	if stageCompany(item) != "" && nearYear(candidate.Candidate.Year, item.Year) {
		return true
	}
	return reissueEvidence && imdb.MatchesDoubanYear(candidate.Candidate.Year, doubanYear)
}

func resolvedFitsListing(item *planItem, candidate imdb.Resolved) bool {
	return titleFitsListing(item, candidate.Candidate.Title, candidate.Query) &&
		candidateFitsListing(item, candidate.Candidate.Title, candidate.Candidate.Year, candidate.Candidate.Cast)
}

func titleFitsListing(item *planItem, title, query string) bool {
	if query != "" && imdb.TitleScore(imdb.Norm(title), imdb.Norm(query)) >= 76 {
		return true
	}
	for _, candidateQuery := range expandQueries(item.Queries) {
		if imdb.TitleScore(imdb.Norm(title), imdb.Norm(candidateQuery)) >= 76 {
			return true
		}
	}
	return false
}

func stageCompany(item *planItem) string {
	for _, name := range append([]string{item.NameEn, item.NameZh}, item.Queries...) {
		if company := enrichkey.StageCompany(name); company != "" {
			return company
		}
	}
	return ""
}

func candidateFitsListing(item *planItem, title string, year int, cast string) bool {
	company := stageCompany(item)
	candidateCompany := enrichkey.StageCompany(title)
	if candidateCompany != "" && candidateCompany != company {
		return false
	}
	if company == "" {
		return true
	}
	if candidateCompany == company {
		return nearYear(year, item.Year) || verifiedCastOverlap(item.Cast, cast)
	}
	// IMDb often omits the company marker on current NT Live entries, so a
	// cast match can identify a current recording. Old bare titles need the
	// same actor evidence before crossing companies or recording years.
	return nearYear(year, item.Year) || verifiedCastOverlap(item.Cast, cast)
}

func castMatches(listingCast, candidateCast string) bool {
	if strings.TrimSpace(listingCast) == "" || strings.TrimSpace(candidateCast) == "" {
		return false
	}
	for _, listingActor := range actorNames(listingCast) {
		for _, candidateActor := range actorNames(candidateCast) {
			if listingActor == candidateActor {
				return true
			}
		}
	}
	return false
}

func actorNames(cast string) []string {
	parts := strings.FieldsFunc(cast, func(r rune) bool { return r == ',' || r == ';' || r == '、' })
	var out []string
	for _, part := range parts {
		name := strings.TrimSpace(bracketRe.ReplaceAllString(part, ""))
		name = strings.ToLower(nonActorCharRe.ReplaceAllString(name, ""))
		if len([]rune(name)) >= 4 && !containsString(out, name) {
			out = append(out, name)
		}
	}
	return out
}

var nonActorCharRe = regexp.MustCompile(`[^\pL\pN]`)

func nearYear(candidateYear, targetYear int) bool {
	if candidateYear == 0 || targetYear == 0 {
		return false
	}
	if candidateYear > targetYear {
		return candidateYear-targetYear <= 1
	}
	return targetYear-candidateYear <= 1
}

// shapeIMDb builds the record for the preferred and fallback cases alike.
func shapeIMDb(pick imdb.Resolved, rating *imdb.Rating, candidates []imdb.Resolved, reissueEvidence *bool) *IMDb {
	out := &IMDb{
		ID:          pick.Candidate.ID,
		URL:         imdb.URL(pick.Candidate.ID),
		Year:        pick.Candidate.Year,
		Cast:        pick.Candidate.Cast,
		QueriedWith: pick.Query,
		RelaxedYear: pick.RelaxedYear,
	}
	if title := pick.Candidate.Title; title != "" {
		out.Title = &title
	}
	if rating != nil {
		out.Rating = &rating.Rating
		votes := rating.Votes
		out.Votes = &votes
	}
	// When the entry actually shown is not the preferred one, a reissue fallback
	// happened, and the source is recorded so it can be checked later.
	if len(candidates) > 0 && pick.Candidate.ID != candidates[0].Candidate.ID {
		out.FallbackFrom = candidates[0].Candidate.ID
	}
	for i, candidate := range candidates {
		if i >= 4 {
			break
		}
		out.Candidates = append(out.Candidates, candidate.Trimmed())
	}
	if reissueEvidence != nil {
		out.ReissueEvidence = *reissueEvidence
	}
	return out
}

// fetchIMDbByID reads a score for a known entry.
func (r *Runner) fetchImdbByID(ctx context.Context, imdbID string, previous *IMDb, item *planItem, doubanYear int) (IMDb, error) {
	if item != nil && previous != nil && !cachedCandidateFitsListing(item, previous) {
		return IMDb{}, fmt.Errorf("cached IMDb entry no longer fits the current listing")
	}
	rating, err := r.imdb.Ratings(ctx, imdbID)
	r.pause(250, 600)
	if err != nil {
		return IMDb{}, err
	}
	out := IMDb{ID: imdbID, URL: imdb.URL(imdbID), QueriedWith: "manual"}
	if item == nil {
		// A manual id is trusted without a listing, and the only way to know its
		// year is to read it back. The Douban fallback keys on this year, and the
		// reissue gate leans on it as well, so without this read-back both gates
		// silently stop working for hand-pinned classics.
		for _, query := range []string{imdbID} {
			candidates, err := r.imdb.Suggest(ctx, query)
			if err != nil {
				break
			}
			for _, candidate := range candidates {
				if candidate.ID == imdbID {
					out.Title = &candidate.Title
					out.Year = candidate.Year
					out.Cast = candidate.Cast
					break
				}
			}
			if out.Year != 0 {
				break
			}
		}
	}
	if previous != nil {
		out.Title = previous.Title
		out.Year = previous.Year
		out.Cast = previous.Cast
		if previous.QueriedWith != "" {
			out.QueriedWith = previous.QueriedWith
		}
	}
	if rating != nil {
		if item != nil && (!imdb.YearGateOk(out.Year, doubanYear, true, deref(out.Title), imdb.YearGateOptions{VenueName: venueName(item), HKYear: item.Year}) ||
			stageCompany(item) != "" && !cachedCandidateFitsListing(item, &out)) {
			return out, nil
		}
		value := rating.Rating
		out.Rating = &value
		votes := rating.Votes
		out.Votes = &votes
	}
	return out, nil
}

func cachedCandidateFitsListing(item *planItem, previous *IMDb) bool {
	company := stageCompany(item)
	if company == "" {
		// Existing ordinary-film IDs were resolved by the title matcher when
		// their cache row was created. Translated Chinese titles cannot be
		// compared to their English IMDb titles here, so don't invalidate valid
		// historical IDs using an unrestricted title-only guess. Accept an exact
		// English-title match or conservative containment while keeping the year's
		// independent Douban gate responsible for known same-name mismatches.
		if strings.TrimSpace(item.NameEn) == "" {
			return true
		}
		return translatedTitleMatches(item, deref(previous.Title))
	}
	if company != "" && enrichkey.StageCompany(deref(previous.Title)) != company {
		return false
	}
	if !candidateFitsListing(item, deref(previous.Title), previous.Year, previous.Cast) {
		return false
	}
	return true
}

func translatedTitleMatches(item *planItem, title string) bool {
	normalizedTitle := imdb.Norm(title)
	if normalizedTitle == "" {
		return false
	}
	for _, raw := range []string{item.NameZh, item.NameEn} {
		query := imdb.Norm(cleanBrackets(raw))
		if strings.TrimSpace(query) == "" {
			continue
		}
		if query == normalizedTitle {
			return true
		}
		if strings.Contains(query, normalizedTitle) && titleRatio(query, normalizedTitle) >= 0.55 {
			return true
		}
	}
	return false
}

func titleRatio(a, b string) float64 {
	if len(a) > len(b) {
		return float64(len(b)) / float64(len(a))
	}
	if len(b) == 0 {
		return 0
	}
	return float64(len(a)) / float64(len(b))
}

// expandQueries builds the search terms, keeping their order and dropping
// duplicates.
func expandQueries(names []string) []string {
	var out []string
	add := func(value string) {
		if value == "" || containsString(out, value) {
			return
		}
		out = append(out, value)
	}
	for _, name := range names {
		if name == "" {
			continue
		}
		add(name)
		cleaned := cleanBrackets(name)
		add(cleaned)
		add(douban.StripFormatBrands(cleaned))
	}
	return out
}

// bracketRe matches a bracketed run of any kind, which is where a venue writes
// its own notes: (GFF), (IMAX), (The Royal Ballet 2026-2027).
//
// The pattern is written as a raw string because Go rejects \] inside a
// double-quoted one.
var bracketRe = regexp.MustCompile("[（(〔[【{「『][^）)〕\\]】}」』]*[）)〕\\]】}」』]")

// spaceRunRe folds runs of whitespace.
var spaceRunRe = regexp.MustCompile("\\s+")

// cleanBrackets removes the venue's own bracketed notes from a name.
func cleanBrackets(value string) string {
	out := bracketRe.ReplaceAllString(value, " ")
	out = bracketRe.ReplaceAllString(out, " ")
	return strings.TrimSpace(spaceRunRe.ReplaceAllString(out, " "))
}
