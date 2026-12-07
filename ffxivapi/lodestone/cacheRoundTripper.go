package lodestone

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"container/list"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	log "github.com/sirupsen/logrus"
)

const (
	defaultMaxCacheEntries   = 500
	defaultMaxCachedBodySize = 10 << 20 // 10 MiB safety cap per cached response
)

type cachedResponse struct {
	key        string
	compressed []byte
	expiresAt  time.Time
}

func compressResponse(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	gw, err := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err != nil {
		return nil, err
	}
	if _, err := gw.Write(raw); err != nil {
		_ = gw.Close()
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func decompressResponse(compressed []byte) ([]byte, error) {
	gr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, err
	}
	defer gr.Close()
	// Allow headroom for serialized HTTP headers beyond the body cap
	maxUncompressed := int64(defaultMaxCachedBodySize + (1 << 20))
	raw, err := io.ReadAll(io.LimitReader(gr, maxUncompressed+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxUncompressed {
		return nil, fmt.Errorf("cached response exceeded %d bytes", maxUncompressed)
	}
	return raw, nil
}

type inflightCall struct {
	done chan struct{}
	raw  []byte
	err  error
}

// CacheRoundTripper caches HTTP 200 GET responses in memory with TTL + FIFO eviction
// and coalesces concurrent in-flight misses for the same URL.
type CacheRoundTripper struct {
	RoundTripper http.RoundTripper
	MaxAge       time.Duration
	MaxEntries   int

	mu       sync.Mutex
	entries  map[string]*list.Element
	order    *list.List // front = oldest, back = newest
	inflight map[string]*inflightCall
}

func (crt *CacheRoundTripper) maxEntries() int {
	if crt.MaxEntries > 0 {
		return crt.MaxEntries
	}
	return defaultMaxCacheEntries
}

func (crt *CacheRoundTripper) initLocked() {
	if crt.entries == nil {
		crt.entries = make(map[string]*list.Element)
		crt.order = list.New()
	}
	if crt.inflight == nil {
		crt.inflight = make(map[string]*inflightCall)
	}
}

func (crt *CacheRoundTripper) removeElemLocked(elem *list.Element) {
	item := elem.Value.(cachedResponse)
	delete(crt.entries, item.key)
	crt.order.Remove(elem)
}

func (crt *CacheRoundTripper) getCachedLocked(key string) ([]byte, bool) {
	if crt.entries == nil {
		return nil, false
	}
	elem, ok := crt.entries[key]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(cachedResponse)
	if time.Now().After(entry.expiresAt) {
		crt.removeElemLocked(elem)
		return nil, false
	}
	return entry.compressed, true
}

func (crt *CacheRoundTripper) setCached(key string, compressed []byte) {
	crt.mu.Lock()
	defer crt.mu.Unlock()

	crt.initLocked()
	now := time.Now()
	updated := cachedResponse{
		key:        key,
		compressed: compressed,
		expiresAt:  now.Add(crt.MaxAge),
	}

	if elem, exists := crt.entries[key]; exists {
		elem.Value = updated
		crt.order.MoveToBack(elem)
		return
	}

	// Evict expired entries first when at capacity, then FIFO oldest
	if len(crt.entries) >= crt.maxEntries() {
		for elem := crt.order.Front(); elem != nil; {
			next := elem.Next()
			if now.After(elem.Value.(cachedResponse).expiresAt) {
				crt.removeElemLocked(elem)
			}
			elem = next
		}
	}
	for len(crt.entries) >= crt.maxEntries() && crt.order.Len() > 0 {
		crt.removeElemLocked(crt.order.Front())
	}

	elem := crt.order.PushBack(updated)
	crt.entries[key] = elem
}

func (crt *CacheRoundTripper) RoundTrip(rq *http.Request) (*http.Response, error) {
	if rq.Method != http.MethodGet {
		return crt.RoundTripper.RoundTrip(rq)
	}

	url := rq.URL.String()
	logpath := rq.URL.Path
	if rq.URL.RawQuery != "" {
		logpath += "?" + rq.URL.RawQuery
	}

	crt.mu.Lock()
	crt.initLocked()
	if compressed, ok := crt.getCachedLocked(url); ok {
		crt.mu.Unlock()
		if raw, err := decompressResponse(compressed); err == nil {
			log.Debug("hit " + logpath)
			return http.ReadResponse(bufio.NewReader(bytes.NewReader(raw)), rq)
		}
		// Corrupt cache entry: drop it and fall through to a fresh upstream fetch
		crt.mu.Lock()
		crt.initLocked()
		if elem, exists := crt.entries[url]; exists {
			crt.removeElemLocked(elem)
		}
	}

	// Join an already in-flight upstream request for the same URL
	if existing, ok := crt.inflight[url]; ok {
		crt.mu.Unlock()
		select {
		case <-existing.done:
			if existing.err != nil {
				return nil, existing.err
			}
			if existing.raw != nil {
				log.Debug("coalesced hit " + logpath)
				return http.ReadResponse(bufio.NewReader(bytes.NewReader(existing.raw)), rq)
			}
			// Leader received a non-200 status (not cached); issue our own request
			return crt.RoundTripper.RoundTrip(rq)
		case <-rq.Context().Done():
			return nil, rq.Context().Err()
		}
	}

	call := &inflightCall{done: make(chan struct{})}
	crt.inflight[url] = call
	crt.mu.Unlock()

	defer func() {
		crt.mu.Lock()
		delete(crt.inflight, url)
		crt.mu.Unlock()
		close(call.done)
	}()

	log.Debug("miss " + logpath)
	response, err := crt.RoundTripper.RoundTrip(rq)
	if err != nil {
		call.err = err
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		return response, nil
	}

	origBody := response.Body
	limited := io.LimitReader(origBody, defaultMaxCachedBodySize+1)
	bodyBytes, readErr := io.ReadAll(limited)
	_ = origBody.Close()
	if readErr != nil {
		call.err = readErr
		return nil, readErr
	}
	if len(bodyBytes) > defaultMaxCachedBodySize {
		sizeErr := fmt.Errorf("upstream response exceeded %d bytes", defaultMaxCachedBodySize)
		call.err = sizeErr
		return nil, sizeErr
	}

	response.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	response.ContentLength = int64(len(bodyBytes))

	rawBuf := &bytes.Buffer{}
	if err := response.Write(rawBuf); err != nil {
		call.err = err
		return nil, err
	}
	rawBytes := rawBuf.Bytes()
	call.raw = rawBytes
	if compressed, err := compressResponse(rawBytes); err == nil {
		crt.setCached(url, compressed)
	} else {
		log.WithError(err).Warn("failed to compress cached response")
	}

	response.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	return response, nil
}
