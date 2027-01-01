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

package ratelimit

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()

	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.t = c.t.Add(d)
}

func TestLimiterBurstRefillAndIsolation(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(60, 3, clock.now) // 1 token per second

	for i := 0; i < 3; i++ {
		assert.True(t, l.Allow("a"), "burst request %d", i)
	}

	assert.False(t, l.Allow("a"))
	assert.True(t, l.Allow("b"), "other clients are unaffected")

	clock.advance(time.Second)
	assert.True(t, l.Allow("a"))
	assert.False(t, l.Allow("a"))

	clock.advance(time.Hour)

	for i := 0; i < 3; i++ {
		assert.True(t, l.Allow("a"), "tokens cap at burst")
	}

	assert.False(t, l.Allow("a"))
}

func TestLimiterEvictsIdleEntries(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(60, 3, clock.now)

	l.Allow("a")
	clock.advance(idleTTL / 2)
	l.Allow("b")
	clock.advance(idleTTL/2 + time.Second)
	l.evictIdle()

	l.mu.Lock()
	defer l.mu.Unlock()

	assert.NotContains(t, l.buckets, "a")
	assert.Contains(t, l.buckets, "b")
}

func TestLimiterKeepsIdleEntryUntilRefilled(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(1, 30, clock.now) // refilling the burst takes 30 minutes

	for i := 0; i < 30; i++ {
		require.True(t, l.Allow("a"))
	}

	clock.advance(idleTTL + time.Minute)
	l.evictIdle()

	l.mu.Lock()
	assert.Contains(t, l.buckets, "a", "exhausted bucket must not be evicted before it refills")
	l.mu.Unlock()

	clock.advance(30 * time.Minute)
	l.evictIdle()

	l.mu.Lock()
	defer l.mu.Unlock()

	assert.NotContains(t, l.buckets, "a")
}

func TestLimiterBoundsEntries(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(60, 1, clock.now)

	for i := 0; i < maxEntries; i++ {
		l.Allow(fmt.Sprintf("k%d", i))
	}

	assert.True(t, l.Allow("new1"), "first overflow request uses the shared bucket")
	assert.False(t, l.Allow("new2"), "overflow clients share one bucket")

	l.mu.Lock()
	assert.LessOrEqual(t, len(l.buckets), maxEntries+1)
	l.mu.Unlock()

	clock.advance(idleTTL + time.Minute)
	assert.True(t, l.Allow("fresh"), "idle entries are reclaimed when full")
}

func TestLimiterConcurrent(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(60, 100, clock.now)

	var wg sync.WaitGroup

	var allowed sync.Map

	for g := 0; g < 20; g++ {
		wg.Add(1)

		go func(g int) {
			defer wg.Done()

			for i := 0; i < 10; i++ {
				if l.Allow("shared") {
					allowed.Store([2]int{g, i}, true)
				}
			}
		}(g)
	}

	wg.Wait()

	count := 0

	allowed.Range(func(_, _ any) bool { count++; return true })
	assert.Equal(t, 100, count)
}

func TestLimiterReclaimedSlotDoesNotResetOverflowBudget(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(1, 30, clock.now) // 30 tokens refill over 30 minutes

	for i := 0; i < maxEntries; i++ {
		l.Allow(fmt.Sprintf("k%d", i))
	}

	clock.advance(9*time.Minute + 30*time.Second)

	for i := 0; i < 30; i++ {
		require.True(t, l.Allow(fmt.Sprintf("o%d", i)), "overflow request %d", i)
	}

	require.False(t, l.Allow("o-extra"), "overflow bucket is depleted")

	clock.advance(time.Minute + 6*time.Second)

	allowed := 0

	for i := 0; i < 30; i++ {
		if l.Allow("fresh") {
			allowed++
		}
	}

	assert.LessOrEqual(t, allowed, 2, "a reclaimed slot must not grant a full burst while overflow is depleted")

	l.mu.Lock()
	assert.Contains(t, l.buckets, "fresh")
	l.mu.Unlock()
}

