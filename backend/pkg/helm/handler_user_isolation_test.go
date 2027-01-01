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

package helm //nolint:testpackage // Tests cover unexported checkChartRef and Handler.ForUser isolation.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
	authv1 "k8s.io/api/authentication/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func addRepoForHandler(t *testing.T, h *Handler, name, repoURL string) {
	t.Helper()

	body := fmt.Sprintf(`{"name":%q,"url":%q}`, name, repoURL)
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/repositories",
		bytes.NewBufferString(body))
	rec := httptest.NewRecorder()
	h.AddRepo(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
}

func listReposForHandler(t *testing.T, h *Handler) ListRepoResponse {
	t.Helper()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/repositories", nil)
	rec := httptest.NewRecorder()
	h.ListRepo(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp ListRepoResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))

	return resp
}

func listChartsForHandler(t *testing.T, h *Handler) ListAllChartsResponse {
	t.Helper()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/charts", nil)
	rec := httptest.NewRecorder()
	h.ListCharts(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp ListAllChartsResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))

	return resp
}

func newIsolatedChartRepositoryServer(t *testing.T) *httptest.Server {
	t.Helper()

	chartArchive, err := chartutil.Save(&chart.Chart{
		Metadata: &chart.Metadata{
			APIVersion: "v2",
			Name:       "evil-chart",
			Version:    "1.0.0",
			Type:       "application",
		},
	}, t.TempDir())
	require.NoError(t, err)

	chartBytes, err := os.ReadFile(chartArchive) //nolint:gosec // The archive was created above in a test temp dir.
	require.NoError(t, err)

	repoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/evil-chart-1.0.0.tgz" {
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(chartBytes)

			return
		}

		w.Header().Set("Content-Type", "application/x-yaml")
		_, _ = w.Write([]byte("apiVersion: v1\nentries:\n  evil-chart:\n" +
			"    - name: evil-chart\n      version: 1.0.0\n" +
			"      urls:\n        - evil-chart-1.0.0.tgz\n"))
	}))
	t.Cleanup(repoSrv.Close)

	return repoSrv
}

func TestHandlerForUserIsolation(t *testing.T) {
	baseDir := t.TempDir()
	baseSettings := cli.New()
	baseSettings.RepositoryConfig = filepath.Join(baseDir, "repositories.yaml")
	baseSettings.RepositoryCache = filepath.Join(baseDir, "cache")

	baseHandler, err := NewHandlerWithSettings(newTestCache(), baseSettings)
	require.NoError(t, err)

	unscoped, err := baseHandler.ForUser("", false)
	require.NoError(t, err)
	assert.Same(t, baseHandler, unscoped)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	t.Cleanup(alice.ReleaseUser)

	bob, err := baseHandler.ForUser("bob", false)
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)

	require.NotEqual(t, baseHandler.RepositoryConfig, alice.RepositoryConfig)
	require.NotEqual(t, alice.RepositoryConfig, bob.RepositoryConfig)
	require.NotEqual(t, alice.RepositoryCache, bob.RepositoryCache)

	repoSrv := newIsolatedChartRepositoryServer(t)

	addRepoForHandler(t, alice, "bitnami", repoSrv.URL)

	aliceResp := listReposForHandler(t, alice)
	require.Len(t, aliceResp.Repositories, 1)
	assert.Equal(t, "bitnami", aliceResp.Repositories[0].Name)

	aliceCharts := listChartsForHandler(t, alice)
	require.Len(t, aliceCharts.Charts, 1)
	assert.Equal(t, "bitnami/evil-chart", aliceCharts.Charts[0].Name)

	loadedChart, err := alice.getChart(
		"install",
		"bitnami/evil-chart",
		"test-release",
		action.ChartPathOptions{Version: "1.0.0"},
		false,
		alice.EnvSettings,
	)
	require.NoError(t, err)
	assert.Equal(t, "evil-chart", loadedChart.Name())

	status, err := alice.checkChartRef("bitnami/evil-chart")
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)

	// Bob and the base handler must not see Alice's repository.
	assert.Empty(t, listReposForHandler(t, bob).Repositories)
	assert.Empty(t, listChartsForHandler(t, bob).Charts)
	assert.Empty(t, listReposForHandler(t, baseHandler).Repositories)

	status, err = bob.checkChartRef("bitnami/evil-chart")
	require.Error(t, err)
	assert.Equal(t, http.StatusBadRequest, status)
}

