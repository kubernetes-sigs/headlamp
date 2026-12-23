/*
Copyright 2026 The Kubernetes Authors.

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

package helm

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"golang.org/x/time/rate"
)

// errTooManyRepositoryFailures and errTooManyRepositoryRequests refuse an
// attempt before any index is downloaded. writeRepositoryError maps them to
// 429 with their Retry-After value.
var (
	errTooManyRepositoryFailures = &repositoryThrottleError{
		message:    "too many failed repository requests, try again later",
		retryAfter: "60",
	}
	errTooManyRepositoryRequests = &repositoryThrottleError{
		message:    "too many repository requests in progress, try again later",
		retryAfter: "5",
	}
)

var (
	// repoFailures is replaced as a whole when the limits change, so requests
	// always see a consistent rate and burst.
	repoFailures = newAtomicLimiter(newRepositoryFailureLimiter(
		defaultRepositoryFailureRate(),
		config.DefaultHelmRepositoryFailureBurst,
	))
	// repositoryLimiterMax is changed only by tests.
	repositoryLimiterMax = 10000
)

// repositoryThrottleError refuses a repository fetch and tells the client
// when to retry.
type repositoryThrottleError struct {
	message    string
	retryAfter string
}

func (e *repositoryThrottleError) Error() string {
	return e.message
}

// failureLimiterEntry tracks one key's failure budget and the attempts that
// are still running against it.
type failureLimiterEntry struct {
	limiter  *rate.Limiter
	inFlight int
}

// repositoryFailureLimiter limits failed repository index fetches per key.
// Only failures use budget; attempts in flight are counted so concurrent
// requests can't exceed the remaining budget.
type repositoryFailureLimiter struct {
	limit rate.Limit
	burst int

	mu      sync.Mutex
	entries map[string]*failureLimiterEntry
}

func newRepositoryFailureLimiter(limit rate.Limit, burst int) *repositoryFailureLimiter {
	return &repositoryFailureLimiter{
		limit:   limit,
		burst:   burst,
		entries: map[string]*failureLimiterEntry{},
	}
}

// ConfigureRepositoryFailureLimits sets the per-store rate and burst of failed
// repository index fetches and their minimum response time (0 disables it).
// It's safe to call while serving; every budget starts again from full.
func ConfigureRepositoryFailureLimits(limit rate.Limit, burst int, delay time.Duration) {
	repoFailures.Store(newRepositoryFailureLimiter(limit, burst))
	repositoryFailureDelay.Store(int64(delay))
}

// defaultRepositoryFailureRate parses the default rate from pkg/config, which
// owns the defaults for these limits.
func defaultRepositoryFailureRate() rate.Limit {
	limit, err := config.ParseHelmRepositoryFailureRate(config.DefaultHelmRepositoryFailureRate)
	if err != nil {
		// The default is a constant covered by the config tests.
		panic(err)
	}

	return limit
}

func newAtomicLimiter(limiter *repositoryFailureLimiter) *atomic.Pointer[repositoryFailureLimiter] {
	var value atomic.Pointer[repositoryFailureLimiter]
	value.Store(limiter)

	return &value
}

// begin starts an attempt for key. It returns errTooManyRepositoryFailures if
// the key has no failure budget left, or errTooManyRepositoryRequests if the
// remaining budget is held by attempts still in flight. Otherwise the caller
// must call the returned function once the attempt ends, reporting whether
// the attempt failed.
func (l *repositoryFailureLimiter) begin(key string) (func(failed bool), error) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := time.Now()

	entry := l.entry(key, now)
	if entry == nil {
		return nil, errTooManyRepositoryRequests
	}

	tokens := entry.limiter.TokensAt(now)

	switch {
	case tokens < 1:
		return nil, errTooManyRepositoryFailures
	case tokens-float64(entry.inFlight) < 1:
		return nil, errTooManyRepositoryRequests
	}

	entry.inFlight++

	var once sync.Once

	return func(failed bool) {
		once.Do(func() { l.finish(entry, failed) })
	}, nil
}

func (l *repositoryFailureLimiter) finish(entry *failureLimiterEntry, failed bool) {
	l.mu.Lock()
	defer l.mu.Unlock()

	entry.inFlight--

	if failed {
		entry.limiter.AllowN(time.Now(), 1)
	}
}

// entry returns key's entry, creating it when there is room. When the map is
// full it first evicts entries that hold no failure history, and returns nil
// if none can be evicted. The caller must hold l.mu.
func (l *repositoryFailureLimiter) entry(key string, now time.Time) *failureLimiterEntry {
	if entry, ok := l.entries[key]; ok {
		return entry
	}

	if len(l.entries) >= repositoryLimiterMax {
		l.evict(now)

		if len(l.entries) >= repositoryLimiterMax {
			return nil
		}
	}

	entry := &failureLimiterEntry{limiter: rate.NewLimiter(l.limit, l.burst)}
	l.entries[key] = entry

	return entry
}

// evict removes entries that have no attempts in flight and have their full
// budget back. A new entry starts with the same budget, so removing them
// can't reset a key's budget or detach running attempts from it. The caller
// must hold l.mu.
func (l *repositoryFailureLimiter) evict(now time.Time) {
	for key, entry := range l.entries {
		if entry.inFlight == 0 && entry.limiter.TokensAt(now) >= float64(l.burst) {
			delete(l.entries, key)
		}
	}
}

// failureLimitKey identifies the repository store whose failure budget a
// request uses: the user's own store, or the store shared by all users in
// desktop mode and with -unsafe-use-service-account-token.
func (h *Handler) failureLimitKey() string {
	if h.userRepositoryStoreID != "" {
		return h.userRepositoryStoreID
	}

	if h.EnvSettings != nil {
		return h.RepositoryConfig
	}

	return "local"
}
