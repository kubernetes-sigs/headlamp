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
	"container/list"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/apimachinery/pkg/fields"
	utilnet "k8s.io/apimachinery/pkg/util/net"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// clientsetTTL is how long an idle clientset stays in the cache before
// it becomes eligible for eviction.
const clientsetTTL = 10 * time.Minute

const unknownVerb = "unknown"

var errClientsetConnectionReset = errors.New("clientset connection was reset")

// janitorInterval is how often the background goroutine sweeps the
// cache for expired entries.
const janitorInterval = 5 * time.Minute

const numShards = 32

const (
	DefaultMaxClientsets = 256
	ssarTTL              = 30 * time.Second
	ssarRequestTimeout   = 30 * time.Second
	ssarCacheMaxEntries  = 1024
	ssarMaxInFlight      = 64
)

var errSSARWorkersAtCapacity = errors.New("SSAR worker capacity reached")

type CachedClientSet struct {
	clientset      *kubernetes.Clientset
	lastUsed       time.Time
	accessSequence uint64
	context        *kubeconfig.Context
	cacheKey       string
	orderElement   *list.Element
}

type inFlightEntry struct {
	waitCh chan struct{}
	cs     *kubernetes.Clientset
	err    error
	// The context pointer identifies a particular credential reload, even when
	// the serialized connection settings are unchanged.
	context *kubeconfig.Context
	// cachePrevented preserves a removal barrier observed at registration even if
	// the barrier expires before clientset creation completes.
	cachePrevented bool
}

type blockedPrefixEntry struct {
	blockedAt time.Time
}

func closeClientsetIdleConnections(clientset *kubernetes.Clientset) {
	restClient, ok := clientset.CoreV1().RESTClient().(*rest.RESTClient)
	if !ok || restClient.Client == nil {
		return
	}

	restClient.Client.CloseIdleConnections()
	kubeconfig.CloseIdleConnections(restClient.Client.Transport)
	utilnet.CloseIdleConnectionsFor(restClient.Client.Transport)
}

type clientsetTokenGenerationEntry struct {
	generation uint64
	lastUsed   time.Time
}

type ssarCacheEntry struct {
	allowed      bool
	expiresAt    time.Time
	orderElement *list.Element
}

type ssarInFlightEntry struct {
	waitCh       chan struct{}
	allowed      bool
	err          error
	completed    bool
	workerActive bool
	cacheResult  bool
	cancel       context.CancelFunc
}

type clientsetCacheShard struct {
	mu          sync.Mutex
	clientsets  map[string]*CachedClientSet
	inFlight    map[string]*inFlightEntry
	accessOrder *list.List
}

// ClientsetCreatorFunc creates a Kubernetes clientset for a given context and token.
type ClientsetCreatorFunc func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error)

// ClientsetCacheOption configures a ClientsetCache.
type ClientsetCacheOption func(*ClientsetCache)

// ClientsetCache is an instance-owned, sharded authorization clientset cache.
// It stores authenticated Kubernetes clientsets, coordinates in-flight creation de-duplication,
// tracks blocked prefixes during context removal, and manages an explicit janitor lifecycle.
type ClientsetCache struct {
	shards           [numShards]clientsetCacheShard
	ttl              time.Duration
	janitorInterval  time.Duration
	creator          ClientsetCreatorFunc
	inFlightWaitHook func()
	janitorLoopHook  func()
	janitorStopHook  func()
	janitorStartHook func()
	pruneShardHook   func(int)
	registrationHook func()
	beforeFinishHook func(string)

	blockedMu                  sync.RWMutex
	blockedClientsetPrefixes   map[string]blockedPrefixEntry
	retiredClientsetPrefixes   map[string]blockedPrefixEntry
	retiredConnectionRevisions map[string]blockedPrefixEntry
	generationMu               sync.Mutex
	tokenGenerations           map[string]clientsetTokenGenerationEntry
	generation                 uint64
	registrationMu             sync.RWMutex
	capacityMu                 sync.Mutex
	accessSequence             atomic.Uint64
	cachedCount                atomic.Int64
	maxClientsets              atomic.Int64
	ssarMu                     sync.RWMutex
	ssarCache                  map[string]*ssarCacheEntry
	ssarCacheOrder             *list.List
	ssarInFlight               map[string]*ssarInFlightEntry
	ssarWorkerCount            int

	janitorMu      sync.Mutex
	janitorRunning bool
	stopCh         chan struct{}
	janitorDone    chan struct{}
	janitorWg      sync.WaitGroup
}

func getMaxClientsetsLimit() int {
	if limitStr := os.Getenv("HEADLAMP_MAX_CLIENTSETS"); limitStr != "" {
		if limit, err := strconv.Atoi(limitStr); err == nil && limit > 0 {
			return limit
		}
	}

	return DefaultMaxClientsets
}

// MaxClientsets reports the process configuration used by newly constructed caches.
func MaxClientsets() int {
	return getMaxClientsetsLimit()
}

func (c *ClientsetCache) SetMaxClientsets(limit int) error {
	if limit <= 0 {
		return fmt.Errorf("maximum clientsets must be greater than zero")
	}

	c.maxClientsets.Store(int64(limit))
	c.capacityMu.Lock()
	keys := c.evictLeastRecentlyUsedLocked(limit + 1)
	c.capacityMu.Unlock()
	logClientsetEvictions("capacity configuration", keys)

	return nil
}

func (c *ClientsetCache) maxClientsetsLimit() int {
	if limit := c.maxClientsets.Load(); limit > 0 {
		return int(limit)
	}

	return DefaultMaxClientsets
}

func (c *ClientsetCache) MaxClientsetsForTesting() int {
	return c.maxClientsetsLimit()
}

func redactClientsetCacheKey(cacheKey string) string {
	if i := strings.LastIndex(cacheKey, "\x00"); i >= 0 {
		return redactContextKey(cacheKey[:i]) + "\x00[redacted]"
	}

	return redactContextKey(cacheKey)
}

