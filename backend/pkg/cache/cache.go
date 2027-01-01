/*
Copyright 2025 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package cache

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

// Cache is an interface for a cache
// that can be used to store and retrieve values.
type Cache[T any] interface {
	Set(ctx context.Context, key string, value T) error
	UpdateIf(ctx context.Context, key string, value T, matches func(T) bool) error
	SetWithTTL(ctx context.Context, key string, value T, ttl time.Duration) error
	Delete(ctx context.Context, key string) error
	Get(ctx context.Context, key string) (T, error)
	GetAll(ctx context.Context, selectFunc Matcher) (map[string]T, error)
	// GetAllIncludingExpired is like GetAll, but also returns the expired values that have not been
	// removed yet, so a caller accounting for memory sees everything the cache still holds.
	GetAllIncludingExpired(ctx context.Context) (map[string]T, error)
	UpdateTTL(ctx context.Context, key string, ttl time.Duration) error
	// DeleteExpired removes the expired values now, instead of at the next periodic cleanup.
	DeleteExpired()
	SetOnEvicted(f func(key string, value T))
	Close() error
}

// Matcher is a function that returns true if the key matches.
type Matcher func(key string) bool

var (
	ErrNotFound     = errors.New("key not found")
	cleanUpInterval = 10 * time.Second
)

type cacheValue[T any] struct {
	value     T
	expiresAt time.Time
}
type cache[T any] struct {
	store           map[string]cacheValue[T]
	lock            sync.RWMutex
	cleanUpInterval time.Duration
	onEvicted       func(key string, value T)
	stop            chan struct{}
}

// New creates a new cache.
func New[T any]() Cache[T] {
	cache := &cache[T]{
		store:           make(map[string]cacheValue[T]),
		cleanUpInterval: cleanUpInterval,
		stop:            make(chan struct{}),
	}

	go cache.cleanUp()

	return cache
}

// Set stores a value in the cache.
func (c *cache[T]) Set(ctx context.Context, key string, value T) error {
	return c.SetWithTTL(ctx, key, value, 0)
}

// UpdateIf replaces a live entry only if it still matches the caller's expected value.
func (c *cache[T]) UpdateIf(ctx context.Context, key string, value T, matches func(T) bool) error {
	c.lock.Lock()
	defer c.lock.Unlock()

	current, ok := c.store[key]
	if !ok || (!current.expiresAt.IsZero() && !current.expiresAt.After(time.Now())) {
		return ErrNotFound
	}

	if !matches(current.value) {
		return errors.New("cache entry changed")
	}

	current.value = value
	c.store[key] = current

	return nil
}

// SetWithTTL stores a value in the cache with a TTL.
func (c *cache[T]) SetWithTTL(ctx context.Context, key string, value T, ttl time.Duration) error {
	c.lock.Lock()
	defer c.lock.Unlock()

	expiresAt := time.Time{}
	if ttl != 0 {
		expiresAt = time.Now().Add(ttl)
	}

	c.store[key] = cacheValue[T]{
		value:     value,
		expiresAt: expiresAt,
	}

	return nil
}

// Delete removes a value from the cache.
func (c *cache[T]) Delete(ctx context.Context, key string) error {
	c.lock.Lock()
	defer c.lock.Unlock()

	delete(c.store, key)

	return nil
}

// Get retrieves a value from the cache.
func (c *cache[T]) Get(ctx context.Context, key string) (T, error) {
	c.lock.RLock()
	defer c.lock.RUnlock()

	value, ok := c.store[key]
	if !ok {
		return *new(T), ErrNotFound
	}

	if value.expiresAt.IsZero() || value.expiresAt.After(time.Now()) {
		return value.value, nil
	}

	return *new(T), ErrNotFound
}

// GetAll retrieves all values from the cache.
func (c *cache[T]) GetAll(ctx context.Context, selectFunc Matcher) (map[string]T, error) {
	c.lock.RLock()
	defer c.lock.RUnlock()

	values := make(map[string]T)

	for key, value := range c.store {
		if selectFunc != nil && !selectFunc(key) {
			continue
		}

		if (value.expiresAt.IsZero()) || (!value.expiresAt.IsZero() && value.expiresAt.After(time.Now())) {
			values[key] = value.value
		}
	}

	return values, nil
}

// GetAllIncludingExpired retrieves all values from the cache, including the expired ones that
// have not been removed yet.
func (c *cache[T]) GetAllIncludingExpired(ctx context.Context) (map[string]T, error) {
	c.lock.RLock()
	defer c.lock.RUnlock()

	values := make(map[string]T, len(c.store))

	for key, value := range c.store {
		values[key] = value.value
	}

	return values, nil
}

// cleanUp periodically removes expired values from the cache.
func (c *cache[T]) cleanUp() {
	ticker := time.NewTicker(c.cleanUpInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			c.DeleteExpired()
		case <-c.stop:
			return
		}
	}
}

// DeleteExpired removes the expired values from the cache and calls the eviction callback for each.
// Expired values are not returned by Get and GetAll, but they stay in memory until removed.
func (c *cache[T]) DeleteExpired() {
	var (
		evictedKeys   []string
		evictedValues []T
	)

	now := time.Now()

	c.lock.Lock()
	for key, value := range c.store {
		if !value.expiresAt.IsZero() && value.expiresAt.Before(now) {
			evictedKeys = append(evictedKeys, key)
			evictedValues = append(evictedValues, value.value)

			delete(c.store, key)
		}
	}

	// Copy the callback under lock to avoid data race
	callback := c.onEvicted
	c.lock.Unlock()

	if callback == nil {
		return
	}

	for i, key := range evictedKeys {
		func() {
			defer func() {
				if r := recover(); r != nil {
					logger.Log(logger.LevelError, nil, r, "cache: onEvicted callback panicked")
				}
			}()

			callback(key, evictedValues[i])
		}()
	}
}

// SetOnEvicted sets a callback function to be called when an item is evicted.
func (c *cache[T]) SetOnEvicted(f func(key string, value T)) {
	c.lock.Lock()
	defer c.lock.Unlock()

	c.onEvicted = f
}

// UpdateTTL updates the TTL of a value in the cache.
// It returns ErrNotFound if the key is missing or already expired, matching Get.
// A ttl of 0 clears the expiry, matching SetWithTTL.
func (c *cache[T]) UpdateTTL(ctx context.Context, key string, ttl time.Duration) error {
	c.lock.Lock()
	defer c.lock.Unlock()

	value, ok := c.store[key]
	if !ok {
		return ErrNotFound
	}

	// Expired entries stay in the map until cleanup; treat them as missing.
	if !value.expiresAt.IsZero() && !value.expiresAt.After(time.Now()) {
		return ErrNotFound
	}

	expiresAt := time.Time{}
	if ttl != 0 {
		expiresAt = time.Now().Add(ttl)
	}

	value.expiresAt = expiresAt
	c.store[key] = value

	return nil
}

// Close closes the cache and terminates the cleanup goroutine.
func (c *cache[T]) Close() error {
	c.lock.Lock()
	defer c.lock.Unlock()

	select {
	case <-c.stop:
		// already closed
	default:
		close(c.stop)
	}

	return nil
}
