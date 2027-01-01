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

package kubeconfig

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

// ContextChangeListener is a function that is called when contexts change.
type ContextChangeListener func()

// ContextStore is an interface for storing and retrieving contexts.
type ContextStore interface {
	AddContext(headlampContext *Context) error
	// AddContextsIfAbsent atomically adds all headlampContexts under their
	// store names, or none of them. It returns ErrContextExists when a name is
	// already stored or repeated in the batch.
	AddContextsIfAbsent(headlampContexts []*Context) error
	UpdateContextIfCurrent(expected, updated *Context) error
	// MoveContextIfCurrent atomically moves the context stored under oldName
	// to updated's store name, storing updated, only if oldName still holds
	// expected. It returns ErrContextExists when the new name is taken.
	MoveContextIfCurrent(oldName string, expected, updated *Context) error
	GetContexts() ([]*Context, error)
	GetContext(name string) (*Context, error)
	RemoveContext(name string) error
	AddContextWithKeyAndTTL(headlampContext *Context, key string, ttl time.Duration) error
	UpdateTTL(key string, ttl time.Duration) error
	AddListener(listener ContextChangeListener)
	// DiscoveryRootsChanged closes when a possible discovery root is added, replaced or removed.
	DiscoveryRootsChanged() <-chan struct{}
	GetContextKeys() ([]string, error)
	// ReplaceContext stores newContext under name, or removes the context stored
	// under name if newContext is nil, but only if the context stored under name
	// is still old, or there is none if old is nil. It reports whether it did.
	ReplaceContext(name string, old, newContext *Context) (bool, error)
}

// ErrContextExists reports that an atomic context insertion found an existing
// context with the requested public name.
var ErrContextExists = errors.New("context already exists")

// contextStore is the cache-backed ContextStore used by Headlamp.
type contextStore struct {
	cache     cache.Cache[*Context]
	listeners []ContextChangeListener
	mu        sync.RWMutex
	// writeMu serializes changes to the stored contexts, so that ReplaceContext
	// checks and multi-key changes remain atomic to readers.
	writeMu      sync.RWMutex
	rootNames    map[string]struct{}
	rootsChanged chan struct{}
}

// NewContextStore creates a new ContextStore.
func NewContextStore() ContextStore {
	c := cache.New[*Context]()

	cs := &contextStore{
		cache:     c,
		rootNames: make(map[string]struct{}),
	}

	c.SetOnEvicted(func(key string, _ *Context) {
		cs.writeMu.Lock()
		// Eviction callbacks run after the cache releases its lock. Leave a
		// replacement that was stored under the same key to its own notification.
		if _, err := c.Get(context.Background(), key); errors.Is(err, cache.ErrNotFound) {
			cs.recordDiscoveryRoot(key, nil)
		}
		cs.writeMu.Unlock()

		cs.notifyListeners()
	})

	return cs
}