func (c *ClientsetCache) evictLeastRecentlyUsedLocked(maxLimit int) []string {
	return c.evictLeastRecentlyUsedLockedWithShard(maxLimit, nil)
}

type clientsetEvictionCandidate struct {
	shard          int
	key            string
	accessSequence uint64
	found          bool
}

func lockClientsetShardUnlessHeld(shard, heldShard *clientsetCacheShard) {
	if shard != heldShard {
		shard.mu.Lock()
	}
}

func unlockClientsetShardUnlessHeld(shard, heldShard *clientsetCacheShard) {
	if shard != heldShard {
		shard.mu.Unlock()
	}
}

func (c *ClientsetCache) oldestEvictionCandidateLocked(
	heldShard *clientsetCacheShard,
) (clientsetEvictionCandidate, int) {
	candidate := clientsetEvictionCandidate{}
	total := 0

	for i := range c.shards {
		shard := &c.shards[i]
		lockClientsetShardUnlessHeld(shard, heldShard)

		total += len(shard.clientsets)

		for element := shard.accessOrder.Back(); element != nil; element = element.Prev() {
			cached, ok := element.Value.(*CachedClientSet)
			if !ok {
				unlockClientsetShardUnlessHeld(shard, heldShard)

				return candidate, total
			}

			if _, inFlight := shard.inFlight[cached.cacheKey]; inFlight {
				continue
			}

			if !candidate.found || cached.accessSequence < candidate.accessSequence {
				candidate = clientsetEvictionCandidate{
					shard:          i,
					key:            cached.cacheKey,
					accessSequence: cached.accessSequence,
					found:          true,
				}
			}

			break
		}

		unlockClientsetShardUnlessHeld(shard, heldShard)
	}

	return candidate, total
}

func (c *ClientsetCache) deleteEvictionCandidateLocked(
	candidate clientsetEvictionCandidate,
	heldShard *clientsetCacheShard,
) bool {
	shard := &c.shards[candidate.shard]
	lockClientsetShardUnlessHeld(shard, heldShard)

	current, found := shard.clientsets[candidate.key]

	deleted := found && current.accessSequence == candidate.accessSequence
	if deleted {
		shard.deleteClientsetLocked(candidate.key)
	}

	unlockClientsetShardUnlessHeld(shard, heldShard)

	return deleted
}

func (c *ClientsetCache) evictLeastRecentlyUsedLockedWithShard(
	maxLimit int,
	lockedShard *clientsetCacheShard,
) []string {
	evicted := make([]string, 0)
	if c.cachedCount.Load() < int64(maxLimit) {
		return evicted
	}

	for {
		candidate, total := c.oldestEvictionCandidateLocked(lockedShard)
		if total < maxLimit || !candidate.found {
			return evicted
		}

		if c.deleteEvictionCandidateLocked(candidate, lockedShard) {
			c.cachedCount.Add(-1)

			evicted = append(evicted, candidate.key)
		}
	}
}

func logClientsetEvictions(reason string, keys []string) {
	for _, key := range keys {
		logger.Log(logger.LevelInfo, nil, nil,
			fmt.Sprintf("telemetry: clientset cache eviction (%s) for key %s",
				reason, redactClientsetCacheKey(key)))
	}
}

// NewClientsetCache constructs an isolated ClientsetCache with default TTL, janitor interval,
// and clientset creation logic, optionally overridden by functional options.
func NewClientsetCache(opts ...ClientsetCacheOption) *ClientsetCache {
	c := &ClientsetCache{
		ttl:                        clientsetTTL,
		janitorInterval:            janitorInterval,
		blockedClientsetPrefixes:   make(map[string]blockedPrefixEntry),
		retiredClientsetPrefixes:   make(map[string]blockedPrefixEntry),
		retiredConnectionRevisions: make(map[string]blockedPrefixEntry),
		tokenGenerations:           make(map[string]clientsetTokenGenerationEntry),
		creator: func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			return k.ClientSetWithOwnTransport(token)
		},
	}

	c.maxClientsets.Store(int64(getMaxClientsetsLimit()))
	c.ssarCache = make(map[string]*ssarCacheEntry)
	c.ssarCacheOrder = list.New()
	c.ssarInFlight = make(map[string]*ssarInFlightEntry)

	for i := 0; i < numShards; i++ {
		c.shards[i].clientsets = make(map[string]*CachedClientSet)
		c.shards[i].inFlight = make(map[string]*inFlightEntry)
		c.shards[i].accessOrder = list.New()
	}

	for _, opt := range opts {
		opt(c)
	}

	return c
}

// WithTTL sets a custom time-to-live for cached clientsets.
func WithTTL(ttl time.Duration) ClientsetCacheOption {
	return func(c *ClientsetCache) {
		c.ttl = ttl
	}
}

// WithJanitorInterval sets a custom sweep interval for the background janitor.
func WithJanitorInterval(interval time.Duration) ClientsetCacheOption {
	return func(c *ClientsetCache) {
		c.janitorInterval = interval
	}
}

// WithClientsetCreator sets a custom clientset creator function.
func WithClientsetCreator(creator ClientsetCreatorFunc) ClientsetCacheOption {
	return func(c *ClientsetCache) {
		c.creator = creator
	}
}

func WithMaxClientsets(limit int) ClientsetCacheOption {
	return func(c *ClientsetCache) {
		if limit > 0 {
			c.maxClientsets.Store(int64(limit))
		}
	}
}

func hashPrefix(prefix string) uint32 {
	var h uint32 = 2166136261
	for i := 0; i < len(prefix); i++ {
		h ^= uint32(prefix[i])
		h *= 16777619
	}

	return h
}

// shardForPrefix returns the shard responsible for the given context prefix.
func (c *ClientsetCache) shardForPrefix(prefix string) *clientsetCacheShard {
	idx := hashPrefix(prefix) % numShards
	return &c.shards[idx]
}

