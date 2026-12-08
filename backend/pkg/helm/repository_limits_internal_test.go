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
	"bytes"
	"context"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/time/rate"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

// setRepositoryFailurePacing overrides the failure delay and jitter for one
// test and restores them afterwards.
func setRepositoryFailurePacing(t *testing.T, delay, jitter time.Duration) {
	t.Helper()

	previousDelay, previousJitter := repositoryFailureDelay.Load(), repositoryFailureJitter
	repositoryFailureJitter = jitter

	repositoryFailureDelay.Store(int64(delay))

	t.Cleanup(func() {
		repositoryFailureJitter = previousJitter

		repositoryFailureDelay.Store(previousDelay)
	})
}

func timedAddRepo(t *testing.T, repositoryName, repositoryURL string) (*httptest.ResponseRecorder, time.Duration) {
	t.Helper()

	settings := newIsolatedEnvSettings(t)
	start := time.Now()
	rr := callAddRepo(t, settings, repositoryName, repositoryURL)

	return rr, time.Since(start)
}

func TestRepositoryFailurePacingDelaysIndexFailures(t *testing.T) {
	setRepositoryFailurePacing(t, 300*time.Millisecond, 0)

	rr, elapsed := timedAddRepo(t, "example", closedServerURL(t))
	assertStandardIndexFailure(t, rr)
	assert.GreaterOrEqual(t, elapsed, 300*time.Millisecond)
	assert.Less(t, elapsed, 600*time.Millisecond)
}

func TestRepositoryFailurePacingDelaysUpdateFailures(t *testing.T) {
	setRepositoryFailurePacing(t, 300*time.Millisecond, 0)

	settings, _ := seedMutableRepository(t)
	start := time.Now()
	rr := callUpdateRepo(t, settings, "mutable", closedServerURL(t))

	assertStandardIndexFailure(t, rr)
	assert.GreaterOrEqual(t, time.Since(start), 300*time.Millisecond)
}

func TestRepositoryFailurePacingDelaysDependencyRefreshFailures(t *testing.T) {
	setRepositoryFailurePacing(t, 300*time.Millisecond, 0)

	h := newDependencyTestHandler(t)
	chartPath := newDependencyChart(t, closedServerURL(t))

	start := time.Now()
	err := loadDependencyChart(t, h, chartPath)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, err, &indexErr)
	assert.GreaterOrEqual(t, time.Since(start), 300*time.Millisecond)
}

func TestRepositoryFailurePacingEndsAtChartDeadline(t *testing.T) {
	setRepositoryFailurePacing(t, 5*time.Second, 0)

	h := newDependencyTestHandler(t)
	chartPath := newDependencyChart(t, closedServerURL(t))

	loaded, err := loader.Load(chartPath)
	require.NoError(t, err)

	start := time.Now()
	err = h.updateChartDependencies(
		loaded,
		action.ChartPathOptions{},
		chartPath,
		true,
		h.EnvSettings,
		"install",
		"team-a",
		chartPath,
		"release",
		time.Now().Add(300*time.Millisecond),
	)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, err, &indexErr)
	assert.Less(t, time.Since(start), 2*time.Second)
}

