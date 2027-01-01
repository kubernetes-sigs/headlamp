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

// Package ratelimit provides a per-client token bucket rate limiter and HTTP
// middleware for protecting unauthenticated endpoints.
package ratelimit

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// maxEntries bounds the number of tracked clients. When it is reached,
	// idle entries are evicted first; if the table is still full, new clients
	// share one overflow bucket instead of growing memory without limit.
	maxEntries = 10000
	// overflowKey is the shared bucket used when the table is full.
	overflowKey = "overflow"
	// idleTTL is how long an unused entry is kept before it is evicted.
	idleTTL = 10 * time.Minute
	// cleanupInterval is how often idle entries are evicted.
	cleanupInterval = time.Minute
)

type bucket struct {
	tokens   float64
	last     time.Time
	lastSeen time.Time
}

// Limiter is a thread-safe per-key token bucket rate limiter.
type Limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	buckets map[string]*bucket
	now     func() time.Time
	// lastSweep is when idle entries were last evicted. It throttles the
	// on-demand sweep so a full table does not cost a scan per request.
	lastSweep time.Time
}

// NewLimiter creates a Limiter allowing perMinute requests per minute per key,
// with bursts of up to burst requests. A background goroutine evicts idle
// entries until ctx is cancelled.
func NewLimiter(ctx context.Context, perMinute, burst int) *Limiter {
	l := newLimiter(perMinute, burst, time.Now)

	go func() {
		ticker := time.NewTicker(cleanupInterval)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				l.evictIdle()
			}
		}
	}()

	return l
}

func newLimiter(perMinute, burst int, now func() time.Time) *Limiter {
	if burst < 1 {
		burst = 1
	}

	return &Limiter{
		rate:    float64(perMinute) / 60,
		burst:   float64(burst),
		buckets: make(map[string]*bucket),
		now:     now,
	}
}

// Allow reports whether a request from key may proceed now.
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()

	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= maxEntries && now.Sub(l.lastSweep) >= cleanupInterval {
			l.evictIdleLocked(now)
		}

		if len(l.buckets) >= maxEntries {
			key = overflowKey
			b = l.buckets[key]
		}

		if b == nil {
			b = &bucket{tokens: l.startingTokens(now), last: now}
			l.buckets[key] = b
		}
	}

	b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	b.lastSeen = now

	if b.tokens < 1 {
		return false
	}

	b.tokens--

	return true
}

// startingTokens returns the balance for a new bucket. A client that was
// served from the shared overflow bucket must not get a full burst of its own
// the moment a slot frees up, so the balance is capped at what the overflow
// bucket currently holds.
func (l *Limiter) startingTokens(now time.Time) float64 {
	o, ok := l.buckets[overflowKey]
	if !ok {
		return l.burst
	}

	return math.Min(l.burst, o.tokens+now.Sub(o.last).Seconds()*l.rate)
}

func (l *Limiter) evictIdle() {
	l.mu.Lock()
	defer l.mu.Unlock()

	l.evictIdleLocked(l.now())
}

// evictIdleLocked drops entries that have been idle past idleTTL and whose
// bucket has fully refilled, so eviction never hands a client a fresh budget
// early.
func (l *Limiter) evictIdleLocked(now time.Time) {
	l.lastSweep = now

	for key, b := range l.buckets {
		if now.Sub(b.lastSeen) <= idleTTL {
			continue
		}

		if b.tokens+now.Sub(b.last).Seconds()*l.rate >= l.burst {
			delete(l.buckets, key)
		}
	}
}

// ParseTrustedProxies parses a comma-separated list of CIDRs or IP addresses.
// An empty string yields no prefixes. Empty elements and malformed entries are
// errors, so a typo cannot silently disable proxy handling.
func ParseTrustedProxies(value string) ([]netip.Prefix, error) {
	if strings.TrimSpace(value) == "" {
		return nil, nil
	}

	var prefixes []netip.Prefix

	for _, entry := range strings.Split(value, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			return nil, errors.New("empty entry in list")
		}

		if prefix, err := netip.ParsePrefix(entry); err == nil {
			if prefix.Addr().Is4In6() {
				// Peers are unmapped to IPv4 before matching, so a mapped
				// prefix must be expressed as an IPv4 prefix to ever match.
				if prefix.Bits() < 96 {
					return nil, fmt.Errorf("IPv4-mapped CIDR %q must have a prefix length of at least 96", entry)
				}

				prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
			}

			prefixes = append(prefixes, prefix.Masked())

			continue
		}

		addr, err := netip.ParseAddr(entry)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR or IP address %q", entry)
		}

		if addr.Zone() != "" {
			return nil, fmt.Errorf("zone-qualified address %q is not supported", entry)
		}

		addr = addr.Unmap()
		prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
	}

	return prefixes, nil
}

func isTrusted(addr netip.Addr, trusted []netip.Prefix) bool {
	addr = addr.Unmap()

	for _, p := range trusted {
		if p.Contains(addr) {
			return true
		}
	}

	return false
}

// ClientKey returns the rate limiting key for a request. It uses the socket
// peer address. Only when that peer is in trusted does it read
// X-Forwarded-For, walking the chain from the right and skipping trusted
// proxies; the first untrusted address is the client. Malformed chains fall
// back to the peer address. IPv6 addresses are keyed by their /64 prefix so a
// client cannot dodge the limit by rotating addresses within its network.
func ClientKey(r *http.Request, trusted []netip.Prefix) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}

	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}

	client := peer.Unmap()

	if len(trusted) > 0 && isTrusted(client, trusted) {
		client = resolveForwarded(r.Header.Values("X-Forwarded-For"), client, trusted)
	}

	if client.Is6() {
		if p, err := client.Prefix(64); err == nil {
			return p.String()
		}
	}

	return client.String()
}

// resolveForwarded walks the forwarded chain from the right, one hop at a
// time, and stops at the first untrusted address. Hops to its left are
// client-controlled and are never split or parsed.
func resolveForwarded(values []string, fallback netip.Addr, trusted []netip.Prefix) netip.Addr {
	for i := len(values) - 1; i >= 0; i-- {
		rest := values[i]

		for {
			hop := rest
			last := strings.LastIndexByte(rest, ',')

			if last >= 0 {
				hop = rest[last+1:]
			}

			addr, err := netip.ParseAddr(strings.TrimSpace(hop))
			if err != nil {
				return fallback
			}

			addr = addr.Unmap()
			if !isTrusted(addr, trusted) {
				return addr
			}

			if last < 0 {
				break
			}

			rest = rest[:last]
		}
	}

	return fallback
}

// Middleware returns middleware that answers 429 with a Retry-After header
// when the client behind a request has exhausted its bucket. A nil limiter
// disables limiting.
func Middleware(l *Limiter, trusted []netip.Prefix) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if l == nil {
			return next
		}

		retryAfter := strconv.Itoa(int(math.Ceil(1 / l.rate)))

		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !l.Allow(ClientKey(r, trusted)) {
				w.Header().Set("Retry-After", retryAfter)
				http.Error(w, "Too many requests", http.StatusTooManyRequests)

				return
			}

			next.ServeHTTP(w, r)
		})
	}
}