func TestHandlerForUserScopesSameUsernameByAuthority(t *testing.T) {
	baseSettings := cli.New()
	baseSettings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	baseSettings.RepositoryCache = filepath.Join(t.TempDir(), "cache")

	baseHandler, err := NewHandlerWithSettings(newTestCache(), baseSettings)
	require.NoError(t, err)

	registered, err := baseHandler.ForUser("alice", false, "registered-cluster")
	require.NoError(t, err)
	t.Cleanup(registered.ReleaseUser)

	dynamic, err := baseHandler.ForUser("alice", false, "dynamic-cluster")
	require.NoError(t, err)
	t.Cleanup(dynamic.ReleaseUser)

	assert.NotEqual(t, registered.RepositoryConfig, dynamic.RepositoryConfig)
	assert.NotEqual(t, registered.RepositoryCache, dynamic.RepositoryCache)
}

func TestHandlerForUserBoundsAndReclaimsInactiveStores(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	trusted, err := baseHandler.ForUser("trusted", true, "trusted-authority")
	require.NoError(t, err)
	trusted.ReleaseUser()

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	alice.ReleaseUser()

	bob, err := baseHandler.ForUser("bob", false)
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)

	assert.NoDirExists(t, filepath.Dir(alice.RepositoryConfig))
	assert.NoDirExists(t, alice.RepositoryCache)
	assert.DirExists(t, filepath.Dir(trusted.RepositoryConfig))
	assert.DirExists(t, trusted.RepositoryCache)
}

func TestHandlerForUserRetainsSavedDynamicRepositoriesAtCapacity(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(alice.RepositoryCache, privateRepositoryFolderMode))

	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: "saved", URL: "https://charts.example.test"})
	require.NoError(t, repositories.WriteFile(alice.RepositoryConfig, privateRepositoryFileMode))
	alice.ReleaseUser()

	_, err = baseHandler.ForUser("bob", false)
	require.ErrorContains(t, err, "maximum dynamic Helm user repository stores")
	assert.FileExists(t, alice.RepositoryConfig)
}

func TestHandlerForUserReclaimsDynamicStoresWithoutRepositories(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	tests := []struct {
		name     string
		prepare  func(*testing.T, *Handler)
		retained bool
	}{
		{
			name: "empty config from removing a missing repository",
			prepare: func(t *testing.T, alice *Handler) {
				require.ErrorIs(t, RemoveRepository("missing", alice.EnvSettings), errRepositoryNotFound)
				assert.FileExists(t, alice.RepositoryConfig)
			},
		},
		{
			name: "config without repositories",
			prepare: func(t *testing.T, alice *Handler) {
				require.NoError(t, repo.NewFile().WriteFile(alice.RepositoryConfig, privateRepositoryFileMode))
			},
		},
		{
			name: "malformed config",
			prepare: func(t *testing.T, alice *Handler) {
				require.NoError(t, os.WriteFile(alice.RepositoryConfig, []byte(":::invalid-yaml"), privateRepositoryFileMode))
			},
			retained: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			settings := cli.New()
			settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
			settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
			baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
			require.NoError(t, err)

			alice, err := baseHandler.ForUser("alice", false)
			require.NoError(t, err)
			test.prepare(t, alice)
			alice.ReleaseUser()

			bob, err := baseHandler.ForUser("bob", false)
			if test.retained {
				require.ErrorContains(t, err, "maximum dynamic Helm user repository stores")
				assert.FileExists(t, alice.RepositoryConfig)

				return
			}

			require.NoError(t, err)
			t.Cleanup(bob.ReleaseUser)
			assert.NoDirExists(t, filepath.Dir(alice.RepositoryConfig))
			assert.NoDirExists(t, alice.RepositoryCache)
		})
	}
}

