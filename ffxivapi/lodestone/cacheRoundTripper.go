package lodestone

import (
	"bytes"
	"compress/gzip"
	"container/list"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

const (
	// MaxDocumentSize is the largest Lodestone response body accepted anywhere in the pipeline.
	MaxDocumentSize = 10 << 20 // 10 MiB

	defaultMaxCacheEntries = 500
	defaultMaxCacheBytes   = 64 << 20 // 64 MiB of compressed bodies
	maxErrorBodySize       = 64 << 10 // 64 KiB of non-200 bodies kept for coalesced callers
)

var (
	gzipWriterPool = sync.Pool{
		New: func() any {
			w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
			return w
		},
	}
	gzipReaderPool = sync.Pool{}
)

type cachedResponse struct {
	key            string
	statusCode     int
	status         string
	proto          string
	protoMajor     int
	protoMinor     int
	contentLength  int64
	compressedBody []byte
	expiresAt      time.Time
}

// sharedResponse is an upstream response fully buffered in memory so it can be handed to every
// coalesced caller (leader included) after the shared fetch's context has been released.
type sharedResponse struct {
	statusCode int
	status     string
	proto      string
	protoMajor int
	protoMinor int
	header     http.Header
	body       []byte
}

type inflightCall struct {
	done    chan struct{}
	waiters int // callers joined after the leader; guarded by CacheRoundTripper.mu
	resp    *sharedResponse
	err     error
}

type pooledGzipReadCloser struct {
	gr     *gzip.Reader
	closed bool
}

func (p *pooledGzipReadCloser) Read(b []byte) (int, error) {
	if p.closed || p.gr == nil {
		return 0, io.ErrClosedPipe
	}
	return p.gr.Read(b)
}

func (p *pooledGzipReadCloser) Close() error {
	if p.closed {
		return nil
	}
	p.closed = true
	err := p.gr.Close()
	gzipReaderPool.Put(p.gr)
	p.gr = nil
	return err
}

func compressBody(body []byte) ([]byte, error) {
	var buf bytes.Buffer
	gw := gzipWriterPool.Get().(*gzip.Writer)
	gw.Reset(&buf)
	defer gzipWriterPool.Put(gw)

	if _, err := gw.Write(body); err != nil {
		_ = gw.Close()
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	// Clone so the cache does not retain the buffer's spare capacity
	return bytes.Clone(buf.Bytes()), nil
}

func openCompressedBody(compressed []byte) (io.ReadCloser, error) {
	var gr *gzip.Reader
	if pooled := gzipReaderPool.Get(); pooled != nil {
		gr = pooled.(*gzip.Reader)
		if err := gr.Reset(bytes.NewReader(compressed)); err != nil {
			return nil, err
		}
	} else {
		var err error
		gr, err = gzip.NewReader(bytes.NewReader(compressed))
		if err != nil {
			return nil, err
		}
	}
	return &pooledGzipReadCloser{gr: gr}, nil
}

func buildCachedResponse(entry *cachedResponse, body io.ReadCloser, req *http.Request) *http.Response {
	return &http.Response{
		Status:        entry.status,
		StatusCode:    entry.statusCode,
		Proto:         entry.proto,
		ProtoMajor:    entry.protoMajor,
		ProtoMinor:    entry.protoMinor,
		Header:        make(http.Header), // headers of cached 200s are never read downstream
		Body:          body,
		ContentLength: entry.contentLength,
		Request:       req,
	}
}

func buildSharedResponse(shared *sharedResponse, req *http.Request) *http.Response {
	return &http.Response{
		Status:        shared.status,
		StatusCode:    shared.statusCode,
		Proto:         shared.proto,
		ProtoMajor:    shared.protoMajor,
		ProtoMinor:    shared.protoMinor,
		Header:        shared.header.Clone(),
		Body:          io.NopCloser(bytes.NewReader(shared.body)), // read-only view of the shared buffer
		ContentLength: int64(len(shared.body)),
		Request:       req,
	}
}

func formatLogPath(rq *http.Request) string {
	if rq.URL.RawQuery == "" {
		return rq.URL.Path
	}
	return rq.URL.Path + "?" + rq.URL.RawQuery
}

// CacheRoundTripper caches HTTP 200 GET responses in memory (gzip-compressed) with TTL + LRU
// eviction bounded by entry count and total compressed bytes, and coalesces concurrent in-flight
// requests for the same URL (all coalesced callers share the leader's response, including non-200s,
// which are never cached).
type CacheRoundTripper struct {
	RoundTripper http.RoundTripper
	MaxAge       time.Duration
	MaxEntries   int
	// MaxBytes bounds the total size of compressed cached bodies (default 64 MiB).
	MaxBytes int64

	mu         sync.Mutex
	entries    map[string]*list.Element
	order      *list.List // front = least recently used, back = most recently used
	totalBytes int64
	inflight   map[string]*inflightCall
}

func (crt *CacheRoundTripper) baseTransport() http.RoundTripper {
	if crt.RoundTripper != nil {
		return crt.RoundTripper
	}
	return http.DefaultTransport
}

func (crt *CacheRoundTripper) maxEntries() int {
	if crt.MaxEntries > 0 {
		return crt.MaxEntries
	}
	return defaultMaxCacheEntries
}

func (crt *CacheRoundTripper) maxBytes() int64 {
	if crt.MaxBytes > 0 {
		return crt.MaxBytes
	}
	return defaultMaxCacheBytes
}

func (crt *CacheRoundTripper) initLocked() {
	if crt.entries == nil {
		crt.entries = make(map[string]*list.Element)
		crt.order = list.New()
		crt.totalBytes = 0
	}
	if crt.inflight == nil {
		crt.inflight = make(map[string]*inflightCall)
	}
}

func (crt *CacheRoundTripper) removeElemLocked(elem *list.Element) {
	item := elem.Value.(*cachedResponse)
	delete(crt.entries, item.key)
	crt.order.Remove(elem)
	crt.totalBytes -= int64(len(item.compressedBody))
}

func (crt *CacheRoundTripper) getCachedLocked(key string) (*cachedResponse, bool) {
	if crt.entries == nil {
		return nil, false
	}
	elem, ok := crt.entries[key]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(*cachedResponse)
	if time.Now().After(entry.expiresAt) {
		crt.removeElemLocked(elem)
		return nil, false
	}
	crt.order.MoveToBack(elem) // LRU: a hit makes the entry most recently used
	return entry, true
}

// Invalidate drops the cached response for the given absolute URL, if any.
// Callers use it when a 200 page turned out to be unparseable so the next request refetches it.
func (crt *CacheRoundTripper) Invalidate(url string) {
	crt.mu.Lock()
	defer crt.mu.Unlock()
	if crt.entries == nil {
		return
	}
	if elem, ok := crt.entries[url]; ok {
		crt.removeElemLocked(elem)
	}
}

func (crt *CacheRoundTripper) overBudgetLocked(extraEntries int, extraBytes int64) bool {
	return len(crt.entries)+extraEntries > crt.maxEntries() || crt.totalBytes+extraBytes > crt.maxBytes()
}

func (crt *CacheRoundTripper) setCached(entry *cachedResponse) {
	if crt.MaxAge <= 0 {
		return
	}
	size := int64(len(entry.compressedBody))
	if size > crt.maxBytes() {
		return
	}

	crt.mu.Lock()
	defer crt.mu.Unlock()

	crt.initLocked()
	now := time.Now()
	entry.expiresAt = now.Add(crt.MaxAge)

	if elem, exists := crt.entries[entry.key]; exists {
		crt.removeElemLocked(elem)
	}

	if crt.overBudgetLocked(1, size) {
		// Expired entries can sit anywhere in LRU order; sweep them before evicting live ones
		for elem := crt.order.Front(); elem != nil; {
			next := elem.Next()
			if now.After(elem.Value.(*cachedResponse).expiresAt) {
				crt.removeElemLocked(elem)
			}
			elem = next
		}
	}
	for crt.order.Len() > 0 && crt.overBudgetLocked(1, size) {
		crt.removeElemLocked(crt.order.Front())
	}

	crt.entries[entry.key] = crt.order.PushBack(entry)
	crt.totalBytes += size
}

func (crt *CacheRoundTripper) RoundTrip(rq *http.Request) (*http.Response, error) {
	baseRT := crt.baseTransport()
	if rq.Method != http.MethodGet {
		return baseRT.RoundTrip(rq)
	}

	url := rq.URL.String()
	debugEnabled := slog.Default().Enabled(rq.Context(), slog.LevelDebug)

	crt.mu.Lock()
	crt.initLocked()
	if entry, ok := crt.getCachedLocked(url); ok {
		crt.mu.Unlock()
		if body, err := openCompressedBody(entry.compressedBody); err == nil {
			if debugEnabled {
				slog.Debug("cache hit", "path", formatLogPath(rq))
			}
			return buildCachedResponse(entry, body, rq), nil
		}
		// Corrupt cache entry: drop only if it is still the exact same entry
		crt.mu.Lock()
		if elem, exists := crt.entries[url]; exists && elem.Value.(*cachedResponse) == entry {
			crt.removeElemLocked(elem)
		}
	}

	call, joined := crt.inflight[url]
	if joined {
		call.waiters++
	} else {
		call = &inflightCall{done: make(chan struct{})}
		crt.inflight[url] = call
	}
	crt.mu.Unlock()

	if !joined {
		if debugEnabled {
			slog.Debug("cache miss", "path", formatLogPath(rq))
		}
		// The shared fetch runs detached from the leader's cancellation so a leader disconnect
		// doesn't abort healthy coalesced followers; it still populates the cache.
		go crt.fetch(baseRT, url, rq, call)
	}

	select {
	case <-call.done:
	case <-rq.Context().Done():
		return nil, rq.Context().Err()
	}

	if call.err != nil {
		return nil, call.err
	}
	if joined && debugEnabled {
		slog.Debug("coalesced response", "status", call.resp.statusCode, "path", formatLogPath(rq))
	}
	return buildSharedResponse(call.resp, rq), nil
}

// leaderContext keeps the leader's values and deadline (so the throttle can judge whether the request
// is still worth sending) but not its cancellation.
func leaderContext(rq *http.Request) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(rq.Context()), LodestoneHTTPTimeout)
	if deadline, ok := rq.Context().Deadline(); ok {
		dctx, dcancel := context.WithDeadline(ctx, deadline)
		return dctx, func() { dcancel(); cancel() }
	}
	return ctx, cancel
}

