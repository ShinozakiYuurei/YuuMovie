// Command enrich-run refreshes the cached IMDb and Douban scores with the Go
// port, writing the cache to a chosen path so it can be diffed against the Node
// output.
//
// The switches mirror scrapers/enrich.js:
//
//	enrich-run <root> <out.json>            incremental
//	enrich-run <root> <out.json> -limit 20  only the first 20 films
//	enrich-run <root> <out.json> -force     refresh scores, ignoring freshness
//	enrich-run <root> <out.json> -dry       print the plan, send nothing
//	enrich-run <root> <out.json> -douban-only / -no-douban
//	enrich-run <root> <out.json> -only a,b   restrict to titles containing a or b
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ShinozakiYuurei/YuuMovie/goscraper/internal/enrich"
)

func main() {
	root := flag.String("root", ".", "project root holding data/")
	out := flag.String("out", "", "write the resulting cache here as JSON")
	limit := flag.Int("limit", 0, "only touch this many films")
	only := flag.String("only", "", "comma-separated title fragments")
	dry := flag.Bool("dry", false, "print the plan and send nothing")
	force := flag.Bool("force", false, "refresh scores, ignoring cache freshness")
	refreshDays := flag.Int("refresh-days", 3, "IMDb freshness window in days")
	doubanDays := flag.Int("douban-refresh-days", 14, "Douban freshness window in days")
	noDouban := flag.Bool("no-douban", false, "turn Douban off")
	doubanOnly := flag.Bool("douban-only", false, "refresh Douban and leave IMDb alone")
	doubanSince := flag.String("douban-since", "", "only check previously matched Douban IDs last checked before this RFC3339 time")
	flag.Parse()

	rootVal := *root
	outVal := *out
	if args := flag.Args(); len(args) > 0 {
		rootVal = args[0]
		if len(args) > 1 {
			outVal = args[1]
		}
	}
	forceVal := *force || os.Getenv("FORCE_REFRESH") == "1"
	noDoubanVal := *noDouban || os.Getenv("NO_DOUBAN") == "1" || os.Getenv("DOUBAN") == "0"
	var since time.Time
	if *doubanSince != "" {
		var err error
		since, err = time.Parse(time.RFC3339, *doubanSince)
		if err != nil || !*doubanOnly || noDoubanVal {
			fmt.Fprintln(os.Stderr, "-douban-since requires an RFC3339 timestamp and -douban-only with Douban enabled")
			os.Exit(2)
		}
		forceVal = true
	}

	var filters []string
	if *only != "" {
		for _, part := range strings.Split(*only, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				filters = append(filters, trimmed)
			}
		}
	}

	opts := enrich.Options{
		Limit:             *limit,
		Only:              filters,
		Dry:               *dry,
		ForceRefresh:      forceVal,
		RefreshDays:       *refreshDays,
		DoubanRefreshDays: *doubanDays,
		NoDouban:          noDoubanVal,
		DoubanOnly:        *doubanOnly,
		DoubanSince:       since,
		Log:               func(line string) { fmt.Println(line) },
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Minute)
	defer cancel()

	start := time.Now()
	runner := enrich.NewRunner(rootVal, opts)
	result, err := runner.Run(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, "enrich failed:", err)
		os.Exit(1)
	}
	fmt.Printf("planned=%d work=%d processed=%d imdb=%d douban=%d reused=%d in %s\n",
		result.Planned, result.Work, result.Processed,
		result.IMDBHits, result.DoubanHits, result.Reused,
		time.Since(start).Round(time.Second))
	fmt.Printf("douban_by_id_checked=%d douban_by_id_deferred=%d\n", result.DoubanChecked, result.DoubanDeferred)

	if outVal != "" {
		raw, err := runner.CacheJSON()
		if err != nil {
			fmt.Fprintln(os.Stderr, "encode failed:", err)
			os.Exit(1)
		}
		var buf []byte
		if *dry || forceVal {
			buf, err = json.MarshalIndent(json.RawMessage(raw), "", " ")
		} else {
			buf = raw
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "format failed:", err)
			os.Exit(1)
		}
		if err := os.WriteFile(outVal, append(buf, '\n'), 0o644); err != nil {
			fmt.Fprintln(os.Stderr, "write failed:", err)
			os.Exit(1)
		}
		fmt.Println("wrote " + outVal)
	}
	_ = strconv.Itoa
}
