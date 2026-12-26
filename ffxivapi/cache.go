package ffxivapi

import (
	"container/list"
	"context"
	"sync"
	"time"
)

const (
	defaultParsedCacheMaxEntries = 1000
	defaultSingleflightTimeout   = 25 * time.Second
)

type parsedCacheEntry[V any] struct {
	key       string
	value     V
	expiresAt time.Time
}

// parsedCache is a bounded, TTL-aware LRU cache for parsed Lodestone structs.
// Caching parsed structs instead of raw HTML avoids repeated decompression and DOM parsing
// and guarantees unparseable 200 pages are never cached.
type parsedCache[V any] struct {
	mu         sync.Mutex
	maxEntries int
	entries    map[string]*list.Element
	order      *list.List
}

func newParsedCache[V any](maxEntries int) *parsedCache[V] {
	if maxEntries <= 0 {
		maxEntries = defaultParsedCacheMaxEntries
	}
	return &parsedCache[V]{
		maxEntries: maxEntries,
		entries:    make(map[string]*list.Element),
		order:      list.New(),
	}
}

func (c *parsedCache[V]) get(key string) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()

	var zero V
	elem, ok := c.entries[key]
	if !ok {
		return zero, false
	}
	entry := elem.Value.(*parsedCacheEntry[V])
	if time.Now().After(entry.expiresAt) {
		delete(c.entries, entry.key)
		c.order.Remove(elem)
		return zero, false
	}
	c.order.MoveToBack(elem)
	return entry.value, true
}

func (c *parsedCache[V]) set(key string, value V, ttl time.Duration) {
	if ttl <= 0 {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now()
	expiresAt := now.Add(ttl)

	if elem, ok := c.entries[key]; ok {
		entry := elem.Value.(*parsedCacheEntry[V])
		entry.value = value
		entry.expiresAt = expiresAt
		c.order.MoveToBack(elem)
		return
	}

	if len(c.entries) >= c.maxEntries {
		// Sweep expired entries before evicting live LRU entries
		for elem := c.order.Front(); elem != nil; {
			next := elem.Next()
			entry := elem.Value.(*parsedCacheEntry[V])
			if now.After(entry.expiresAt) {
				delete(c.entries, entry.key)
				c.order.Remove(elem)
			}
			elem = next
		}
	}
	for len(c.entries) >= c.maxEntries && c.order.Len() > 0 {
		oldest := c.order.Front()
		entry := oldest.Value.(*parsedCacheEntry[V])
		delete(c.entries, entry.key)
		c.order.Remove(oldest)
	}

	c.entries[key] = c.order.PushBack(&parsedCacheEntry[V]{
		key:       key,
		value:     value,
		expiresAt: expiresAt,
	})
}

type flightCall[V any] struct {
	done    chan struct{}
	waiters int
	cancel  context.CancelFunc
	val     V
	err     error
}

// flightGroup coalesces concurrent calls for the same key so N simultaneous cache misses share
// one upstream fetch, retry loop, DOM parse, and cache write.
// The shared work runs on a context detached from individual caller cancellations so one caller
// disconnecting does not abort healthy waiters; when all waiters disconnect, the shared context
// is cancelled immediately so no orphaned work continues.
type flightGroup[V any] struct {
	mu    sync.Mutex
	calls map[string]*flightCall[V]
}

func detachedFlightContext(ctx context.Context) (context.Context, context.CancelFunc) {
	base := context.WithoutCancel(ctx)
	if deadline, ok := ctx.Deadline(); ok {
		return context.WithDeadline(base, deadline)
	}
	return context.WithTimeout(base, defaultSingleflightTimeout)
}

func (g *flightGroup[V]) do(ctx context.Context, key string, fn func(context.Context) (V, error)) (V, error) {
	var zero V
	if err := ctx.Err(); err != nil {
		return zero, err
	}

	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall[V])
	}
	call, joined := g.calls[key]
	if joined {
		call.waiters++
	} else {
		workCtx, cancel := detachedFlightContext(ctx)
		call = &flightCall[V]{
			done:    make(chan struct{}),
			waiters: 1,
			cancel:  cancel,
		}
		g.calls[key] = call
		go func() {
			defer func() {
				g.mu.Lock()
				if g.calls[key] == call {
					delete(g.calls, key)
				}
				g.mu.Unlock()
				cancel()
				close(call.done)
			}()
			call.val, call.err = fn(workCtx)
		}()
	}
	g.mu.Unlock()

	select {
	case <-call.done:
		return call.val, call.err
	case <-ctx.Done():
		g.mu.Lock()
		call.waiters--
		if call.waiters == 0 {
			if g.calls[key] == call {
				delete(g.calls, key)
			}
			call.cancel()
		}
		g.mu.Unlock()
		return zero, ctx.Err()
	}
}