func TestParseTrustedProxies(t *testing.T) {
	got, err := ParseTrustedProxies("10.0.0.0/8, 192.168.1.5,::1")
	require.NoError(t, err)
	assert.Len(t, got, 3)

	got, err = ParseTrustedProxies("")
	require.NoError(t, err)
	assert.Empty(t, got)

	got, err = ParseTrustedProxies("::ffff:10.0.0.0/104")
	require.NoError(t, err)
	assert.Equal(t, []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}, got)

	_, err = ParseTrustedProxies("::ffff:0.0.0.0/64")
	assert.Error(t, err)

	badEntries := []string{
		"fe80::1%eth0", "fe80::1%eth0/64", "nope", "10.0.0.0/33", ",", "10.0.0.0/8,", "10.0.0.1,,10.0.0.2",
	}

	for _, bad := range badEntries {
		_, err := ParseTrustedProxies(bad)
		assert.Error(t, err, bad)
	}
}

func TestClientKey(t *testing.T) {
	trusted, err := ParseTrustedProxies("10.0.0.0/8")
	require.NoError(t, err)

	tests := []struct {
		name    string
		remote  string
		xff     []string
		trusted []netip.Prefix
		want    string
	}{
		{"socket peer", "203.0.113.7:1234", nil, nil, "203.0.113.7"},
		{"xff ignored without trusted proxies", "203.0.113.7:1234", []string{"1.1.1.1"}, nil, "203.0.113.7"},
		{"xff ignored from untrusted peer", "203.0.113.7:1234", []string{"1.1.1.1"}, trusted, "203.0.113.7"},
		{"trusted peer uses xff", "10.1.1.1:80", []string{"198.51.100.9"}, trusted, "198.51.100.9"},
		{"spoofed leftmost value ignored", "10.1.1.1:80", []string{"6.6.6.6, 198.51.100.9"}, trusted, "198.51.100.9"},
		{"trusted hops skipped", "10.1.1.1:80", []string{"198.51.100.9, 10.2.2.2"}, trusted, "198.51.100.9"},
		{
			"garbage left of the client ignored", "10.1.1.1:80",
			[]string{"garbage, 198.51.100.9, 10.2.2.2"},
			trusted, "198.51.100.9",
		},
		{
			"garbage right of the client falls back", "10.1.1.1:80",
			[]string{"198.51.100.9, garbage, 10.2.2.2"},
			trusted, "10.1.1.1",
		},
		{
			"trusted hops across header lines", "10.1.1.1:80",
			[]string{"198.51.100.9", "10.3.3.3, 10.2.2.2"},
			trusted, "198.51.100.9",
		},
		{"multiple header lines", "10.1.1.1:80", []string{"6.6.6.6", "198.51.100.9"}, trusted, "198.51.100.9"},
		{"malformed chain falls back", "10.1.1.1:80", []string{"garbage"}, trusted, "10.1.1.1"},
		{"all trusted falls back", "10.1.1.1:80", []string{"10.2.2.2"}, trusted, "10.1.1.1"},
		{"no xff from trusted peer", "10.1.1.1:80", nil, trusted, "10.1.1.1"},
		{"ipv6 keyed by /64", "[2001:db8:1:2:aaaa::1]:80", nil, nil, "2001:db8:1:2::/64"},
		{"ipv4 mapped", "[::ffff:203.0.113.7]:80", nil, nil, "203.0.113.7"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", http.NoBody)
			req.RemoteAddr = tt.remote

			for _, v := range tt.xff {
				req.Header.Add("X-Forwarded-For", v)
			}

			assert.Equal(t, tt.want, ClientKey(req, tt.trusted))
		})
	}
}

func TestMiddleware(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(60, 2, clock.now)
	h := Middleware(l, nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	do := func(remote string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", http.NoBody)
		req.RemoteAddr = remote
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		return rec
	}

	assert.Equal(t, http.StatusNoContent, do("203.0.113.1:1").Code)
	assert.Equal(t, http.StatusNoContent, do("203.0.113.1:2").Code)

	rec := do("203.0.113.1:3")
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "1", rec.Header().Get("Retry-After"))
	assert.Equal(t, http.StatusNoContent, do("203.0.113.2:1").Code)
}

func TestMiddlewareNilLimiterDisabled(t *testing.T) {
	h := Middleware(nil, nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	for i := 0; i < 100; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", http.NoBody))
		require.Equal(t, http.StatusNoContent, rec.Code)
	}
}