// clientsetCachePrefixFromCacheKey returns the connection revision prefix from a
// clientset cache key (everything before the final NUL separator).
func clientsetCachePrefixFromCacheKey(cacheKey string) string {
	if i := strings.LastIndex(cacheKey, "\x00"); i >= 0 {
		return stripClientsetCredentialGeneration(cacheKey[:i])
	}

	return cacheKey
}

func stripClientsetCredentialGeneration(connection string) string {
	if generation := strings.Index(connection, "\x00credential-generation-"); generation >= 0 {
		return connection[:generation]
	}

	return connection
}

func (s *clientsetCacheShard) ensureInitializedLocked() {
	if s.clientsets == nil {
		s.clientsets = make(map[string]*CachedClientSet)
	}

	if s.inFlight == nil {
		s.inFlight = make(map[string]*inFlightEntry)
	}

	if s.accessOrder == nil {
		s.accessOrder = list.New()
	}
}

func (s *clientsetCacheShard) touchClientsetLocked(cached *CachedClientSet) {
	if cached.orderElement == nil {
		cached.orderElement = s.accessOrder.PushFront(cached)

		return
	}

	s.accessOrder.MoveToFront(cached.orderElement)
}

func (s *clientsetCacheShard) putClientsetLocked(cacheKey string, cached *CachedClientSet) {
	s.ensureInitializedLocked()

	if existing, found := s.clientsets[cacheKey]; found {
		if existing.orderElement != nil {
			s.accessOrder.Remove(existing.orderElement)
		}
	}

	cached.cacheKey = cacheKey
	s.clientsets[cacheKey] = cached
	s.touchClientsetLocked(cached)
}

func (s *clientsetCacheShard) deleteClientsetLocked(cacheKey string) {
	cached, found := s.clientsets[cacheKey]
	if !found {
		return
	}

	if cached.orderElement != nil {
		s.accessOrder.Remove(cached.orderElement)
	}

	delete(s.clientsets, cacheKey)
}

func (s *clientsetCacheShard) hasActivityForPrefix(prefix string) bool {
	prefixWithNul := prefix + "\x00"

	for key := range s.clientsets {
		if strings.HasPrefix(key, prefixWithNul) {
			return true
		}
	}

	for key := range s.inFlight {
		if strings.HasPrefix(key, prefixWithNul) {
			return true
		}
	}

	return false
}

func (c *ClientsetCache) snapshotBlockedPrefixes() map[string]blockedPrefixEntry {
	c.blockedMu.RLock()
	defer c.blockedMu.RUnlock()

	blockedPrefixes := make(map[string]blockedPrefixEntry, len(c.blockedClientsetPrefixes))
	for prefix, entry := range c.blockedClientsetPrefixes {
		blockedPrefixes[prefix] = entry
	}

	return blockedPrefixes
}

func (c *ClientsetCache) pruneBlockedPrefixes(
	now time.Time,
	ttl time.Duration,
	blockedPrefixes map[string]blockedPrefixEntry,
) {
	if len(blockedPrefixes) == 0 {
		return
	}

	c.registrationMu.Lock()
	defer c.registrationMu.Unlock()

	activePrefixes := make(map[string]struct{})

	for i := range c.shards {
		shard := &c.shards[i]
		shard.mu.Lock()

		for prefix := range blockedPrefixes {
			if shard.hasActivityForPrefix(prefix) {
				activePrefixes[prefix] = struct{}{}
			}
		}

		shard.mu.Unlock()
	}

	c.blockedMu.Lock()
	defer c.blockedMu.Unlock()

	for prefix, snapshot := range blockedPrefixes {
		entry, exists := c.blockedClientsetPrefixes[prefix]
		if !exists || entry.blockedAt != snapshot.blockedAt || now.Sub(entry.blockedAt) < ttl {
			continue
		}

		if _, active := activePrefixes[prefix]; !active {
			delete(c.blockedClientsetPrefixes, prefix)
			delete(c.retiredClientsetPrefixes, prefix)
			delete(c.retiredConnectionRevisions, prefix)
		}
	}
}

// EvictExpired sweeps all shards sequentially (one lock at a time) and deletes
// entries whose lastUsed timestamp exceeds the cache TTL, and prunes eligible
// blocked prefixes. Returns the total number of evicted clientsets.
func (c *ClientsetCache) EvictExpired(customNow ...time.Time) int {
	if c == nil {
		return 0
	}

	ttl := c.ttl
	if ttl <= 0 {
		ttl = clientsetTTL
	}

	now := time.Now()
	if len(customNow) > 0 && !customNow[0].IsZero() {
		now = customNow[0]
	}

	totalEvicted := 0
	totalRemaining := 0
	evictedKeys := make([]string, 0)
	blockedPrefixes := c.snapshotBlockedPrefixes()

	for i := range c.shards {
		shard := &c.shards[i]
		shard.mu.Lock()
		shard.ensureInitializedLocked()

		for key, cs := range shard.clientsets {
			if now.Sub(cs.lastUsed) > ttl {
				shard.deleteClientsetLocked(key)
				c.cachedCount.Add(-1)

				totalEvicted++

				evictedKeys = append(evictedKeys, key)
			}
		}

		totalRemaining += len(shard.clientsets)

		shard.mu.Unlock()

		if c.pruneShardHook != nil {
			c.pruneShardHook(i)
		}
	}

	c.pruneBlockedPrefixes(now, ttl, blockedPrefixes)
	c.pruneClientsetGenerations(now)
	logClientsetEvictions("expired/janitor", evictedKeys)
	c.evictExpiredSSARResults(now)

	if totalEvicted > 0 {
		logger.Log(logger.LevelInfo, nil, nil,
			fmt.Sprintf("janitor: evicted %d expired clientset(s), %d remaining", totalEvicted, totalRemaining))
	}

	return totalEvicted
}