// fetch performs the shared upstream request for a coalesced URL and publishes the buffered result.
func (crt *CacheRoundTripper) fetch(baseRT http.RoundTripper, url string, rq *http.Request, call *inflightCall) {
	defer func() {
		crt.mu.Lock()
		delete(crt.inflight, url)
		crt.mu.Unlock()
		close(call.done)
	}()

	leadCtx, cancelLead := leaderContext(rq)
	defer cancelLead()

	response, err := baseRT.RoundTrip(rq.Clone(leadCtx))
	if err != nil {
		call.err = err
		return
	}

	ok := response.StatusCode == http.StatusOK
	limit := int64(maxErrorBodySize)
	if ok {
		limit = MaxDocumentSize
	}
	// Read before cancelLead runs so the body isn't cut off by the context's cancellation
	body, readErr := io.ReadAll(io.LimitReader(response.Body, limit+1))
	_ = response.Body.Close()

	if ok {
		if readErr != nil {
			call.err = fmt.Errorf("reading lodestone response: %w", readErr)
			return
		}
		if int64(len(body)) > limit {
			call.err = fmt.Errorf("lodestone response exceeded %d bytes", limit)
			return
		}
	} else if int64(len(body)) > limit {
		// Non-200 bodies are diagnostic only; keep a bounded prefix and ignore read errors
		body = body[:limit]
	}

	call.resp = &sharedResponse{
		statusCode: response.StatusCode,
		status:     response.Status,
		proto:      response.Proto,
		protoMajor: response.ProtoMajor,
		protoMinor: response.ProtoMinor,
		header:     response.Header.Clone(),
		body:       body,
	}
	if call.resp.header == nil {
		call.resp.header = make(http.Header)
	}

	if !ok || crt.MaxAge <= 0 {
		return // non-200 or coalesce-only mode: share with waiters without storing HTML
	}
	if compressed, err := compressBody(body); err == nil {
		crt.setCached(&cachedResponse{
			key:            url,
			statusCode:     response.StatusCode,
			status:         response.Status,
			proto:          response.Proto,
			protoMajor:     response.ProtoMajor,
			protoMinor:     response.ProtoMinor,
			contentLength:  int64(len(body)),
			compressedBody: compressed,
		})
	} else {
		slog.Warn("failed to compress cached response", "error", err)
	}
}