func TestDependencyRepositoryRefreshNeeded(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	seedRepositoryEntry(t, settings, &repo.Entry{Name: "configured", URL: "https://charts.example/"})

	tests := []struct {
		name       string
		repository string
		want       bool
	}{
		{name: "no repository", repository: "", want: false},
		{name: "local chart", repository: "file://../child", want: false},
		{name: "OCI registry", repository: "oci://registry.example/charts", want: false},
		{name: "configured alias", repository: "@configured", want: true},
		{name: "unconfigured URL", repository: "https://other.example/", want: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dependencies := []*chart.Dependency{{Name: "child", Repository: tc.repository}}
			assert.Equal(t, tc.want, dependencyRepositoryRefreshNeeded(dependencies, settings))
		})
	}

	t.Run("unreadable repository file", func(t *testing.T) {
		broken := newIsolatedEnvSettings(t)
		require.NoError(t, os.WriteFile(broken.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

		dependencies := []*chart.Dependency{{Name: "child", Repository: "file://../child"}}
		assert.True(t, dependencyRepositoryRefreshNeeded(dependencies, broken))
	})
}

func TestRepositoryFailurePacingSkipsSuccessAndValidation(t *testing.T) {
	setRepositoryFailurePacing(t, 300*time.Millisecond, 0)

	server := newStaticRepositoryServer(t, http.StatusOK, []byte("apiVersion: v1\nentries: {}\n"))
	rr, elapsed := timedAddRepo(t, "example", server.URL)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Less(t, elapsed, 300*time.Millisecond)

	rr, elapsed = timedAddRepo(t, "../x", server.URL)
	assert.Equal(t, http.StatusBadRequest, rr.Code)
	assert.Less(t, elapsed, 300*time.Millisecond)

	settings := newIsolatedEnvSettings(t)
	start := time.Now()
	rr = callUpdateRepo(t, settings, "missing", server.URL)
	assert.Equal(t, http.StatusNotFound, rr.Code)
	assert.Less(t, time.Since(start), 300*time.Millisecond)
}

func TestRepositoryFailurePacingStopsWhenRequestEnds(t *testing.T) {
	setRepositoryFailurePacing(t, 5*time.Second, 0)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	req := httptest.NewRequestWithContext(
		ctx,
		http.MethodPost,
		"/clusters/minikube/helm/repositories",
		bytes.NewReader([]byte(`{"name":"example","url":"`+closedServerURL(t)+`"}`)),
	)
	rr := httptest.NewRecorder()
	h := &Handler{EnvSettings: newIsolatedEnvSettings(t)}

	time.AfterFunc(100*time.Millisecond, cancel)

	start := time.Now()

	h.AddRepo(rr, req)

	assert.Less(t, time.Since(start), 2*time.Second)
	assertStandardIndexFailure(t, rr)
}

func TestRepositoryFailurePacingDisabled(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 250*time.Millisecond)

	rr, elapsed := timedAddRepo(t, "example", closedServerURL(t))
	assertStandardIndexFailure(t, rr)
	assert.Less(t, elapsed, 200*time.Millisecond)
}

func TestRandomJitterStaysInRange(t *testing.T) {
	assert.Zero(t, randomJitter(0))
	assert.Zero(t, randomJitter(-time.Second))

	for range 100 {
		jitter := randomJitter(10 * time.Millisecond)
		require.GreaterOrEqual(t, jitter, time.Duration(0))
		require.Less(t, jitter, 10*time.Millisecond)
	}
}

// setRepositoryFailureLimits installs a fresh limiter with the given rate and
// burst for one test, with pacing disabled, and restores the defaults
// afterwards.
func setRepositoryFailureLimits(t *testing.T, limit rate.Limit, burst int) {
	t.Helper()

	setRepositoryFailurePacing(t, 0, 0)

	previous := repoFailures.Swap(newRepositoryFailureLimiter(limit, burst))

	t.Cleanup(func() { repoFailures.Store(previous) })
}

func newCountingRepositoryServer(t *testing.T, status int, body string) (*httptest.Server, *atomic.Int32) {
	t.Helper()

	var requests atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)

	return server, &requests
}

func assertThrottled(t *testing.T, rr *httptest.ResponseRecorder, want *repositoryThrottleError) {
	t.Helper()

	assert.Equal(t, http.StatusTooManyRequests, rr.Code)
	assert.Equal(t, want.retryAfter, rr.Header().Get("Retry-After"))
	assert.Equal(t, want.message+"\n", rr.Body.String())
}

func assertTooManyRepositoryFailures(t *testing.T, rr *httptest.ResponseRecorder) {
	t.Helper()

	assert.Equal(t, "60", rr.Header().Get("Retry-After"))
	assertThrottled(t, rr, errTooManyRepositoryFailures)
}

func TestRepositoryFailureLimitRejectsAfterBurst(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 3)

	settings := newIsolatedEnvSettings(t)
	server, requests := newCountingRepositoryServer(t, http.StatusNotFound, "")

	for range 3 {
		assertStandardIndexFailure(t, callAddRepo(t, settings, "example", server.URL))
	}

	assertTooManyRepositoryFailures(t, callAddRepo(t, settings, "example", server.URL))
	assertTooManyRepositoryFailures(t, callUpdateRepo(t, settings, "example", server.URL))
	assert.Equal(t, int32(3), requests.Load())
}

func TestRepositoryFailureLimitCountsOnlyIndexFailures(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 2)

	settings := newIsolatedEnvSettings(t)
	failing, _ := newCountingRepositoryServer(t, http.StatusNotFound, "")
	valid, _ := newCountingRepositoryServer(t, http.StatusOK, "apiVersion: v1\nentries: {}\n")

	assertStandardIndexFailure(t, callAddRepo(t, settings, "example", failing.URL))

	for range 3 {
		assert.Equal(t, http.StatusOK, callAddRepo(t, settings, "example", valid.URL).Code)
		assert.Equal(t, http.StatusBadRequest, callAddRepo(t, settings, "../x", valid.URL).Code)
		assert.Equal(t, http.StatusNotFound, callUpdateRepo(t, settings, "missing", valid.URL).Code)
	}

	assertStandardIndexFailure(t, callAddRepo(t, settings, "example", failing.URL))
	assertTooManyRepositoryFailures(t, callAddRepo(t, settings, "example", valid.URL))
}