// Start launches the cache's background janitor goroutine, sweeping for expired
// entries at the configured interval until ctx is cancelled or Stop is called.
func (c *ClientsetCache) Start(ctx context.Context) {
	if c == nil {
		return
	}

	if ctx == nil {
		ctx = context.Background()
	}

	if c.janitorStartHook != nil {
		c.janitorStartHook()
	}

	c.janitorMu.Lock()
	defer c.janitorMu.Unlock()

	if c.janitorRunning {
		select {
		case <-c.janitorDone:
			c.janitorWg.Wait()
			c.janitorRunning = false
			c.stopCh = nil
			c.janitorDone = nil
		default:
			return
		}
	}

	interval := c.janitorInterval
	if interval <= 0 {
		interval = janitorInterval
	}

	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	c.stopCh = stopCh
	c.janitorDone = doneCh
	c.janitorRunning = true

	c.janitorWg.Add(1)
	go c.runJanitor(ctx, interval, stopCh, doneCh, c.janitorLoopHook)
}

func (c *ClientsetCache) runJanitor(
	ctx context.Context,
	interval time.Duration,
	runStopCh <-chan struct{},
	runDoneCh chan<- struct{},
	runLoopHook func(),
) {
	defer func() {
		close(runDoneCh)
		c.janitorWg.Done()
	}()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-runStopCh:
			return
		case now := <-ticker.C:
			if runLoopHook != nil {
				runLoopHook()
			}

			c.EvictExpired(now)
		}
	}
}

// Stop terminates the janitor goroutine and waits for it to exit cleanly.
func (c *ClientsetCache) Stop() {
	if c == nil {
		return
	}

	c.janitorMu.Lock()
	defer c.janitorMu.Unlock()

	if !c.janitorRunning {
		return
	}

	c.janitorRunning = false
	if c.stopCh != nil {
		close(c.stopCh)
		c.stopCh = nil
	}

	if c.janitorStopHook != nil {
		c.janitorStopHook()
	}

	c.janitorWg.Wait()
	c.janitorDone = nil
}

// Close stops the janitor and implements io.Closer.
func (c *ClientsetCache) Close() error {
	if c == nil {
		return nil
	}

	c.Stop()

	return nil
}

func (c *ClientsetCache) credentialGeneration(connectionKey, token string) (string, bool) {
	credential := sha256.Sum256([]byte(token))
	key := fmt.Sprintf("%s\x00%x", connectionKey, credential)

	c.generationMu.Lock()

	entry, found := c.tokenGenerations[key]
	if !found {
		c.generation++
		entry.generation = c.generation
	}

	entry.lastUsed = time.Now()
	c.tokenGenerations[key] = entry
	c.generationMu.Unlock()

	return fmt.Sprintf("%s\x00credential-generation-%d", connectionKey, entry.generation), found
}

// CaptureClientsetConnection binds an authorization request to one caller's
// current disconnect generation.
func (c *ClientsetCache) CaptureClientsetConnection(connectionKey, token string) string {
	c.blockedMu.RLock()
	defer c.blockedMu.RUnlock()

	if c.isRetiredPrefixLocked(connectionKey) {
		return connectionKey + "\x00credential-generation-retired"
	}

	baseConnection := stripClientsetCredentialGeneration(connectionKey)
	if _, retired := c.retiredConnectionRevisions[baseConnection]; retired {
		return connectionKey + "\x00credential-generation-retired"
	}

	connection, _ := c.credentialGeneration(connectionKey, token)

	return connection
}

// ClientsetConnectionRetired reports whether a captured caller generation was fenced.
func (c *ClientsetCache) ClientsetConnectionRetired(connectionKey string) bool {
	c.blockedMu.RLock()
	defer c.blockedMu.RUnlock()

	if c.isRetiredPrefixLocked(connectionKey) {
		return true
	}

	baseConnection := stripClientsetCredentialGeneration(connectionKey)
	if baseConnection == connectionKey {
		return false
	}

	_, retired := c.retiredConnectionRevisions[baseConnection]

	return retired
}

func (c *ClientsetCache) isRetiredPrefixLocked(prefix string) bool {
	for retired := range c.retiredClientsetPrefixes {
		if prefix == retired || strings.HasPrefix(prefix, retired+"\x00") {
			return true
		}
	}

	return false
}

func (c *ClientsetCache) evictClientsetCredentialGeneration(connectionKey, token string) {
	credential := sha256.Sum256([]byte(token))
	key := fmt.Sprintf("%s\x00%x", connectionKey, credential)

	c.generationMu.Lock()
	delete(c.tokenGenerations, key)
	c.generationMu.Unlock()
}

func (c *ClientsetCache) pruneClientsetGenerations(now time.Time) {
	c.generationMu.Lock()
	defer c.generationMu.Unlock()

	for key, entry := range c.tokenGenerations {
		if now.Sub(entry.lastUsed) >= c.ttl {
			delete(c.tokenGenerations, key)
		}
	}
}

// EvictClientsetsForToken fences one caller generation without affecting other
// callers sharing the same Kubernetes context.
func (c *ClientsetCache) EvictClientsetsForToken(connectionKey, token string) string {
	captured := c.CaptureClientsetConnection(connectionKey, token)
	c.blockedMu.Lock()
	c.blockedClientsetPrefixes[captured] = blockedPrefixEntry{blockedAt: time.Now()}
	c.retiredClientsetPrefixes[captured] = blockedPrefixEntry{blockedAt: time.Now()}
	c.blockedMu.Unlock()
	c.evictClientsetCredentialGeneration(connectionKey, token)

	prefix := captured + "\x00"
	evictedClientsets := make([]*kubernetes.Clientset, 0)

	for i := range c.shards {
		shard := &c.shards[i]
		shard.mu.Lock()
		for key, cached := range shard.clientsets {
			if strings.HasPrefix(key, prefix) {
				evictedClientsets = append(evictedClientsets, cached.clientset)

				shard.deleteClientsetLocked(key)
				c.cachedCount.Add(-1)
			}
		}
		shard.mu.Unlock()
	}

	for _, clientset := range evictedClientsets {
		closeClientsetIdleConnections(clientset)
	}

	c.evictSSARCacheForPrefix(captured)

	return captured
}

