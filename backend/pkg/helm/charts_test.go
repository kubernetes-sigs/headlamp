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

package helm_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
)

var settings = cli.New()

func TestListChart(t *testing.T) {
	cache := cache.New[interface{}]()
	require.NotNil(t, cache)

	helmHandler, err := helm.NewHandlerWithSettings(cache, settings)
	require.NoError(t, err)

	testAddRepo(t, helmHandler, "headlamp_test_repo", "https://kubernetes-sigs.github.io/headlamp/")

	// list chart request
	listChartsRequest, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts", nil)
	require.NoError(t, err)

	// response recorder
	rr := httptest.NewRecorder()

	helmHandler.ListCharts(rr, listChartsRequest)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), "headlamp_test_repo/headlamp")
	assert.NotContains(t, rr.Body.String(), "non-existing-chart")

	// list chart request with filter
	listChartsRequest, err = http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts?filter=headlamp", nil)
	require.NoError(t, err)

	// response recorder
	rr = httptest.NewRecorder()

	helmHandler.ListCharts(rr, listChartsRequest)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), "headlamp_test_repo/headlamp")
	assert.NotContains(t, rr.Body.String(), "non-existing-chart")
}

func TestListChartReturnsEmptyListForMissingConfig(t *testing.T) {
	cache := cache.New[interface{}]()
	require.NotNil(t, cache)

	customSettings := cli.New()
	storeRoot := t.TempDir()
	customSettings.RepositoryConfig = filepath.Join(storeRoot, "config", "repositories.yaml")
	customSettings.RepositoryCache = filepath.Join(storeRoot, "cache")

	helmHandler, err := helm.NewHandlerWithSettings(cache, customSettings)
	require.NoError(t, err)

	listChartsRequest, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	helmHandler.ListCharts(rr, listChartsRequest)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.JSONEq(t, `{"charts":[]}`, rr.Body.String())

	entries, err := os.ReadDir(storeRoot)
	require.NoError(t, err)

	for _, entry := range entries {
		assert.False(t, strings.HasPrefix(entry.Name(), ".helm-read-snapshot-"))
	}
}

func TestListChartContentType(t *testing.T) {
	ch := cache.New[interface{}]()
	require.NotNil(t, ch)

	helmHandler, err := helm.NewHandlerWithSettings(ch, settings)
	require.NoError(t, err)

	testAddRepo(t, helmHandler, "headlamp_test_repo", "https://kubernetes-sigs.github.io/headlamp/")

	listChartsRequest, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()

	helmHandler.ListCharts(rr, listChartsRequest)

	assert.Equal(t, http.StatusOK, rr.Code)

	// Verify Content-Type header is correctly set.
	assert.Equal(t, "application/json", rr.Header().Get("Content-Type"))
}

func TestListChartReturnsEmptyArrayWhenNoChartsMatch(t *testing.T) {
	tempDir := t.TempDir()
	customSettings := cli.New()
	customSettings.RepositoryConfig = filepath.Join(tempDir, "repositories.yaml")
	customSettings.RepositoryCache = tempDir

	repoYAML := "apiVersion: \"\"\nrepositories:\n- name: local_test_repo\n  url: https://example.com/charts\n"
	require.NoError(t, os.WriteFile(customSettings.RepositoryConfig, []byte(repoYAML), 0o600))

	indexYAML := "apiVersion: v1\nentries:\n  sample:\n" +
		"  - name: sample\n    version: 0.1.0\n    appVersion: 0.1.0\n" +
		"    description: Sample chart\n"
	indexPath := filepath.Join(tempDir, helmpath.CacheIndexFile("local_test_repo"))
	require.NoError(t, os.WriteFile(indexPath, []byte(indexYAML), 0o600))

	helmHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), customSettings)
	require.NoError(t, err)

	req, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts?filter=non-existing-chart", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	helmHandler.ListCharts(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.JSONEq(t, `{"charts":[]}`, rr.Body.String())
}

