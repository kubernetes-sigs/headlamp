// Copyright 2025 The Kubernetes Authors.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Package k8cache provides caching utilities for Kubernetes API responses.
// It includes middleware for intercepting cluster API requests, generating
// unique cache keys, storing and retrieving responses, and invalidating
// entries when resources change. The package aims to reduce redundant
// API calls, improve performance, and handle authorization gracefully
// while maintaining consistency across multiple Kubernetes contexts.
package k8cache

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
)

const (
	responseTTL      = 10 * time.Minute
	minWatchDuration = time.Second
)

// resourceScope identifies the objects that one shared watch covers: a resource within a
// connection, narrowed by namespace and selectors.
type resourceScope struct {
	Context                   string
	Resource                  schema.GroupVersionResource
	Namespace, Labels, Fields string
}

// CacheObserver receives successful writes and watch-driven invalidations.
// It must be safe for concurrent use by the shared watch and request handlers.
type CacheObserver interface {
	RecordCacheStore(context.Context)
	RecordCacheInvalidation(context.Context)
}

// resourceWatcher is the shared watch of one scope. It invalidates the cached responses
// of the scope when an object changes or the watch is interrupted.
type resourceWatcher struct {
	scope               resourceScope
	cache               cache.Cache[string]
	observer            CacheObserver
	cancel              context.CancelFunc
	done                chan struct{}
	generation          uint64
	ready, failed       bool
	resuming            bool
	lastUsed            time.Time
	credential          [32]byte
	idleTimer           *time.Timer
	lastResourceVersion string
}

var (
	watcherMu        sync.Mutex
	resourceWatchers = map[resourceScope]*resourceWatcher{}
	cacheGeneration  uint64
)

// CacheRead binds an in-flight GET to the generation of its shared watch.
// An event, disconnect or replacement invalidates both hits and late fills.
type CacheRead struct {
	watcher    *resourceWatcher
	key        string
	generation uint64
}

// scopeForKey derives the watch scope of a cache key. It reports false for a key that
// does not address a resource collection or object, such as one for a subresource.
func scopeForKey(key string) (resourceScope, bool) {
	parsed, ok := parseCacheKey(key)
	if !ok {
		return resourceScope{}, false
	}

	request, ok := parseAPIResourceRequest(parsed.Path)
	if !ok || request.subresource != "" {
		return resourceScope{}, false
	}

	query, err := url.ParseQuery(parsed.Query)
	if err != nil {
		return resourceScope{}, false
	}

	selector, err := fields.ParseSelector(query.Get("fieldSelector"))
	if err != nil {
		return resourceScope{}, false
	}

	if request.name != "" {
		selector = fields.AndSelectors(selector, fields.OneTermEqualSelector("metadata.name", request.name))
	}

	return resourceScope{
		Context:   parsed.Context,
		Resource:  schema.GroupVersionResource{Group: request.group, Version: request.version, Resource: request.resource},
		Namespace: request.namespace, Labels: query.Get("labelSelector"), Fields: selector.String(),
	}, true
}

// BeginCacheRead shares a watch by resource scope, never by requesting user.
// The registered credential watches where possible; credential-free contexts
// borrow the requesting token without copying it into the context store.
func BeginCacheRead(
	c cache.Cache[string],
	key string,
	k *kubeconfig.Context,
	token string,
	authCache *ClientsetCache,
) *CacheRead {
	return BeginCacheReadWithObserver(c, key, k, token, authCache, nil)
}

// BeginCacheReadWithObserver attaches an observer when creating a shared watch.
func BeginCacheReadWithObserver(
	c cache.Cache[string], key string, k *kubeconfig.Context, token string, authCache *ClientsetCache,
	observer CacheObserver,
) *CacheRead {
	if authCache == nil {
		return nil
	}

	scope, ok := scopeForKey(key)
	if !ok {
		return nil
	}

	config, err := watcherConfig(k, token)
	if err != nil {
		return nil
	}

	credential := sha256.Sum256([]byte(config.BearerToken))

	watcherMu.Lock()
	defer watcherMu.Unlock()

	if authCache.IsPrefixBlocked(scope.Context) {
		return nil
	}

	current := resourceWatchers[scope]
	if current != nil && current.failed && current.credential != credential {
		retireLocked(current)

		current = nil
	}

	if current == nil {
		ctx, cancel := context.WithCancel(context.Background())
		current = &resourceWatcher{
			scope: scope, cache: c, observer: observer, cancel: cancel, done: make(chan struct{}),
			lastUsed: time.Now(), credential: credential,
		}

		resourceWatchers[scope] = current

		current.idleTimer = time.AfterFunc(responseTTL, func() { current.stopIfIdle(time.Now()) })
		go current.run(ctx, config)
	}

	current.lastUsed = time.Now()
	current.idleTimer.Reset(responseTTL)

	return &CacheRead{watcher: current, key: key, generation: current.generation}
}