func (c *contextStore) AddListener(listener ContextChangeListener) {
	if listener == nil {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	c.listeners = append(c.listeners, listener)
}

func (c *contextStore) DiscoveryRootsChanged() <-chan struct{} {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if c.rootsChanged == nil {
		c.rootsChanged = make(chan struct{})
	}

	return c.rootsChanged
}

// recordDiscoveryRoot runs under writeMu after a successful mutation. Remember
// eligible keys so an overwrite or removal notifies even if Get can no longer
// return the old context (for example, after its TTL elapsed).
func (c *contextStore) recordDiscoveryRoot(key string, current *Context) {
	if current.IsDiscoveryRoot() {
		c.rootNames[key] = struct{}{}
	} else if _, wasRoot := c.rootNames[key]; wasRoot {
		delete(c.rootNames, key)
	} else {
		return
	}

	if c.rootsChanged != nil {
		close(c.rootsChanged)
		c.rootsChanged = nil
	}
}

func (c *contextStore) notifyListeners() {
	c.mu.RLock()
	listeners := make([]ContextChangeListener, len(c.listeners))
	copy(listeners, c.listeners)
	c.mu.RUnlock()

	for _, listener := range listeners {
		func() {
			defer func() {
				if r := recover(); r != nil {
					logger.Log(logger.LevelError, nil, r, "contextStore: ContextChangeListener panicked")
				}
			}()

			listener()
		}()
	}
}

// AddContext adds a context to the store.
func (c *contextStore) AddContext(headlampContext *Context) error {
	name, err := storeName(headlampContext)
	if err != nil {
		return err
	}

	return c.AddContextWithKeyAndTTL(headlampContext, name, 0)
}

// AddContextsIfAbsent atomically adds a batch without replacing any existing
// context. It is used at trust boundaries where a Get-then-Set sequence could
// let a later caller replace a protected or differently owned connection.
func (c *contextStore) AddContextsIfAbsent(headlampContexts []*Context) error {
	names := make([]string, len(headlampContexts))
	seen := make(map[string]struct{}, len(headlampContexts))

	for i, headlampContext := range headlampContexts {
		name, err := storeName(headlampContext)
		if err != nil {
			return err
		}

		if _, exists := seen[name]; exists {
			return fmt.Errorf("%w: %s", ErrContextExists, name)
		}

		seen[name] = struct{}{}
		names[i] = name
	}

	err := func() error {
		c.writeMu.Lock()
		defer c.writeMu.Unlock()

		for _, name := range names {
			_, err := c.cache.Get(context.Background(), name)
			switch {
			case err == nil:
				return fmt.Errorf("%w: %s", ErrContextExists, name)
			case !errors.Is(err, cache.ErrNotFound):
				return err
			}
		}

		for i, headlampContext := range headlampContexts {
			headlampContext.Name = names[i]
			if err := c.cache.Set(context.Background(), names[i], headlampContext); err != nil {
				return err
			}

			c.recordDiscoveryRoot(names[i], headlampContext)
		}

		return nil
	}()
	if err != nil {
		return err
	}

	c.notifyListeners()

	return nil
}

// storeName returns the name AddContext stores the context under: the custom
// name set in its headlamp_info extension, if any, or else its name.
func storeName(headlampContext *Context) (string, error) {
	name := headlampContext.Name

	if headlampContext.KubeContext != nil && headlampContext.KubeContext.Extensions["headlamp_info"] != nil {
		info := headlampContext.KubeContext.Extensions["headlamp_info"]
		// Convert the runtime.Unknown object to a byte slice
		unknownBytes, err := json.Marshal(info)
		if err != nil {
			return "", err
		}

		// Now, decode the byte slice into your desired struct
		var customObj CustomObject

		err = json.Unmarshal(unknownBytes, &customObj)
		if err != nil {
			return "", err
		}

		// If the custom name is set, use it as the context name. A name that
		// is not a single path segment cannot be addressed by the cluster
		// routes, so fall back to the context name.
		if customObj.CustomName != "" && ValidateCustomClusterName(customObj.CustomName) == nil {
			name = customObj.CustomName
		}
	}

	return name, nil
}

// ErrInvalidClusterName marks custom cluster names that are not a single
// path segment.
var ErrInvalidClusterName = errors.New("invalid cluster name")

// ValidateCustomClusterName rejects custom cluster names that are not a
// single URL path segment. Cluster API routes address clusters by name in
// one path segment, so a name containing a separator (or "." / "..") would
// make the cluster unreachable through those routes.
func ValidateCustomClusterName(name string) error {
	if name == "" {
		return nil
	}
	if name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
		return fmt.Errorf("%w: %q: must not contain path separators", ErrInvalidClusterName, name)
	}
	return nil
}

// EffectiveContextName returns the public store name, including a configured
// headlamp_info.customName, without modifying the context.
func EffectiveContextName(context *Context) (string, error) {
	return storeName(context)
}

// UpdateContextIfCurrent cannot recreate an entry removed or replaced during a save.
func (c *contextStore) UpdateContextIfCurrent(expected, updated *Context) error {
	c.writeMu.Lock()

	err := c.cache.UpdateIf(context.Background(), expected.Name, updated, func(current *Context) bool {
		return current == expected
	})
	if err == nil {
		c.recordDiscoveryRoot(expected.Name, updated)
	}
	c.writeMu.Unlock()

	if err == nil {
		c.notifyListeners()
	}

	return err
}