func TestRepositoryFailureLimitIsPerUser(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)

	baseDir := t.TempDir()
	baseSettings := cli.New()
	baseSettings.RepositoryConfig = filepath.Join(baseDir, "repositories.yaml")
	baseSettings.RepositoryCache = filepath.Join(baseDir, "cache")

	baseHandler, err := NewHandlerWithSettings(newTestCache(), baseSettings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	t.Cleanup(alice.ReleaseUser)

	bob, err := baseHandler.ForUser("bob", false)
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)

	require.NotEqual(t, alice.failureLimitKey(), bob.failureLimitKey())

	failingURL := closedServerURL(t)
	addAs := func(h *Handler) *httptest.ResponseRecorder {
		return callRepositoryHandler(t, h.AddRepo, http.MethodPost, "example", failingURL)
	}

	assertStandardIndexFailure(t, addAs(alice))
	assertTooManyRepositoryFailures(t, addAs(alice))
	assertStandardIndexFailure(t, addAs(bob))
	assertTooManyRepositoryFailures(t, addAs(bob))
}

func TestRepositoryFailureLimitCountsAttemptsInFlight(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 2)

	limiter := repoFailures.Load()

	finishFirst, err := limiter.begin("key")
	require.NoError(t, err)

	finishSecond, err := limiter.begin("key")
	require.NoError(t, err)

	_, err = limiter.begin("key")
	require.ErrorIs(t, err, errTooManyRepositoryRequests)

	finishFirst(false)
	finishFirst(false)

	finishThird, err := limiter.begin("key")
	require.NoError(t, err)

	finishSecond(true)
	finishThird(true)

	_, err = limiter.begin("key")
	require.ErrorIs(t, err, errTooManyRepositoryFailures)
}

func TestRepositoryFailureLimitReportsRequestsInProgress(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)

	started := make(chan struct{})
	release := make(chan struct{})

	var once sync.Once

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		once.Do(func() { close(started) })
		<-release

		_, _ = w.Write([]byte("apiVersion: v1\nentries: {}\n"))
	}))
	t.Cleanup(server.Close)

	settings := newIsolatedEnvSettings(t)
	first := make(chan int, 1)

	go func() { first <- callAddRepo(t, settings, "first", server.URL).Code }()

	<-started
	assertThrottled(t, callAddRepo(t, settings, "second", server.URL), errTooManyRepositoryRequests)

	close(release)
	assert.Equal(t, http.StatusOK, <-first)
}

func TestRepositoryFailureLimitCoversDependencyRefresh(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)

	server, requests := newCountingRepositoryServer(t, http.StatusNotFound, "")
	h := newDependencyTestHandler(t)
	chartPath := newDependencyChart(t, server.URL)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, loadDependencyChart(t, h, chartPath), &indexErr)
	require.ErrorIs(t, loadDependencyChart(t, h, chartPath), errTooManyRepositoryFailures)

	status, err := h.getReleaseStatusForNamespace("install", "team-a", "release")
	require.NoError(t, err)
	require.NotNil(t, status.Err)
	assert.Equal(t, errTooManyRepositoryFailures.Error(), *status.Err)

	assertTooManyRepositoryFailures(t, callRepositoryHandler(t, h.AddRepo, http.MethodPost, "example", server.URL))
	assert.Equal(t, int32(1), requests.Load())
}

func TestRepositoryFailureLimiterIsBounded(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)
	setLimiterCapacity(t, 5)

	limiter := repoFailures.Load()

	for index := range 20 {
		finish, err := limiter.begin(fmt.Sprintf("key-%d", index))
		require.NoError(t, err)
		finish(false)

		require.LessOrEqual(t, len(limiterKeys(limiter)), 5)
	}
}

// setLimiterCapacity sets the limiter's table size for one test.
func setLimiterCapacity(t *testing.T, maxEntries int) {
	t.Helper()

	previousMax := repositoryLimiterMax
	repositoryLimiterMax = maxEntries

	t.Cleanup(func() { repositoryLimiterMax = previousMax })
}

func limiterKeys(limiter *repositoryFailureLimiter) []string {
	limiter.mu.Lock()
	defer limiter.mu.Unlock()

	return slices.Sorted(maps.Keys(limiter.entries))
}