// watcherConfig returns the client config for a shared watch. It keeps the credential
// stored in the context when there is one, and uses the requesting user's token otherwise.
func watcherConfig(k *kubeconfig.Context, token string) (*rest.Config, error) {
	if k == nil {
		return nil, errors.New("cache context is required")
	}

	config, err := k.Copy().RESTConfig()
	if err != nil {
		return nil, err
	}

	stored := config.BearerToken != "" || config.BearerTokenFile != "" || config.Username != "" ||
		config.ExecProvider != nil || config.CertFile != "" || len(config.CertData) != 0 ||
		(config.AuthProvider != nil && (config.AuthProvider.Name != "oidc" ||
			config.AuthProvider.Config["id-token"] != "" || config.AuthProvider.Config["refresh-token"] != ""))
	if !stored {
		if token == "" && k.RequiresUserAuthentication() {
			return nil, errors.New("no credential for cache invalidation")
		}

		config.AuthProvider = nil
		config.BearerToken = token
	}

	return config, nil
}

// validLocked reports whether r still belongs to the registered watch, and that watch is
// synchronized and on the same generation. The caller holds watcherMu.
func (r *CacheRead) validLocked() bool {
	return r != nil && resourceWatchers[r.watcher.scope] == r.watcher &&
		r.watcher.ready && r.generation == r.watcher.generation
}

// Ready reports whether a GET can safely participate in the shared cache.
func (r *CacheRead) Ready() bool {
	watcherMu.Lock()
	defer watcherMu.Unlock()

	return r.validLocked()
}

// Load serves a hit only while the same synchronized watch remains active.
func (r *CacheRead) Load(w http.ResponseWriter, request *http.Request) (bool, error) {
	watcherMu.Lock()
	if !r.validLocked() {
		watcherMu.Unlock()
		return false, nil
	}

	encoded, err := r.watcher.cache.Get(request.Context(), r.key)
	watcherMu.Unlock()

	if err != nil {
		return false, nil
	}

	var data CachedResponseData
	if err := json.Unmarshal([]byte(encoded), &data); err != nil {
		return false, err
	}

	if data.Generation != r.generation {
		return false, nil
	}

	SetHeader(data, w)
	_, err = io.WriteString(w, data.Body)

	return true, err
}

// Store cannot repopulate a generation invalidated while the GET was running.
func (r *CacheRead) Store(response *ResponseCapture) error {
	// Skip encoding a response whose watch was already invalidated; the check is repeated under the lock.
	if !r.Ready() {
		return nil
	}

	encoded, err := encodeResponse(response, r.generation)
	if err != nil || encoded == "" {
		return err
	}

	watcherMu.Lock()
	if !r.validLocked() {
		watcherMu.Unlock()
		return nil
	}

	ctx := context.Background()
	err = r.watcher.cache.SetWithTTL(ctx, r.key, encoded, responseTTL)
	watcherMu.Unlock()

	if err == nil && r.watcher.observer != nil {
		r.watcher.observer.RecordCacheStore(ctx)
	}

	return err
}

// run keeps the watch going until ctx is cancelled or the watcher is replaced, retrying
// with a backoff of up to thirty seconds. Clean stream closes resume from the last
// observed resourceVersion without invalidating cached responses; errors invalidate the
// scope, back off, and re-list.
func (w *resourceWatcher) run(ctx context.Context, config *rest.Config) {
	defer close(w.done)
	defer func() {
		watcherMu.Lock()
		defer watcherMu.Unlock()

		w.idleTimer.Stop()

		if resourceWatchers[w.scope] == w {
			retireLocked(w)
		}
	}()

	client, err := metadata.NewForConfig(config)
	if err != nil {
		return
	}

	delay := time.Second
	shortEmptyCloses := 0

	for ctx.Err() == nil {
		start := time.Now()
		receivedEvent, err := w.watch(ctx, client)

		watcherMu.Lock()
		if resourceWatchers[w.scope] != w {
			watcherMu.Unlock()
			return
		}

		if err == nil && ctx.Err() == nil && w.lastResourceVersion != "" {
			w.ready = false
			w.resuming = true
			watcherMu.Unlock()

			if receivedEvent || time.Since(start) >= minWatchDuration {
				shortEmptyCloses = 0
				delay = time.Second

				continue
			}

			shortEmptyCloses++
			if shortEmptyCloses < 2 {
				continue
			}

			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}

			delay = min(delay*2, 30*time.Second)

			continue
		}

		if w.ready {
			delay = time.Second
		}

		shortEmptyCloses = 0
		w.lastResourceVersion = ""
		invalidateWatchLocked(w)
		w.failed = true
		watcherMu.Unlock()

		if ctx.Err() != nil {
			return
		}

		if err != nil {
			logger.Log(logger.LevelInfo, nil, nil, "cache invalidation watch unavailable; forwarding resource requests")
		}

		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}

		delay = min(delay*2, 30*time.Second)
	}
}