// MoveContextIfCurrent atomically moves a context only if its old value is
// current and the destination name is absent.
func (c *contextStore) MoveContextIfCurrent(
	oldName string, expected, updated *Context,
) error {
	newName, err := storeName(updated)
	if err != nil {
		return err
	}

	if oldName == newName {
		updated.Name = newName

		return c.UpdateContextIfCurrent(expected, updated)
	}

	err = func() error {
		c.writeMu.Lock()
		defer c.writeMu.Unlock()

		current, err := c.cache.Get(context.Background(), oldName)
		if err != nil {
			return err
		}

		if current != expected {
			return fmt.Errorf("context %q changed during move", oldName)
		}

		_, err = c.cache.Get(context.Background(), newName)
		switch {
		case err == nil:
			return fmt.Errorf("%w: %s", ErrContextExists, newName)
		case !errors.Is(err, cache.ErrNotFound):
			return err
		}

		updated.Name = newName
		if err := c.cache.Set(context.Background(), newName, updated); err != nil {
			return err
		}

		if err := c.cache.Delete(context.Background(), oldName); err != nil {
			_ = c.cache.Delete(context.Background(), newName)
			return err
		}

		c.recordDiscoveryRoot(oldName, nil)
		c.recordDiscoveryRoot(newName, updated)

		return nil
	}()
	if err != nil {
		return err
	}

	c.notifyListeners()

	return nil
}

// GetContexts returns all contexts in the store.
func (c *contextStore) GetContexts() ([]*Context, error) {
	c.writeMu.RLock()
	defer c.writeMu.RUnlock()

	contexts := []*Context{}

	contextMap, err := c.cache.GetAll(context.Background(), nil)
	if err != nil {
		return nil, err
	}

	keys := make([]string, 0, len(contextMap))
	for key := range contextMap {
		keys = append(keys, key)
	}

	slices.Sort(keys)

	for _, key := range keys {
		contexts = append(contexts, contextMap[key])
	}

	return contexts, nil
}

// GetContextKeys returns all context keys in the store.
func (c *contextStore) GetContextKeys() ([]string, error) {
	c.writeMu.RLock()
	defer c.writeMu.RUnlock()

	var keys []string

	contextMap, err := c.cache.GetAll(context.Background(), nil)
	if err != nil {
		return nil, err
	}

	for key := range contextMap {
		keys = append(keys, key)
	}

	slices.Sort(keys)

	return keys, nil
}

// GetContext returns a context from the store.
func (c *contextStore) GetContext(name string) (*Context, error) {
	c.writeMu.RLock()
	defer c.writeMu.RUnlock()

	context, err := c.cache.Get(context.Background(), name)
	if err != nil {
		return nil, err
	}

	return context, nil
}

// RemoveContext removes a context from the store.
func (c *contextStore) RemoveContext(name string) error {
	c.writeMu.Lock()

	err := c.cache.Delete(context.Background(), name)
	if err == nil {
		c.recordDiscoveryRoot(name, nil)
	}
	c.writeMu.Unlock()

	if err == nil {
		c.notifyListeners()
	}

	return err
}

// AddContextWithKeyAndTTL adds a context to the store with a ttl.
func (c *contextStore) AddContextWithKeyAndTTL(headlampContext *Context, key string, ttl time.Duration) error {
	// Keep the stored context identifier consistent with the cache key.
	headlampContext.Name = key

	c.writeMu.Lock()

	err := c.cache.SetWithTTL(context.Background(), key, headlampContext, ttl)
	if err == nil {
		c.recordDiscoveryRoot(key, headlampContext)
	}
	c.writeMu.Unlock()

	if err == nil {
		c.notifyListeners()
	}

	return err
}

// ReplaceContext stores newContext under name, or removes the context stored
// under name if newContext is nil, but only if the context stored under name is
// still old, or there is none if old is nil. It reports whether it did.
func (c *contextStore) ReplaceContext(name string, old, newContext *Context) (bool, error) {
	c.writeMu.Lock()

	current, err := c.cache.Get(context.Background(), name)
	if errors.Is(err, cache.ErrNotFound) {
		current, err = nil, nil
	}

	if err == nil && current != old {
		c.writeMu.Unlock()

		return false, nil
	}

	if err == nil {
		if newContext == nil {
			err = c.cache.Delete(context.Background(), name)
		} else {
			// Keep the stored context identifier consistent with the cache key.
			newContext.Name = name
			err = c.cache.Set(context.Background(), name, newContext)
		}
	}

	if err == nil {
		c.recordDiscoveryRoot(name, newContext)
	}
	c.writeMu.Unlock()

	if err != nil {
		return false, err
	}

	c.notifyListeners()

	return true, nil
}

// UpdateTTL updates the ttl of a context.
func (c *contextStore) UpdateTTL(key string, ttl time.Duration) error {
	c.writeMu.RLock()
	defer c.writeMu.RUnlock()

	return c.cache.UpdateTTL(context.Background(), key, ttl)
}
