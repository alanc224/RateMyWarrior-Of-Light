package ffxivapi

import (
	"container/list"
	"sync"
	"time"
)

const defaultParsedCacheMaxEntries = 1000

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
