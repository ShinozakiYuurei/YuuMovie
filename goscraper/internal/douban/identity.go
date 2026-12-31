package douban

import (
	"regexp"
	"strings"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/enrichkey"
)

const originalYearTolerance = 1
const stageCaptureYearTolerance = 1

// ListingMatch reports whether the card can describe this release. A local
// opening year is normally only an upper bound on the original release year.
// A filmed performance needs evidence of the production as well as its season.
func ListingMatch(zh, en string, year int, candidateTitle string, candidateYear, imdbOriginalYear int) bool {
	// The Hong Kong film shares its Chinese title with an unrelated TV series.
	if strings.EqualFold(strings.TrimSpace(en), "Nothing More To Say") && year == 2026 {
		title := strings.TrimSpace(candidateTitle)
		return candidateYear == year && (title == "玲珑" || title == "玲瓏" || strings.EqualFold(title, en))
	}
	if company := enrichkey.StageCompany(zh + " " + en); company != "" {
		candidateCompany := enrichkey.StageCompany(candidateTitle)
		if candidateCompany != "" && candidateCompany != company {
			return false
		}
		if candidateCompany == company && year != 0 && candidateYear != 0 && abs(year-candidateYear) <= stageCaptureYearTolerance {
			return true
		}
		return imdbOriginalYear != 0 && candidateYear != 0 &&
			abs(candidateYear-imdbOriginalYear) <= originalYearTolerance
	}
	if imdbOriginalYear != 0 {
		return candidateYear != 0 && abs(candidateYear-imdbOriginalYear) <= originalYearTolerance
	}
	if !SameSourceTitle(zh, en) {
		// Translated titles cannot be compared by their local spelling. Keep the
		// historical reissue window until an independently verified IMDb year is
		// available. That second axis blocks ambiguous cases such as A Taxi Driver.
		return withinReleaseWindow(candidateYear, year)
	}
	return CrossYearOk(candidateYear, candidateYear, year)
}

func hasTranslatedTitleEvidence(zh, en, candidateTitle string) bool {
	for _, source := range []string{en, zh} {
		query := crossNorm(source)
		candidate := crossNorm(candidateTitle)
		if len([]rune(query)) < 3 || len([]rune(candidate)) < 3 {
			continue
		}
		if query == candidate || strings.Contains(query, candidate) || strings.Contains(candidate, query) {
			return true
		}
	}
	return sameListingWords(en, candidateTitle)
}

var listingIdentitySeparators = regexp.MustCompile("[^a-z0-9一-鿿]+")

func sameListingWords(a, b string) bool {
	left := strings.Fields(listingIdentitySeparators.ReplaceAllString(strings.ToLower(a), " "))
	right := strings.Fields(listingIdentitySeparators.ReplaceAllString(strings.ToLower(b), " "))
	if len(left) < 2 || len(right) < 2 {
		return false
	}
	shared := 0
	for _, token := range left {
		if len([]rune(token)) < 2 {
			continue
		}
		for _, candidate := range right {
			if token == candidate {
				shared++
				break
			}
		}
	}
	return shared >= 2
}

func withinReleaseWindow(candidateYear, year int) bool {
	return candidateYear == 0 || year == 0 || (candidateYear <= year+1 && year-candidateYear <= 45)
}

// pickListingCard filters every card so a rejected top suggestion does not
// conceal the correct candidate below it. A contemporaneous result outranks
// an older namesake within the same query. The rating plays no role in identity.
func pickListingCard(cards []Card, zh, en string, year, imdbOriginalYear int) *Card {
	var first *Card
	for i := range cards {
		card := &cards[i]
		cardYear := ParseCard(*card).DoubanYear
		if !ListingMatch(zh, en, year, card.Title, cardYear, imdbOriginalYear) {
			continue
		}
		if year == 0 || imdbOriginalYear != 0 || (cardYear != 0 && abs(cardYear-year) <= 1) {
			return card
		}
		if first == nil {
			first = card
		}
	}
	return first
}
