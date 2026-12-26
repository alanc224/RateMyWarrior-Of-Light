package ffxivapi // import "roob.re/ffxivapi"

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/PuerkitoBio/goquery"
	"roob.re/ffxivapi/lodestone"
)

var (
	// ErrNotFound is returned when the Lodestone reports that the requested page does not exist.
	ErrNotFound = errors.New("not found on lodestone")
	// ErrParse is returned when a Lodestone page was fetched but did not have the expected structure.
	ErrParse = errors.New("unexpected lodestone page structure")
	// ErrInvalidQuery is returned for search requests that can never produce results
	// (invalid name/world, more than two words, or a page beyond MaxSearchPages).
	ErrInvalidQuery = errors.New("invalid search query")
	// ErrDocumentTooLarge is returned when a Lodestone response exceeds lodestone.MaxDocumentSize.
	ErrDocumentTooLarge = lodestone.ErrDocumentTooLarge
)

// parseSem bounds concurrent HTML parsing, which is CPU and allocation heavy.
var parseSem = make(chan struct{}, max(runtime.GOMAXPROCS(0)*2, 2))

type cachedSearchPage struct {
	result *SearchPageResult
	hadRaw bool
}

// FFXIVAPI wraps a lodestone.Client to parse FFXIV character search and profile HTML pages.
// When CacheTTL > 0, successfully parsed Character and SearchPageResult structs are cached in
// bounded LRU memory caches so cache hits avoid HTML decompression and DOM parsing entirely.
type FFXIVAPI struct {
	Lodestone       lodestone.Client
	CacheTTL        time.Duration
	CacheMaxEntries int

	cacheOnce    sync.Once
	charCache    *parsedCache[*Character]
	searchCache  *parsedCache[cachedSearchPage]
	charFlight   flightGroup[*Character]
	searchFlight flightGroup[cachedSearchPage]
}

func (api *FFXIVAPI) ensureCaches() {
	api.cacheOnce.Do(func() {
		api.charCache = newParsedCache[*Character](api.CacheMaxEntries)
		api.searchCache = newParsedCache[cachedSearchPage](api.CacheMaxEntries)
	})
}

func buildQuery(path string, params url.Values) string {
	if len(params) > 0 {
		return path + "?" + params.Encode()
	}
	return path
}

// redactQuery strips any query parameters so search terms are not emitted in logs or error messages.
func redactQuery(query string) string {
	path, _, _ := strings.Cut(query, "?")
	return path
}

// invalidate drops any cached copy of query so an unparseable page isn't served again.
func (api *FFXIVAPI) invalidate(query string) {
	if inv, ok := api.Lodestone.(lodestone.Invalidator); ok {
		slog.Debug("invalidating cached lodestone page", "path", redactQuery(query))
		inv.Invalidate(query)
	}
}

// parseFailure invalidates the cached page for query and returns an ErrParse-wrapped error.
func (api *FFXIVAPI) parseFailure(query string, detail string) error {
	api.invalidate(query)
	return fmt.Errorf("%w: %s: %s", ErrParse, redactQuery(query), detail)
}

// lodestone queries the given Lodestone query (path plus encoded params) and returns a parsed goquery document.
func (api *FFXIVAPI) lodestone(ctx context.Context, query string) (*goquery.Document, error) {
	logPath := redactQuery(query)
	slog.Debug("requesting lodestone page", "path", logPath)
	var (
		response io.ReadCloser
		err      error
	)
	if ctxClient, ok := api.Lodestone.(lodestone.ContextClient); ok {
		response, err = ctxClient.RequestContext(ctx, query)
	} else {
		response, err = api.Lodestone.Request(query)
	}
	if err != nil {
		var herr lodestone.HTTPError
		if errors.As(err, &herr) && herr == http.StatusNotFound {
			return nil, fmt.Errorf("%w: %s: %w", ErrNotFound, logPath, err)
		}
		return nil, fmt.Errorf("requesting %s: %w", logPath, err)
	}
	defer response.Close()

	body, err := io.ReadAll(io.LimitReader(response, lodestone.MaxDocumentSize+1))
	if err != nil {
		return nil, fmt.Errorf("reading %s: %w", logPath, err)
	}
	if len(body) > lodestone.MaxDocumentSize {
		return nil, fmt.Errorf("%w: %s exceeded %d bytes", ErrDocumentTooLarge, logPath, lodestone.MaxDocumentSize)
	}

	select {
	case parseSem <- struct{}{}:
	case <-ctx.Done():
		return nil, fmt.Errorf("waiting to parse %s: %w", logPath, ctx.Err())
	}
	defer func() { <-parseSem }()

	doc, err := goquery.NewDocumentFromReader(bytes.NewReader(body))
	if err != nil {
		api.invalidate(query)
		return nil, fmt.Errorf("%w: parsing %s: %w", ErrParse, logPath, err)
	}
	return doc, nil
}
