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
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
)

// newIsolatedChartSettings returns helm settings rooted in temporary
// directories, so chart tests neither read nor write the user's real helm
// configuration and repository caches.
func newIsolatedChartSettings(t *testing.T) *cli.EnvSettings {
	t.Helper()

	configHome := t.TempDir()
	cacheHome := t.TempDir()

	t.Setenv("HELM_CONFIG_HOME", configHome)
	t.Setenv("HELM_CACHE_HOME", cacheHome)
	// Helm gives the repository-specific variables precedence over the home
	// directories, so pin them as well to stay off the user's real files.
	t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(configHome, "repositories.yaml"))
	t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(cacheHome, "repository"))

	return cli.New()
}

func TestListChart(t *testing.T) {
	settings := newIsolatedChartSettings(t)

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

func TestListChartReturnsErrorWithoutSuccessPayload(t *testing.T) {
	cache := cache.New[interface{}]()
	require.NotNil(t, cache)

	customSettings := cli.New()
	customSettings.RepositoryConfig = filepath.Join(t.TempDir(), "missing", "repositories.yaml")

	helmHandler, err := helm.NewHandlerWithSettings(cache, customSettings)
	require.NoError(t, err)

	listChartsRequest, err := http.NewRequestWithContext(context.Background(),
		"GET", "/clusters/minikube/helm/repositories/charts", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	helmHandler.ListCharts(rr, listChartsRequest)

	assert.Equal(t, http.StatusInternalServerError, rr.Code)
	assert.NotContains(t, rr.Body.String(), "\"charts\"")
}

func TestListChartContentType(t *testing.T) {
	ch := cache.New[interface{}]()
	require.NotNil(t, ch)

	settings := newIsolatedChartSettings(t)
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