// watch lists the scope when no resourceVersion is cached, then watches it until the
// stream ends. It reports whether any valid watch event was received before returning.
func (w *resourceWatcher) watch(ctx context.Context, client metadata.Interface) (bool, error) {
	resource := client.Resource(w.scope.Resource).Namespace(w.scope.Namespace)
	options := metav1.ListOptions{LabelSelector: w.scope.Labels, FieldSelector: w.scope.Fields}

	if w.lastResourceVersion == "" {
		// The list only supplies the snapshot resourceVersion to start watching from.
		options.Limit = 1
		listCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		list, err := resource.List(listCtx, options)

		cancel()

		if err != nil {
			return false, err
		}

		if list.GetResourceVersion() == "" {
			return false, errors.New("resource list has no resourceVersion")
		}

		w.lastResourceVersion = list.GetResourceVersion()
	}

	options.Limit = 0
	options.ResourceVersion = w.lastResourceVersion
	options.AllowWatchBookmarks = true
	timeout := int64(300)
	options.TimeoutSeconds = &timeout

	stream, err := resource.Watch(ctx, options)
	if err != nil {
		return false, err
	}
	defer stream.Stop()

	watcherMu.Lock()
	if resourceWatchers[w.scope] != w || ctx.Err() != nil {
		watcherMu.Unlock()
		return false, ctx.Err()
	}

	if !w.resuming {
		w.fenceLocked()
	}

	w.ready, w.resuming, w.failed = true, false, false
	watcherMu.Unlock()

	return w.consumeStream(ctx, stream)
}

// consume invalidates the cached responses affected by each changed object until the
// stream closes or fails, or ctx is cancelled.
func (w *resourceWatcher) consume(ctx context.Context, stream watch.Interface) error {
	_, err := w.consumeStream(ctx, stream)
	return err
}

func (w *resourceWatcher) consumeStream(ctx context.Context, stream watch.Interface) (bool, error) {
	receivedEvent := false

	for {
		select {
		case <-ctx.Done():
			return receivedEvent, ctx.Err()
		case event, open := <-stream.ResultChan():
			if !open {
				return receivedEvent, nil
			}

			seen, err := w.handleEvent(ctx, event)
			if seen {
				receivedEvent = true
			}

			if err != nil {
				return receivedEvent, err
			}
		}
	}
}

func (w *resourceWatcher) handleEvent(ctx context.Context, event watch.Event) (bool, error) {
	switch event.Type {
	case watch.Bookmark:
		object, err := meta.Accessor(event.Object)
		if err != nil {
			return false, nil
		}

		if rv := object.GetResourceVersion(); rv != "" {
			w.lastResourceVersion = rv
		}

		return true, nil
	case watch.Added, watch.Modified, watch.Deleted:
		object, err := meta.Accessor(event.Object)
		if err != nil {
			return false, err
		}

		if rv := object.GetResourceVersion(); rv != "" {
			w.lastResourceVersion = rv
		}

		matched := invalidateCacheKeysForResourceEvent(
			w.scope.Resource, object.GetNamespace(), object.GetName(), w.scope.Context, w.cache,
		)
		if matched && w.observer != nil {
			w.observer.RecordCacheInvalidation(ctx)
		}

		return true, nil
	case watch.Error:
		if status, ok := event.Object.(*metav1.Status); ok {
			return false, fmt.Errorf("resource watch failed: %w", apierrors.FromObject(status))
		}

		return false, errors.New("resource watch failed")
	default:
		return false, errors.New("unexpected resource watch event")
	}
}

// stopIfIdle retires the watcher if no request has used it for responseTTL, and reports
// whether it did.
func (w *resourceWatcher) stopIfIdle(now time.Time) bool {
	watcherMu.Lock()
	defer watcherMu.Unlock()

	if resourceWatchers[w.scope] != w || now.Sub(w.lastUsed) < responseTTL {
		return false
	}

	retireLocked(w)

	return true
}

// fenceLocked moves w to a fresh generation, so earlier hits and in-flight fills are rejected.
func (w *resourceWatcher) fenceLocked() {
	cacheGeneration++
	w.generation = cacheGeneration
}

// retireLocked stops w and removes it from the registry together with its cached responses.
func retireLocked(w *resourceWatcher) {
	invalidateWatchLocked(w)
	w.cancel()
	delete(resourceWatchers, w.scope)
}