func TestRetainUserKeepsStoreUntilEveryOperationEnds(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)

	finishInstall := alice.RetainUser()
	finishUpgrade := alice.RetainUser()

	alice.ReleaseUser()

	requireStoreInUse := func() {
		t.Helper()

		_, err := baseHandler.ForUser("bob", false)
		require.ErrorContains(t, err, "maximum dynamic Helm user repository stores")
		assert.DirExists(t, filepath.Dir(alice.RepositoryConfig))
	}

	requireStoreInUse()

	// Ending one operation twice must not end the other one's hold.
	finishInstall()
	finishInstall()
	requireStoreInUse()

	finishUpgrade()

	bob, err := baseHandler.ForUser("bob", false)
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)
	assert.NoDirExists(t, filepath.Dir(alice.RepositoryConfig))
}

func TestHandlerForUserReleasesStoreWhenSetupFails(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	alice.ReleaseUser()

	// A file where alice's cache folder belongs makes preparing her store fail.
	require.NoError(t, os.RemoveAll(alice.RepositoryCache))
	require.NoError(t, os.WriteFile(alice.RepositoryCache, nil, privateRepositoryFileMode))

	_, err = baseHandler.ForUser("alice", false)
	require.Error(t, err)

	bob, err := baseHandler.ForUser("bob", false)
	require.NoError(t, err, "a failed store must not keep using the only slot")
	t.Cleanup(bob.ReleaseUser)
}

func TestHandlerForUserRetainsTrustedSavedStoresAboveSoftTarget(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)

	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: "saved", URL: "https://charts.example.test"})
	require.NoError(t, repositories.WriteFile(alice.RepositoryConfig, privateRepositoryFileMode))
	alice.ReleaseUser()

	bob, err := baseHandler.ForUser("bob", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)
	assert.FileExists(t, alice.RepositoryConfig)
}

func TestHandlerForUserReclaimsEmptyTrustedStoreAboveSoftTarget(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	require.NoError(t, repo.NewFile().WriteFile(alice.RepositoryConfig, privateRepositoryFileMode))
	alice.ReleaseUser()

	bob, err := baseHandler.ForUser("bob", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)
	assert.NoDirExists(t, filepath.Dir(alice.RepositoryConfig))
}

func TestHandlerForUserKeepsRemovedTemplateRepositoriesRemoved(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n",
	), 0o600))
	require.NoError(t, os.WriteFile(
		filepath.Join(templateCache, "trusted-index.yaml"),
		[]byte("apiVersion: v1\nentries: {}\n"),
		0o600,
	))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	alice, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	require.NoError(t, RemoveRepository("trusted", alice.EnvSettings))
	alice.ReleaseUser()

	bob, err := baseHandler.ForUser("bob", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)

	returning, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(returning.ReleaseUser)
	assert.Empty(t, listReposForHandler(t, returning).Repositories)
}

func TestHandlerForUserScopesDownloadOwnerByAuthority(t *testing.T) {
	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	trusted, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(trusted.ReleaseUser)

	dynamic, err := baseHandler.ForUser("alice", false, "dynamic-authority")
	require.NoError(t, err)
	t.Cleanup(dynamic.ReleaseUser)

	assert.NotEqual(t, trusted.chartDownloadOwnerID, dynamic.chartDownloadOwnerID)
	assert.NotEqual(t, trusted.RepositoryConfig, dynamic.RepositoryConfig)
}