func TestRepositoryFailureLimiterEvictsOnlyEntriesWithFullBudget(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 2)
	setLimiterCapacity(t, 3)

	limiter := repoFailures.Load()

	_, err := limiter.begin("running")
	require.NoError(t, err)

	finishFailed, err := limiter.begin("failed")
	require.NoError(t, err)
	finishFailed(true)

	finishSucceeded, err := limiter.begin("succeeded")
	require.NoError(t, err)
	finishSucceeded(false)

	_, err = limiter.begin("new")
	require.NoError(t, err)

	assert.Equal(t, []string{"failed", "new", "running"}, limiterKeys(limiter))
}

func TestRepositoryFailureLimiterRejectsNewKeysWhenFull(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 2)
	setLimiterCapacity(t, 2)

	limiter := repoFailures.Load()

	finishRunning, err := limiter.begin("running")
	require.NoError(t, err)

	finishFailed, err := limiter.begin("failed")
	require.NoError(t, err)
	finishFailed(true)

	_, err = limiter.begin("new")
	require.ErrorIs(t, err, errTooManyRepositoryRequests)
	assert.Equal(t, []string{"failed", "running"}, limiterKeys(limiter))

	// The running key keeps one bucket, so its attempts share one budget.
	finishSecond, err := limiter.begin("running")
	require.NoError(t, err)

	_, err = limiter.begin("running")
	require.ErrorIs(t, err, errTooManyRepositoryRequests)

	finishRunning(true)
	finishSecond(true)

	_, err = limiter.begin("running")
	require.ErrorIs(t, err, errTooManyRepositoryFailures)

	_, err = limiter.begin("failed")
	require.NoError(t, err)
}

func TestRepositoryFailureLimitSkipsLocalDependencies(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)

	h := newDependencyTestHandler(t)
	limiter := repoFailures.Load()

	finish, err := limiter.begin(h.failureLimitKey())
	require.NoError(t, err)
	finish(true)

	_, err = limiter.begin(h.failureLimitKey())
	require.ErrorIs(t, err, errTooManyRepositoryFailures)

	chartPath := newDependencyChart(t, "file://../child")
	childPath := filepath.Join(filepath.Dir(chartPath), "child")
	require.NoError(t, os.MkdirAll(childPath, privateRepositoryFolderMode))
	require.NoError(t, os.WriteFile(
		filepath.Join(childPath, "Chart.yaml"),
		[]byte("apiVersion: v2\nname: child\nversion: 1.0.0\n"),
		privateRepositoryFileMode,
	))

	require.NoError(t, loadDependencyChart(t, h, chartPath))
	assert.FileExists(t, filepath.Join(chartPath, "charts", "child-1.0.0.tgz"))
}

func TestRepositoryFailuresUseSameResponseShape(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 100)

	oversized := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.FormatInt(maxRepositoryIndexBytes+1, 10))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(oversized.Close)

	repositoryURLs := []string{
		closedServerURL(t),
		newStaticRepositoryServer(t, http.StatusNotFound, nil).URL,
		newStaticRepositoryServer(t, http.StatusOK, []byte("foo: bar\n")).URL,
		unresolvableHostURL,
		oversized.URL,
	}

	var wantHeaderKeys []string

	for _, repositoryURL := range repositoryURLs {
		rr := callAddRepo(t, newIsolatedEnvSettings(t), "example", repositoryURL)
		assertStandardIndexFailure(t, rr)

		headerKeys := slices.Sorted(maps.Keys(rr.Header()))
		if wantHeaderKeys == nil {
			wantHeaderKeys = headerKeys
		}

		assert.Equal(t, wantHeaderKeys, headerKeys)
	}
}

func TestConfigureRepositoryFailureLimits(t *testing.T) {
	setRepositoryFailureLimits(t, rate.Every(time.Hour), 1)

	finish, err := repoFailures.Load().begin("key")
	require.NoError(t, err)
	finish(true)

	ConfigureRepositoryFailureLimits(rate.Limit(2), 4, 3*time.Second)

	limiter := repoFailures.Load()
	assert.InDelta(t, 2, float64(limiter.limit), 0)
	assert.Equal(t, 4, limiter.burst)
	assert.Equal(t, int64(3*time.Second), repositoryFailureDelay.Load())

	for range 4 {
		finish, err := limiter.begin("key")
		require.NoError(t, err)
		finish(true)
	}

	_, err = limiter.begin("key")
	require.ErrorIs(t, err, errTooManyRepositoryFailures)
}
