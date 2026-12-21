package service

import (
	"sync"
	"time"
)

const (
	subscriptionPreviewCacheTTL              = 2 * time.Minute
	subscriptionPreviewCacheMaxEntries       = 8
	subscriptionPreviewCacheMaxNodesPerEntry = 50000
	subscriptionPreviewMaxItemsPerList       = 2000
)

type subscriptionPreviewNodeMeta struct {
	Tag  string
	Type string
	Hash string
}

type subscriptionPreviewCacheEntry struct {
	nodes      []subscriptionPreviewNodeMeta
	fetchedAt  time.Time
	expiresAt  time.Time
	lastAccess time.Time
}

type subscriptionPreviewCache struct {
	mu      sync.Mutex
	entries map[string]*subscriptionPreviewCacheEntry
}

func newSubscriptionPreviewCache() *subscriptionPreviewCache {
	return &subscriptionPreviewCache{
		entries: make(map[string]*subscriptionPreviewCacheEntry),
	}
}

func (c *subscriptionPreviewCache) Get(url string, now time.Time) ([]subscriptionPreviewNodeMeta, time.Time, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.pruneExpiredLocked(now)

	entry, ok := c.entries[url]
	if !ok {
		return nil, time.Time{}, false
	}
	entry.lastAccess = now
	return entry.nodes, entry.fetchedAt, true
}

func (c *subscriptionPreviewCache) Set(url string, nodes []subscriptionPreviewNodeMeta, fetchedAt time.Time) {
	if len(nodes) > subscriptionPreviewCacheMaxNodesPerEntry {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	c.pruneExpiredLocked(fetchedAt)

	if _, exists := c.entries[url]; !exists && len(c.entries) >= subscriptionPreviewCacheMaxEntries {
		var oldestKey string
		var oldestTime time.Time
		for key, entry := range c.entries {
			if oldestKey == "" || entry.lastAccess.Before(oldestTime) {
				oldestKey = key
				oldestTime = entry.lastAccess
			}
		}
		if oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}

	c.entries[url] = &subscriptionPreviewCacheEntry{
		nodes:      nodes,
		fetchedAt:  fetchedAt,
		expiresAt:  fetchedAt.Add(subscriptionPreviewCacheTTL),
		lastAccess: fetchedAt,
	}
}

func (c *subscriptionPreviewCache) pruneExpiredLocked(now time.Time) {
	for key, entry := range c.entries {
		if !now.Before(entry.expiresAt) {
			delete(c.entries, key)
		}
	}
}