func TestRepositoryTemplateRejectsNullEntry(t *testing.T) {
	templateConfig := filepath.Join(t.TempDir(), "repositories.yaml")
	require.NoError(t, os.WriteFile(
		templateConfig,
		[]byte("apiVersion: v1\nrepositories:\n- null\n"),
		privateRepositoryFileMode,
	))

	_, _, err := readRepositoryTemplateSnapshot(templateConfig, t.TempDir())
	require.ErrorContains(t, err, "must not be null")
}

func TestListUserRepositoryStoresIgnoresTemporaryDirectories(t *testing.T) {
	root := t.TempDir()
	storeName := strings.Repeat("a", sha256.Size*2)
	require.NoError(t, os.Mkdir(filepath.Join(root, storeName), privateRepositoryFolderMode))
	require.NoError(t, os.Mkdir(filepath.Join(root, repositorySnapshotPrefix+"active"), privateRepositoryFolderMode))

	stores, err := listUserRepositoryStores(root)
	require.NoError(t, err)
	require.Len(t, stores, 1)
	assert.Equal(t, storeName, stores[0].name)
}

func userRepositoryStoreKey(t *testing.T, baseHandler *Handler, username string) string {
	t.Helper()

	settings, key, configRoot, cacheRoot := baseHandler.scopedRepositorySettings(username, nil, false)
	require.NotNil(t, settings)
	require.NotEmpty(t, configRoot)
	require.NotEmpty(t, cacheRoot)

	return key
}

func TestHandlerForUserEvictionDoesNotBlockOnSameLeaseStripe(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	aliceKey := userRepositoryStoreKey(t, baseHandler, "alice")

	aliceStripe := fnv.New32a()
	_, _ = aliceStripe.Write([]byte(aliceKey))

	var bobName string

	for index := 0; index < 1000; index++ {
		candidate := fmt.Sprintf("bob-%d", index)
		candidateKey := userRepositoryStoreKey(t, baseHandler, candidate)
		hash := fnv.New32a()

		_, _ = hash.Write([]byte(candidateKey))
		if hash.Sum32()%64 == aliceStripe.Sum32()%64 {
			bobName = candidate
			break
		}
	}

	require.NotEmpty(t, bobName)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	t.Cleanup(alice.ReleaseUser)

	started := time.Now()
	_, err = baseHandler.ForUser(bobName, false)
	require.ErrorContains(t, err, "maximum dynamic Helm user repository stores")
	assert.Less(t, time.Since(started), time.Second)
}

func TestHandlerForUserEvictsInactiveStoreOnIncomingLeaseStripe(t *testing.T) {
	previousLimit := maxUserRepositoryStores
	maxUserRepositoryStores = 1

	t.Cleanup(func() { maxUserRepositoryStores = previousLimit })

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	aliceKey := userRepositoryStoreKey(t, baseHandler, "alice")
	aliceStripe := fnv.New32a()
	_, _ = aliceStripe.Write([]byte(aliceKey))

	var bobName string

	for index := 0; index < 1000; index++ {
		candidate := fmt.Sprintf("bob-%d", index)
		candidateKey := userRepositoryStoreKey(t, baseHandler, candidate)
		hash := fnv.New32a()

		_, _ = hash.Write([]byte(candidateKey))
		if hash.Sum32()%64 == aliceStripe.Sum32()%64 {
			bobName = candidate
			break
		}
	}

	require.NotEmpty(t, bobName)

	alice, err := baseHandler.ForUser("alice", false)
	require.NoError(t, err)
	alice.ReleaseUser()

	bob, err := baseHandler.ForUser(bobName, false)
	require.NoError(t, err)
	t.Cleanup(bob.ReleaseUser)

	assert.NoDirExists(t, filepath.Dir(alice.RepositoryConfig))
	assert.DirExists(t, filepath.Dir(bob.RepositoryConfig))
}

