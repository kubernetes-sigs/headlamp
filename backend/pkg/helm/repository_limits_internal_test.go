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
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chart/loader"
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