func TestListChartReturnsEmptyArrayWhenNoRepositoriesAreConfigured(t *testing.T) {
	tempDir := t.TempDir()
	customSettings := cli.New()
	customSettings.RepositoryConfig = filepath.Join(tempDir, "repositories.yaml")
	customSettings.RepositoryCache = tempDir
	require.NoError(t, os.WriteFile(customSettings.RepositoryConfig,
		[]byte("apiVersion: \"\"\nrepositories: []\n"), 0o600))

	helmHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), customSettings)
	require.NoError(t, err)

	req, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	helmHandler.ListCharts(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.JSONEq(t, `{"charts":[]}`, rr.Body.String())
}

func TestListChartReturnsReferenceForUnexpectedErrors(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, settings *cli.EnvSettings)
	}{
		{
			name: "invalid repositories.yaml",
			setup: func(t *testing.T, settings *cli.EnvSettings) {
				t.Helper()
				require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))
			},
		},
		{
			name: "missing repository cache",
			setup: func(t *testing.T, settings *cli.EnvSettings) {
				t.Helper()

				repoYAML := "apiVersion: \"\"\nrepositories:\n- name: missing_cache\n  url: https://example.com/charts\n"
				require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(repoYAML), 0o600))
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			tempDir := t.TempDir()
			customSettings := cli.New()
			customSettings.RepositoryConfig = filepath.Join(tempDir, "repositories.yaml")
			customSettings.RepositoryCache = filepath.Join(tempDir, "cache")
			tc.setup(t, customSettings)

			helmHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), customSettings)
			require.NoError(t, err)

			req, err := http.NewRequestWithContext(context.Background(),
				"GET", "/clusters/minikube/helm/repositories/charts", nil)
			require.NoError(t, err)

			rr := httptest.NewRecorder()
			helmHandler.ListCharts(rr, req)

			assert.Equal(t, http.StatusInternalServerError, rr.Code)
			assert.Regexp(t,
				regexp.MustCompile(`^repository operation failed \(reference: [0-9a-f]{16}\)\n$`),
				rr.Body.String())
			assert.NotContains(t, rr.Body.String(), tempDir)
		})
	}
}

func TestListChartReturnsEmptyArrayInsteadOfNull(t *testing.T) {
	ch := cache.New[interface{}]()
	require.NotNil(t, ch)

	t.Run("no repositories configured", func(t *testing.T) {
		customSettings := cli.New()
		repoConfig := filepath.Join(t.TempDir(), "repositories.yaml")
		require.NoError(t, os.WriteFile(repoConfig, []byte("apiVersion: \"\"\nrepositories: []\n"), 0o600))
		customSettings.RepositoryConfig = repoConfig

		helmHandler, err := helm.NewHandlerWithSettings(ch, customSettings)
		require.NoError(t, err)

		req, err := http.NewRequestWithContext(context.Background(),
			"GET", "/clusters/minikube/helm/repositories/charts", nil)
		require.NoError(t, err)

		rr := httptest.NewRecorder()
		helmHandler.ListCharts(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.JSONEq(t, `{"charts":[]}`, rr.Body.String())
	})

	t.Run("filter matches no charts", func(t *testing.T) {
		tempDir := t.TempDir()
		customSettings := cli.New()
		customSettings.RepositoryConfig = filepath.Join(tempDir, "repositories.yaml")
		customSettings.RepositoryCache = tempDir

		repoYAML := "apiVersion: \"\"\nrepositories:\n- name: local_test_repo\n  url: https://example.com/charts\n"
		require.NoError(t, os.WriteFile(customSettings.RepositoryConfig, []byte(repoYAML), 0o600))

		indexYAML := "apiVersion: v1\nentries:\n  headlamp:\n" +
			"  - name: headlamp\n    version: 0.1.0\n    appVersion: 0.1.0\n" +
			"    description: Headlamp chart\n"
		indexPath := filepath.Join(tempDir, helmpath.CacheIndexFile("local_test_repo"))
		require.NoError(t, os.WriteFile(indexPath, []byte(indexYAML), 0o600))

		helmHandler, err := helm.NewHandlerWithSettings(ch, customSettings)
		require.NoError(t, err)

		req, err := http.NewRequestWithContext(context.Background(),
			"GET", "/clusters/minikube/helm/repositories/charts?filter=non-existing-chart", nil)
		require.NoError(t, err)

		rr := httptest.NewRecorder()
		helmHandler.ListCharts(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.JSONEq(t, `{"charts":[]}`, rr.Body.String())
	})
}