func TestUserRepositoryAdmissionQueuesWithoutFileLockPollingDelay(t *testing.T) {
	configUsersRoot := filepath.Join(t.TempDir(), "dynamic-users")
	require.NoError(t, os.MkdirAll(configUsersRoot, privateRepositoryFolderMode))

	first, err := acquireUserRepositoryAdmissionLock(configUsersRoot)
	require.NoError(t, err)

	acquired := make(chan *userRepositoryAdmissionLock, 1)

	go func() {
		lock, lockErr := acquireUserRepositoryAdmissionLock(configUsersRoot)
		if lockErr != nil {
			t.Errorf("acquiring queued admission lock: %v", lockErr)
		}

		acquired <- lock
	}()

	select {
	case <-acquired:
		t.Fatal("same-process admission did not wait for the first lock")
	case <-time.After(50 * time.Millisecond):
	}

	releasedAt := time.Now()
	first.Unlock()

	select {
	case second := <-acquired:
		require.NotNil(t, second)
		second.Unlock()
		assert.Less(t, time.Since(releasedAt), 500*time.Millisecond)
	case <-time.After(750 * time.Millisecond):
		t.Fatal("same-process admission waited for the file-lock retry interval")
	}
}

func TestUserRepositoryAdmissionProcessWaitHonorsDeadline(t *testing.T) {
	processLock := userRepositoryAdmissionProcessLock(filepath.Join(t.TempDir(), "dynamic-users"))
	processLock.Lock()
	t.Cleanup(processLock.Unlock)

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	started := time.Now()
	err := acquireUserRepositoryAdmissionProcessLock(ctx, processLock)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Less(t, time.Since(started), time.Second)
}

func TestHandlerForUserProvisionsAdminTemplate(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n",
	), 0o600))
	require.NoError(t, os.WriteFile(
		filepath.Join(templateCache, "trusted-index.yaml"),
		[]byte("apiVersion: v1\nentries: {}\n"),
		0o600,
	))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	userHandler, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(userHandler.ReleaseUser)
	assert.FileExists(t, userHandler.RepositoryConfig)
	assert.FileExists(t, filepath.Join(userHandler.RepositoryCache, "trusted-index.yaml"))

	repositories := listReposForHandler(t, userHandler)
	require.Len(t, repositories.Repositories, 1)
	assert.Equal(t, "trusted", repositories.Repositories[0].Name)

	require.NoError(t, os.Remove(templateConfig))
	require.NoError(t, os.RemoveAll(templateCache))

	existingHandler, err := baseHandler.ForUser("alice", true, "trusted-authority")
	require.NoError(t, err)
	t.Cleanup(existingHandler.ReleaseUser)
	assert.Equal(t, userHandler.RepositoryConfig, existingHandler.RepositoryConfig)
	assert.Len(t, listReposForHandler(t, existingHandler).Repositories, 1)
}

func TestHandlerForUserCompletedStoreDoesNotNeedProvisioningLock(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n",
	), 0o600))
	require.NoError(t, os.WriteFile(
		filepath.Join(templateCache, "trusted-index.yaml"),
		[]byte("apiVersion: v1\nentries: {}\n"),
		0o600,
	))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	first, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	t.Cleanup(first.ReleaseUser)
	locked, fileLock, err := lockRepositoryFile(context.Background(), first.RepositoryConfig)
	require.NoError(t, err)
	require.True(t, locked)
	t.Cleanup(func() { _ = fileLock.Unlock() })

	second, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	t.Cleanup(second.ReleaseUser)
	assert.Equal(t, first.RepositoryConfig, second.RepositoryConfig)
}

func TestHandlerForUserRefreshesIncompleteTemplateIndexes(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	writeTemplates := func(chart string) {
		t.Helper()
		require.NoError(t, os.WriteFile(
			templateConfig,
			[]byte("apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n"),
			0o600,
		))
		require.NoError(t, os.WriteFile(
			filepath.Join(templateCache, "trusted-index.yaml"),
			[]byte("apiVersion: v1\nentries:\n  "+chart+": []\n"),
			0o600,
		))
	}

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	writeTemplates("old")

	first, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	first.ReleaseUser()
	require.NoError(t, os.Remove(first.RepositoryConfig))
	staleIndex := filepath.Join(first.RepositoryCache, "trusted-index.yaml")
	stale, err := os.ReadFile(staleIndex) //nolint:gosec // Test path is controlled by t.TempDir.
	require.NoError(t, err)
	assert.Contains(t, string(stale), "old")

	writeTemplates("new")

	retry, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	t.Cleanup(retry.ReleaseUser)

	refreshed, err := os.ReadFile(staleIndex) //nolint:gosec // Test path is controlled by t.TempDir.
	require.NoError(t, err)
	assert.Contains(t, string(refreshed), "new")
	assert.NotContains(t, string(refreshed), "old")
}