func (c *ClientsetCache) retireClientsetGenerations(prefix string) {
	connections := make([]string, 0)
	prefixWithNul := prefix + "\x00"

	c.generationMu.Lock()
	for key, entry := range c.tokenGenerations {
		if strings.HasPrefix(key, prefixWithNul) {
			connections = append(connections, fmt.Sprintf(
				"%s\x00credential-generation-%d", prefix, entry.generation,
			))

			delete(c.tokenGenerations, key)
		}
	}
	c.generationMu.Unlock()

	now := time.Now()

	c.blockedMu.Lock()
	for _, connection := range connections {
		c.blockedClientsetPrefixes[connection] = blockedPrefixEntry{blockedAt: now}
		c.retiredClientsetPrefixes[connection] = blockedPrefixEntry{blockedAt: now}
	}
	c.blockedMu.Unlock()
}

// EvictClientsetsForCluster removes cached authorization clientsets whose keys share
// the given prefix immediately when a kube context is removed, instead of waiting for
// TTL expiry. The prefix is the Headlamp context store key (the part before the token
// separator in clientset cache keys), which includes the user ID for stateless contexts.
// The prefix is marked blocked against re-caching until cleared by context synchronization.
func (c *ClientsetCache) EvictClientsetsForCluster(clientsetCachePrefix string) {
	if c == nil || clientsetCachePrefix == "" {
		return
	}

	c.blockedMu.Lock()
	c.blockedClientsetPrefixes[clientsetCachePrefix] = blockedPrefixEntry{blockedAt: time.Now()}
	c.retiredConnectionRevisions[clientsetCachePrefix] = blockedPrefixEntry{blockedAt: time.Now()}
	c.blockedMu.Unlock()
	c.retireClientsetGenerations(clientsetCachePrefix)

	prefixWithNul := clientsetCachePrefix + "\x00"
	evicted := 0
	evictedKeys := make([]string, 0)
	evictedClientsets := make([]*kubernetes.Clientset, 0)

	for i := range c.shards {
		shard := &c.shards[i]
		shard.mu.Lock()
		shard.ensureInitializedLocked()

		for key := range shard.clientsets {
			if strings.HasPrefix(key, prefixWithNul) {
				evictedClientsets = append(evictedClientsets, shard.clientsets[key].clientset)
				shard.deleteClientsetLocked(key)
				c.cachedCount.Add(-1)

				evicted++

				evictedKeys = append(evictedKeys, key)
			}
		}

		shard.mu.Unlock()
	}

	for _, clientset := range evictedClientsets {
		closeClientsetIdleConnections(clientset)
	}

	logClientsetEvictions("context cleanup", evictedKeys)
	c.evictSSARCacheForPrefix(clientsetCachePrefix)

	if evicted > 0 {
		logger.Log(logger.LevelInfo, nil, nil,
			fmt.Sprintf("evicted %d clientset(s) for removed clientset cache prefix %s",
				evicted, redactContextKey(clientsetCachePrefix)))
	}
}

// ClearBlockedClientsetPrefixesForActiveContexts unblocks caching for contexts that are currently active.
func (c *ClientsetCache) ClearBlockedClientsetPrefixesForActiveContexts(activeContexts []string) {
	if c == nil {
		return
	}

	c.blockedMu.Lock()
	defer c.blockedMu.Unlock()

	for blocked := range c.blockedClientsetPrefixes {
		for _, contextKey := range activeContexts {
			prefix := clientsetCachePrefixFromContextKey(contextKey)
			if prefix == blocked || strings.HasPrefix(prefix, blocked+"\x00") {
				delete(c.blockedClientsetPrefixes, blocked)
				delete(c.retiredClientsetPrefixes, blocked)
				delete(c.retiredConnectionRevisions, blocked)

				break
			}
		}
	}
}

// CollectContextKeys populates keys with all context prefixes that currently have
// cached clientsets or in-flight creations.
func (c *ClientsetCache) CollectContextKeys(keys map[string]struct{}) {
	if c == nil || keys == nil {
		return
	}

	for i := range c.shards {
		shard := &c.shards[i]

		shard.mu.Lock()
		shard.ensureInitializedLocked()

		for cacheKey := range shard.clientsets {
			if prefix := clientsetCachePrefixFromCacheKey(cacheKey); prefix != "" {
				keys[prefix] = struct{}{}
			}
		}

		for cacheKey := range shard.inFlight {
			if prefix := clientsetCachePrefixFromCacheKey(cacheKey); prefix != "" {
				keys[prefix] = struct{}{}
			}
		}

		shard.mu.Unlock()
	}
}

// Len returns the total number of cached clientsets across all shards.
func (c *ClientsetCache) Len() int {
	if c == nil {
		return 0
	}

	total := 0

	for i := range c.shards {
		c.shards[i].mu.Lock()
		total += len(c.shards[i].clientsets)
		c.shards[i].mu.Unlock()
	}

	return total
}

// InFlightLen returns the total number of in-flight creations across all shards.
func (c *ClientsetCache) InFlightLen() int {
	if c == nil {
		return 0
	}

	total := 0

	for i := range c.shards {
		c.shards[i].mu.Lock()
		total += len(c.shards[i].inFlight)
		c.shards[i].mu.Unlock()
	}

	return total
}

// IsPrefixBlocked reports whether the given context prefix is blocked against caching.
func (c *ClientsetCache) IsPrefixBlocked(prefix string) bool {
	if c == nil {
		return false
	}

	c.blockedMu.RLock()
	defer c.blockedMu.RUnlock()

	return c.isPrefixBlockedLocked(prefix)
}

func (c *ClientsetCache) isPrefixBlockedLocked(prefix string) bool {
	for blocked := range c.blockedClientsetPrefixes {
		if prefix == blocked || strings.HasPrefix(prefix, blocked+"\x00") {
			return true
		}
	}

	return false
}