// invalidateWatchLocked marks w as not ready, rejects the reads of its earlier generations
// and purges the responses stored for its scope. The caller holds watcherMu.
func invalidateWatchLocked(w *resourceWatcher) {
	wasActive := w.ready || w.resuming
	w.ready = false
	w.resuming = false
	w.fenceLocked()

	// Responses are stored only while the watch is ready (and preserved while resuming),
	// so a watcher that never synchronized (or already failed) has nothing to purge.
	if wasActive {
		purgeMatching(w.cache, func(key string) bool { scope, ok := scopeForKey(key); return ok && scope == w.scope })
	}
}

// purgeMatching reports whether Delete succeeded for a key in the live snapshot.
// Concurrent events can match the same key before either calls Delete.
func purgeMatching(c cache.Cache[string], matches func(string) bool) bool {
	if c == nil {
		return false
	}

	entries, err := c.GetAll(context.Background(), matches)
	if err != nil {
		return false
	}

	matched := false

	for key := range entries {
		if err := c.Delete(context.Background(), key); err == nil {
			matched = true
		}
	}

	return matched
}

func invalidateCacheKeysForResourceEvent(
	gvr schema.GroupVersionResource, namespace, name, contextKey string, c cache.Cache[string],
) bool {
	watcherMu.Lock()

	for scope, w := range resourceWatchers {
		if scope.Context == contextKey && scope.Resource.Group == gvr.Group && scope.Resource.Resource == gvr.Resource &&
			(namespace == "" || scope.Namespace == "" || scope.Namespace == namespace) {
			w.fenceLocked()
		}
	}

	watcherMu.Unlock()

	// Fenced entries are already unreachable (Load rejects other generations), so
	// the key scan only reclaims memory and does not need to block other requests.
	return purgeMatching(c, func(key string) bool {
		parsed, ok := parseCacheKey(key)
		if !ok || parsed.Context != contextKey {
			return false
		}

		request, ok := parseAPIResourceRequest(parsed.Path)

		return ok && request.group == gvr.Group && request.resource == gvr.Resource &&
			(namespace == "" || request.namespace == "" || request.namespace == namespace) &&
			(name == "" || request.name == "" || request.name == name)
	})
}

// SyncWatchers removes every scope and authorization client for obsolete connections.
func SyncWatchers(c cache.Cache[string], authCache *ClientsetCache, activeContexts []string) {
	watcherMu.Lock()
	defer watcherMu.Unlock()

	authCache.ClearBlockedClientsetPrefixesForActiveContexts(activeContexts)

	active := make(map[string]bool, len(activeContexts))
	for _, key := range activeContexts {
		active[key] = true
	}

	obsolete := collectCachedContextKeys(c, authCache)

	for scope, w := range resourceWatchers {
		if !active[scope.Context] {
			retireLocked(w)

			obsolete[scope.Context] = struct{}{}
		}
	}

	for key := range obsolete {
		if !active[key] {
			cleanupRemovedContext(c, authCache, key)
		}
	}
}

// InvalidatesCache reports whether r is an API resource mutation that must fence
// cached responses. Subresource writes qualify even though their own responses
// are not cacheable because they can change the parent resource.
func InvalidatesCache(r *http.Request) bool {
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return false
	}

	_, ok := requestedResource(r.URL)

	return ok && IsAuthBypassURL(r.URL.Path)
}

// HandleNonGETCacheInvalidation forwards a mutation exactly once, invalidating
// every affected response variant without issuing a synthetic GET.
func HandleNonGETCacheInvalidation(
	c cache.Cache[string], w http.ResponseWriter, r *http.Request, next http.Handler, contextKey string,
) error {
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return nil
	}

	if !InvalidatesCache(r) {
		next.ServeHTTP(w, r)

		return ErrHandled
	}

	resource, ok := requestedResource(r.URL)
	if !ok {
		next.ServeHTTP(w, r)
		return ErrHandled
	}

	invalidate := func() {
		gvr := schema.GroupVersionResource{Group: resource.group, Version: resource.version, Resource: resource.resource}
		invalidateCacheKeysForResourceEvent(gvr, resource.namespace, "", contextKey, c)
	}
	invalidate()
	next.ServeHTTP(w, r)
	invalidate()

	return ErrHandled
}

// ErrHandled indicates that the request was forwarded already.
var ErrHandled = errors.New("handled by invalidation")

// SkipWebSocket passes streaming upgrades directly to Kubernetes.
func SkipWebSocket(r *http.Request, next http.Handler, w http.ResponseWriter) bool {
	if strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") {
		next.ServeHTTP(w, r)
		return true
	}

	return false
}