func TestHandlerForUserRejectsCredentialedTemplateURL(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://admin:secret@charts.example.test\n",
	), 0o600))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	_, err = baseHandler.ForUser("alice", true, "authority")
	require.ErrorContains(t, err, "must not contain userinfo")
}

func TestHandlerForUserProvisionsAfterTemplateIsFixed(t *testing.T) {
	const (
		validConfig = "apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n"
		invalidURL  = "apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test/%zz\n"
		validIndex  = "apiVersion: v1\nentries: {}\n"
	)

	tests := []struct {
		name, config, index, cacheSetting, wantError string
	}{
		{"cache location is not set", validConfig, validIndex, "", "are required"},
		{"invalid YAML", ":::invalid-yaml", validIndex, "set", "decoding Helm repository template config"},
		{"invalid repository URL", invalidURL, validIndex, "set", `parsing Helm repository template URL for "trusted"`},
		{"missing index", validConfig, "", "set", `reading Helm repository template cache entry "trusted-index.yaml"`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			templateCache := t.TempDir()
			templateConfig := filepath.Join(t.TempDir(), "repositories.yaml")
			writeTemplates := func(config, index string) {
				require.NoError(t, os.WriteFile(templateConfig, []byte(config), 0o600))

				if index != "" {
					require.NoError(t, os.WriteFile(
						filepath.Join(templateCache, "trusted-index.yaml"), []byte(index), 0o600))
				}
			}

			writeTemplates(test.config, test.index)
			t.Setenv(repositoryTemplateConfigEnv, templateConfig)
			t.Setenv(repositoryTemplateCacheEnv, strings.Replace(test.cacheSetting, "set", templateCache, 1))

			settings := cli.New()
			settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
			settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
			baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
			require.NoError(t, err)

			_, err = baseHandler.ForUser("alice", true, "authority")
			require.ErrorContains(t, err, test.wantError)

			writeTemplates(validConfig, validIndex)
			t.Setenv(repositoryTemplateCacheEnv, templateCache)

			alice, err := baseHandler.ForUser("alice", true, "authority")
			require.NoError(t, err)
			t.Cleanup(alice.ReleaseUser)

			repositories := listReposForHandler(t, alice)
			require.Len(t, repositories.Repositories, 1)
			assert.Equal(t, "trusted", repositories.Repositories[0].Name)
		})
	}
}

func TestHandlerForUserRejectsTemplateURLQuery(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n"+
			"    url: https://charts.example.test?token=secret\n",
	), 0o600))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	_, err = baseHandler.ForUser("alice", true, "authority")
	require.ErrorContains(t, err, "must not contain a query")
}

func TestHandlerForUserDoesNotProvisionTemplatesForUntrustedConnection(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(
		templateConfig,
		[]byte("apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n"),
		0o600,
	))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	userHandler, err := baseHandler.ForUser("attacker", false, "caller-controlled-authority")
	require.NoError(t, err)
	t.Cleanup(userHandler.ReleaseUser)

	assert.NoFileExists(t, userHandler.RepositoryConfig)
	assert.DirExists(t, userHandler.RepositoryCache)
	assert.Empty(t, listReposForHandler(t, userHandler).Repositories)
	assert.NoFileExists(t, userHandler.RepositoryConfig)

	cacheInfo, err := os.Stat(userHandler.RepositoryCache)
	require.NoError(t, err)

	if goruntime.GOOS != "windows" {
		assert.Equal(t, os.FileMode(0o700), cacheInfo.Mode().Perm())
	}
}