func (c *ClientsetCache) lookupClientsetOrInFlightLocked(
	s *clientsetCacheShard,
	cacheKey string,
	k *kubeconfig.Context,
	ttl time.Duration,
) (*kubernetes.Clientset, *inFlightEntry, bool, string) {
	if cs, found := s.clientsets[cacheKey]; found {
		now := time.Now()
		if cs.context == k && now.Sub(cs.lastUsed) <= ttl {
			cs.lastUsed = now
			cs.accessSequence = c.accessSequence.Add(1)
			s.touchClientsetLocked(cs)

			return cs.clientset, nil, true, ""
		}

		reason := "credential replacement"
		if now.Sub(cs.lastUsed) > ttl {
			reason = "expired"
		}

		s.deleteClientsetLocked(cacheKey)
		c.cachedCount.Add(-1)

		return nil, nil, false, reason
	}

	if entry, ok := s.inFlight[cacheKey]; ok {
		if entry.context == k {
			return nil, entry, true, ""
		}
	}

	return nil, nil, false, ""
}

func logClientsetAccessEviction(reason, prefix, cacheKey string) {
	if reason == "" {
		return
	}

	logger.Log(logger.LevelInfo, nil, nil,
		fmt.Sprintf("telemetry: clientset cache eviction (%s) for key %s",
			reason, redactClientsetCacheKey(cacheKey)))
	logger.Log(logger.LevelInfo, nil, nil,
		fmt.Sprintf("clientset for cluster %s was deleted (%s)", redactContextKey(prefix), reason))
}

func (c *ClientsetCache) lockShardForRegistration(s *clientsetCacheShard) {
	for {
		c.registrationMu.RLock()
		c.blockedMu.RLock()

		if s.mu.TryLock() {
			return
		}

		c.blockedMu.RUnlock()
		c.registrationMu.RUnlock()

		waitForClientsetShard(s)
	}
}

//nolint:staticcheck // Waiting for an existing holder avoids spinning without cache-wide locks.
func waitForClientsetShard(s *clientsetCacheShard) {
	s.mu.Lock()
	s.mu.Unlock()
}

func (c *ClientsetCache) unlockShardAfterRegistration(s *clientsetCacheShard) {
	s.mu.Unlock()
	c.blockedMu.RUnlock()
	c.registrationMu.RUnlock()
}

func (c *ClientsetCache) getOrCreateInFlightOrCached(
	s *clientsetCacheShard,
	cacheKey, prefix string,
	k *kubeconfig.Context,
	ttl time.Duration,
) (*kubernetes.Clientset, *inFlightEntry, bool) {
	s.mu.Lock()
	s.ensureInitializedLocked()

	cs, entry, found, evictionReason := c.lookupClientsetOrInFlightLocked(s, cacheKey, k, ttl)
	s.mu.Unlock()
	logClientsetAccessEviction(evictionReason, prefix, cacheKey)

	if found {
		if cs != nil {
			return cs, nil, false
		}

		return nil, entry, false
	}

	c.lockShardForRegistration(s)

	if c.registrationHook != nil {
		c.registrationHook()
	}

	s.ensureInitializedLocked()

	cs, entry, found, evictionReason = c.lookupClientsetOrInFlightLocked(s, cacheKey, k, ttl)
	if found {
		c.unlockShardAfterRegistration(s)
		logClientsetAccessEviction(evictionReason, prefix, cacheKey)

		if cs != nil {
			return cs, nil, false
		}

		return nil, entry, false
	}

	entry = &inFlightEntry{
		waitCh:         make(chan struct{}),
		context:        k,
		cachePrevented: c.isPrefixBlockedLocked(prefix),
	}
	s.inFlight[cacheKey] = entry
	c.unlockShardAfterRegistration(s)
	logClientsetAccessEviction(evictionReason, prefix, cacheKey)

	return nil, entry, true
}

func (c *ClientsetCache) reserveClientsetCapacity(limit int) bool {
	for {
		count := c.cachedCount.Load()
		if count >= int64(limit) {
			return false
		}

		if c.cachedCount.CompareAndSwap(count, count+1) {
			return true
		}
	}
}

func (c *ClientsetCache) storeCompletedClientsetLocked(
	s *clientsetCacheShard,
	cacheKey string,
	entry *inFlightEntry,
	cs *kubernetes.Clientset,
	ttl time.Duration,
	limit int,
) (*kubernetes.Clientset, bool) {
	if existing, found := s.clientsets[cacheKey]; found {
		now := time.Now()
		if existing.context == entry.context && now.Sub(existing.lastUsed) <= ttl {
			existing.lastUsed = now
			existing.accessSequence = c.accessSequence.Add(1)
			s.touchClientsetLocked(existing)

			return existing.clientset, true
		}

		s.deleteClientsetLocked(cacheKey)
		c.cachedCount.Add(-1)
	}

	if !c.reserveClientsetCapacity(limit) {
		return cs, false
	}

	s.putClientsetLocked(cacheKey, &CachedClientSet{
		clientset:      cs,
		lastUsed:       time.Now(),
		accessSequence: c.accessSequence.Add(1),
		context:        entry.context,
	})

	return cs, true
}

func (c *ClientsetCache) storeCompletedAtCapacity(
	s *clientsetCacheShard,
	cacheKey, prefix string,
	entry *inFlightEntry,
	cs *kubernetes.Clientset,
	ttl time.Duration,
) (*kubernetes.Clientset, bool, []string) {
	c.capacityMu.Lock()
	defer c.capacityMu.Unlock()

	c.lockShardForRegistration(s)
	defer c.unlockShardAfterRegistration(s)

	if s.inFlight[cacheKey] != entry ||
		entry.cachePrevented ||
		c.isPrefixBlockedLocked(prefix) {
		return cs, false, nil
	}

	limit := c.maxClientsetsLimit()

	result, stored := c.storeCompletedClientsetLocked(s, cacheKey, entry, cs, ttl, limit)
	if stored {
		return result, true, nil
	}

	evictedKeys := c.evictLeastRecentlyUsedLockedWithShard(limit, s)
	result, stored = c.storeCompletedClientsetLocked(s, cacheKey, entry, cs, ttl, limit)

	return result, stored, evictedKeys
}