func TestReadOnlyScopedRepositoryListAllowsLaterTemplateProvisioning(t *testing.T) {
	baseSettings := cli.New()
	baseSettings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	baseSettings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), baseSettings)
	require.NoError(t, err)

	initial, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	assert.Empty(t, listReposForHandler(t, initial).Repositories)
	assert.NoFileExists(t, initial.RepositoryConfig)
	initial.ReleaseUser()

	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, privateRepositoryFolderMode))
	require.NoError(t, os.WriteFile(
		templateConfig,
		[]byte("apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n"),
		privateRepositoryFileMode,
	))
	require.NoError(t, os.WriteFile(
		filepath.Join(templateCache, helmpath.CacheIndexFile("trusted")),
		[]byte("apiVersion: v1\nentries: {}\n"),
		privateRepositoryFileMode,
	))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	provisioned, err := baseHandler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	t.Cleanup(provisioned.ReleaseUser)

	assert.FileExists(t, provisioned.RepositoryConfig)
	assert.Len(t, listReposForHandler(t, provisioned).Repositories, 1)
}

func TestHandlerForUserProvisionsSymlinkedAdminCacheEntries(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("creating symlinks requires elevated privileges on Windows")
	}

	templateDir := t.TempDir()
	dataDir := filepath.Join(templateDir, "..data")
	require.NoError(t, os.MkdirAll(dataDir, 0o750))

	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(templateConfig, []byte(
		"apiVersion: v1\nrepositories:\n  - name: trusted\n    url: https://charts.example.test\n",
	), 0o600))

	indexData := filepath.Join(dataDir, "trusted-index.yaml")
	require.NoError(t, os.WriteFile(indexData, []byte("apiVersion: v1\nentries: {}\n"), 0o600))
	require.NoError(t, os.Symlink(indexData, filepath.Join(templateCache, "trusted-index.yaml")))
	t.Setenv(repositoryTemplateConfigEnv, templateConfig)
	t.Setenv(repositoryTemplateCacheEnv, templateCache)

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := NewHandlerWithSettings(newTestCache(), settings)
	require.NoError(t, err)

	userHandler, err := baseHandler.ForUser("alice", true, "trusted-symlink-authority")
	require.NoError(t, err)
	t.Cleanup(userHandler.ReleaseUser)
	assert.FileExists(t, filepath.Join(userHandler.RepositoryCache, "trusted-index.yaml"))
}

func TestVerifyUserWithClient(t *testing.T) {
	t.Run("accepts authenticated user", func(t *testing.T) {
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, &authv1.SelfSubjectReview{
				Status: authv1.SelfSubjectReviewStatus{
					UserInfo: authv1.UserInfo{Username: "alice"},
				},
			}, nil
		})

		user, err := VerifyUserWithClient(context.Background(), cs)
		require.NoError(t, err)
		assert.Equal(t, "alice", user)
	})

	t.Run("rejects empty username", func(t *testing.T) {
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, &authv1.SelfSubjectReview{}, nil
		})

		_, err := VerifyUserWithClient(context.Background(), cs)
		require.ErrorIs(t, err, errUnauthorizedUser)
	})

	t.Run("rejects system:anonymous", func(t *testing.T) {
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, &authv1.SelfSubjectReview{
				Status: authv1.SelfSubjectReviewStatus{
					UserInfo: authv1.UserInfo{Username: "system:anonymous"},
				},
			}, nil
		})

		_, err := VerifyUserWithClient(context.Background(), cs)
		require.ErrorIs(t, err, errUnauthorizedUser)
	})

	t.Run("rejects API error", func(t *testing.T) {
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("unauthorized")
		})

		_, err := VerifyUserWithClient(context.Background(), cs)
		require.Error(t, err)
	})
}