//nolint:funlen // Coordinates shard-first fast admission with the strict capacity fallback.
func (c *ClientsetCache) finishInFlight(
	s *clientsetCacheShard,
	cacheKey, prefix string,
	entry *inFlightEntry,
	cs *kubernetes.Clientset,
	createErr error,
	ttl time.Duration,
) (*kubernetes.Clientset, error) {
	c.lockShardForRegistration(s)
	s.ensureInitializedLocked()

	cachePrevented := entry.cachePrevented || c.isPrefixBlockedLocked(prefix)

	connectionRetired := c.isRetiredPrefixLocked(prefix)
	if connectionRetired && createErr == nil {
		createErr = errClientsetConnectionReset
	}

	if s.inFlight[cacheKey] != entry {
		completeInFlightLocked(s, cacheKey, entry, cs, createErr)
		c.unlockShardAfterRegistration(s)

		return cs, createErr
	}

	limit := c.maxClientsetsLimit()
	evictedKeys := make([]string, 0)
	stored := false
	result := cs

	shouldStore := createErr == nil && !cachePrevented
	if shouldStore {
		result, stored = c.storeCompletedClientsetLocked(s, cacheKey, entry, cs, ttl, limit)
	}

	c.unlockShardAfterRegistration(s)

	if shouldStore && !stored {
		var capacityEvictions []string

		result, stored, capacityEvictions = c.storeCompletedAtCapacity(
			s, cacheKey, prefix, entry, cs, ttl,
		)
		evictedKeys = append(evictedKeys, capacityEvictions...)
	}

	if c.beforeFinishHook != nil {
		c.beforeFinishHook(cacheKey)
	}

	s.mu.Lock()
	completeInFlightLocked(s, cacheKey, entry, cs, createErr)
	s.mu.Unlock()

	limit = c.maxClientsetsLimit()

	if c.cachedCount.Load() > int64(limit) {
		c.capacityMu.Lock()
		evictedKeys = append(evictedKeys,
			c.evictLeastRecentlyUsedLocked(limit+1)...)
		c.capacityMu.Unlock()
	}

	logClientsetEvictions("LRU capacity", evictedKeys)

	if stored && createErr == nil {
		logger.Log(logger.LevelInfo, nil, nil,
			fmt.Sprintf("telemetry: clientset cache miss (stored new clientset) for key %s",
				redactClientsetCacheKey(cacheKey)))
	}

	if connectionRetired && cs != nil {
		closeClientsetIdleConnections(cs)

		result = nil
	}

	return result, createErr
}

func completeInFlightLocked(
	s *clientsetCacheShard,
	cacheKey string,
	entry *inFlightEntry,
	cs *kubernetes.Clientset,
	err error,
) {
	entry.cs = cs
	entry.err = err

	if s.inFlight[cacheKey] == entry {
		delete(s.inFlight, cacheKey)
	}

	close(entry.waitCh)
}

func (c *ClientsetCache) waitForInFlightClientset(entry *inFlightEntry) (*kubernetes.Clientset, error) {
	if c.inFlightWaitHook != nil {
		c.inFlightWaitHook()
	}

	<-entry.waitCh

	return entry.cs, entry.err
}

// GetClientSet returns *kubernetes.Clientset and error for the given headlampContextKey and token.
// If an entry is cached and not expired, it is returned. If an in-flight creation is already in
// progress for the same cache key, subsequent callers wait for the creator's result.
// If the context prefix has been removed and blocked, the newly created clientset is returned
// to current callers but not retained in the cache.
func (c *ClientsetCache) GetClientSet(
	headlampContextKey string,
	k *kubeconfig.Context,
	token string,
) (*kubernetes.Clientset, error) {
	if c == nil {
		return nil, fmt.Errorf("nil ClientsetCache in GetClientSet")
	}

	if headlampContextKey == "" {
		return nil, fmt.Errorf("empty headlamp context key in GetClientSet")
	}

	if k == nil {
		return nil, fmt.Errorf("nil kubeconfig context in GetClientSet")
	}

	contextCacheKey, err := ContextCacheKey(headlampContextKey, k)
	if err != nil {
		return nil, err
	}

	return c.GetClientSetForConnection(contextCacheKey, k, token)
}

// GetClientSetForConnection acquires authorization credentials under a caller
// generation captured before teardown could begin.
func (c *ClientsetCache) GetClientSetForConnection(
	contextCacheKey string,
	k *kubeconfig.Context,
	token string,
) (*kubernetes.Clientset, error) {
	if c == nil {
		return nil, fmt.Errorf("nil ClientsetCache in GetClientSetForConnection")
	}

	if c.ClientsetConnectionRetired(contextCacheKey) {
		return nil, errClientsetConnectionReset
	}

	ttl := c.ttl
	if ttl <= 0 {
		ttl = clientsetTTL
	}

	cacheKey := contextCacheKey + "\x00" + token
	prefix := contextCacheKey
	shard := c.shardForPrefix(prefix)

	cached, entry, isCreator := c.getOrCreateInFlightOrCached(shard, cacheKey, prefix, k, ttl)
	if cached != nil {
		return cached, nil
	}

	if !isCreator {
		return c.waitForInFlightClientset(entry)
	}

	creator := c.creator
	if creator == nil {
		creator = func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			return k.ClientSetWithOwnTransport(token)
		}
	}

	cs, rawErr := creator(k, token)

	var createErr error
	if rawErr != nil {
		createErr = fmt.Errorf("error while creating clientset for cluster %s: %w", k.Name, rawErr)
	}

	return c.finishInFlight(shard, cacheKey, prefix, entry, cs, createErr, ttl)
}

// GetClientSet retrieves or creates a clientset using the specified ClientsetCache instance.
func GetClientSet(
	cache *ClientsetCache,
	headlampContextKey string,
	k *kubeconfig.Context,
	token string,
) (*kubernetes.Clientset, error) {
	if cache == nil {
		return nil, fmt.Errorf("nil ClientsetCache in GetClientSet")
	}

	return cache.GetClientSet(headlampContextKey, k, token)
}

// EvictClientsetsForCluster removes cached authorization clientsets using the specified cache instance.
func EvictClientsetsForCluster(cache *ClientsetCache, clientsetCachePrefix string) {
	if cache == nil {
		return
	}

	cache.EvictClientsetsForCluster(clientsetCachePrefix)
}

// ClearBlockedClientsetPrefixesForActiveContexts clears blocked prefixes for active contexts on the given cache.
func ClearBlockedClientsetPrefixesForActiveContexts(cache *ClientsetCache, activeContexts []string) {
	if cache == nil {
		return
	}

	cache.ClearBlockedClientsetPrefixesForActiveContexts(activeContexts)
}

type apiResourceRequest struct {
	group       string
	version     string
	namespace   string
	resource    string
	name        string
	subresource string
}

func isNamespaceSubresource(subresource string) bool {
	return subresource == "status" || subresource == "finalize"
}

func parseAPIResourceRequest(apiPath string) (apiResourceRequest, bool) {
	parts := strings.Split(strings.Trim(apiPath, "/"), "/")
	if len(parts) < 3 {
		return apiResourceRequest{}, false
	}

	request := apiResourceRequest{}
	resourceIndex := 0

	switch parts[0] {
	case apiPathSegment:
		request.version = parts[1]
		resourceIndex = 2
	case apisPathSegment:
		if len(parts) < 4 {
			return apiResourceRequest{}, false
		}

		request.group = parts[1]
		request.version = parts[2]
		resourceIndex = 3
	default:
		return apiResourceRequest{}, false
	}

	if parts[resourceIndex] == namespacePathSegment &&
		len(parts) == resourceIndex+3 &&
		isNamespaceSubresource(parts[resourceIndex+2]) {
		request.resource = namespacePathSegment
		request.name = parts[resourceIndex+1]
		request.subresource = parts[resourceIndex+2]

		return request, true
	}

	if parts[resourceIndex] == namespacePathSegment && len(parts) > resourceIndex+2 {
		request.namespace = parts[resourceIndex+1]
		resourceIndex += 2
	}

	request.resource = parts[resourceIndex]
	if len(parts) > resourceIndex+1 {
		request.name = parts[resourceIndex+1]
	}

	if len(parts) > resourceIndex+2 {
		request.subresource = parts[resourceIndex+2]
	}

	return request, true
}

// IsWatchRequest reports whether r asks the API server to stream changes rather than
// return a complete response.
func IsWatchRequest(r *http.Request) bool {
	isWatch, _ := strconv.ParseBool(r.URL.Query().Get("watch"))

	return isWatch
}

func getKubeVerb(r *http.Request, request apiResourceRequest) string {
	switch r.Method {
	case "GET":
		if IsWatchRequest(r) {
			return "watch"
		}

		if request.name == "" {
			return "list"
		}

		return "get"
	default:
		return unknownVerb
	}
}

// GetKindAndVerb extracts the Kubernetes resource kind and intended verb (e.g., get, watch)
// from the incoming HTTP request.
func GetKindAndVerb(r *http.Request) (string, string) {
	apiPath, ok := mux.Vars(r)["api"]
	if !ok || apiPath == "" {
		return "", unknownVerb
	}

	request, ok := parseAPIResourceRequest(apiPath)
	if !ok {
		return "", unknownVerb
	}

	return request.resource, getKubeVerb(r, request)
}

func getResourceAttributes(r *http.Request) (*authorizationv1.ResourceAttributes, error) {
	apiPath, ok := mux.Vars(r)["api"]
	if !ok || apiPath == "" {
		return nil, fmt.Errorf("could not determine resource or verb from request")
	}

	request, ok := parseAPIResourceRequest(apiPath)
	if !ok {
		return nil, fmt.Errorf("could not determine resource or verb from request")
	}

	kubeVerb := getKubeVerb(r, request)
	if request.resource == "" || kubeVerb == "" {
		return nil, fmt.Errorf("could not determine resource or verb from request")
	}

	attributes := &authorizationv1.ResourceAttributes{
		Group: request.group, Version: request.version, Resource: request.resource,
		Subresource: request.subresource, Namespace: request.namespace, Name: request.name, Verb: kubeVerb,
	}

	query := r.URL.Query()

	if selector := query.Get("fieldSelector"); selector != "" {
		parsed, err := fields.ParseSelector(selector)
		if err != nil {
			return nil, err
		}

		attributes.FieldSelector = &authorizationv1.FieldSelectorAttributes{RawSelector: selector}
		if attributes.Name == "" {
			attributes.Name, _ = parsed.RequiresExactMatch("metadata.name")
		}
	}

	if selector := query.Get("labelSelector"); selector != "" {
		attributes.LabelSelector = &authorizationv1.LabelSelectorAttributes{RawSelector: selector}
	}

	return attributes, nil
}

// IsAllowed checks the user's permission to access the resource.
// If the user is authorized and has permission to view the resources, it returns true.
// Otherwise, it returns false if authorization fails.
func (c *ClientsetCache) IsAllowed(
	headlampContextKey string,
	k *kubeconfig.Context,
	r *http.Request,
) (bool, error) {
	if c == nil {
		return false, fmt.Errorf("nil ClientsetCache in IsAllowed")
	}

	if k == nil {
		return false, fmt.Errorf("nil kubeconfig context in IsAllowed")
	}

	if r == nil {
		return false, fmt.Errorf("nil http.Request in IsAllowed")
	}

	return c.isAllowedCached(headlampContextKey, k, r)
}

// IsAllowed checks user permission using the specified ClientsetCache instance.
func IsAllowed(
	cache *ClientsetCache,
	headlampContextKey string,
	k *kubeconfig.Context,
	r *http.Request,
) (bool, error) {
	if cache == nil {
		return false, fmt.Errorf("nil ClientsetCache in IsAllowed")
	}

	return cache.IsAllowed(headlampContextKey, k, r)
}
