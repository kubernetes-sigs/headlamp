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

package helm

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

func TestRemoveRepositoryReturnsNotFoundError(t *testing.T) {
	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")

	repoFile := repo.NewFile()
	repoFile.Update(&repo.Entry{
		Name: "existing",
		URL:  "https://example.test/charts",
	})
	require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, defaultNewConfigFileMode))

	err := RemoveRepository("missing", settings)
	require.Error(t, err)
	assert.True(t, errors.Is(err, errRepositoryNotFound))
}

func TestEnsureRepositoryFileLocked(t *testing.T) {
	t.Run("locked", func(t *testing.T) {
		assert.NoError(t, ensureRepositoryFileLocked(true, nil))
	})

	t.Run("lock_error", func(t *testing.T) {
		lockErr := fs.ErrPermission

		err := ensureRepositoryFileLocked(false, lockErr)

		require.Error(t, err)
		assert.True(t, errors.Is(err, lockErr))
	})

	t.Run("not_locked_without_error", func(t *testing.T) {
		err := ensureRepositoryFileLocked(false, nil)

		require.Error(t, err)
		assert.True(t, errors.Is(err, errRepositoryLockNotAcquired))
	})
}

func newIsolatedEnvSettings(t *testing.T) *cli.EnvSettings {
	t.Helper()

	dir := t.TempDir()
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "cache"))

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(dir, "repositories.yaml")
	settings.RepositoryCache = filepath.Join(dir, "cache")

	return settings
}

func TestLockRepositoryFile_NoExtension(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	repoPath := filepath.Join(t.TempDir(), "repositories")
	settings.RepositoryConfig = repoPath

	locked, fileLock, err := lockRepositoryFile(context.Background(), settings.RepositoryConfig)
	require.NoError(t, err)
	assert.True(t, locked)
	require.NoError(t, fileLock.Unlock())
	assert.FileExists(t, repoPath+".lock")
}

func TestLockRepositoryFile_ExtensionInParentDir(t *testing.T) {
	parentDir := filepath.Join(t.TempDir(), "helm.yaml.d")
	require.NoError(t, os.MkdirAll(parentDir, 0o700))

	repoPath := filepath.Join(parentDir, "repositories.yaml")

	locked, fileLock, err := lockRepositoryFile(context.Background(), repoPath)
	require.NoError(t, err)
	assert.True(t, locked)
	require.NoError(t, fileLock.Unlock())
	assert.FileExists(t, filepath.Join(parentDir, "repositories.lock"))
}

func TestApplyRequestFields_OptionalBooleans(t *testing.T) {
	entry := &repo.Entry{
		Name:                  "test",
		InsecureSkipTLSverify: false,
		PassCredentialsAll:    false,
	}

	skipTLS := true
	passCreds := true

	applyRequestFields(entry, AddUpdateRepoRequest{
		InsecureSkipTLSverify: &skipTLS,
		PassCredentialsAll:    &passCreds,
	})

	assert.True(t, entry.InsecureSkipTLSverify)
	assert.True(t, entry.PassCredentialsAll)
}

func TestDropWeakenedInheritedCredentials(t *testing.T) {
	insecure := true
	forward := true

	tests := []struct {
		name    string
		request AddUpdateRepoRequest
		check   func(*testing.T, *repo.Entry)
	}{
		{
			name:    "insecure TLS drops password and client key",
			request: AddUpdateRepoRequest{InsecureSkipTLSverify: &insecure},
			check: func(t *testing.T, entry *repo.Entry) {
				assert.Empty(t, entry.Password)
				assert.Empty(t, entry.CertFile)
				assert.Empty(t, entry.KeyFile)
				assert.Equal(t, "trusted-ca.pem", entry.CAFile)
			},
		},
		{
			name:    "credential forwarding drops inherited basic auth",
			request: AddUpdateRepoRequest{PassCredentialsAll: &forward},
			check: func(t *testing.T, entry *repo.Entry) {
				assert.Empty(t, entry.Username)
				assert.Empty(t, entry.Password)
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			entry := &repo.Entry{
				Username: "admin",
				Password: "secret",
				CertFile: "client.pem",
				KeyFile:  "client-key.pem",
				CAFile:   "trusted-ca.pem",
			}
			existing := *entry
			dropWeakenedInheritedCredentials(entry, &existing, tc.request)
			tc.check(t, entry)
		})
	}
}

func TestCreateFileIfNotThere_ParentIsFile(t *testing.T) {
	parentFile := filepath.Join(t.TempDir(), "not-a-dir")
	require.NoError(t, os.WriteFile(parentFile, []byte("x"), 0o600))

	err := createFileIfNotThere(filepath.Join(parentFile, "repositories.yaml"))
	require.Error(t, err)
}

func TestConcurrentFirstRepositoryInitializationPreservesAdd(t *testing.T) {
	const workers = 32

	settings := newIsolatedEnvSettings(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("apiVersion: v1\nentries: {}\n"))
	}))
	t.Cleanup(srv.Close)

	start := make(chan struct{})

	var wg sync.WaitGroup

	addResult := make(chan error, 1)

	for i := 0; i < workers; i++ {
		wg.Add(1)

		go func(index int) {
			defer wg.Done()

			<-start

			if index == 0 {
				addResult <- addRepository(AddUpdateRepoRequest{Name: "concurrent", URL: srv.URL}, settings)
				return
			}

			_, _ = listRepositories(settings)
		}(i)
	}

	close(start)
	wg.Wait()
	require.NoError(t, <-addResult)

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	require.NoError(t, err)
	require.NotNil(t, repoFile.Get("concurrent"))
}

func TestCreateFullPathDoesNotTruncateExistingFile(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "repositories.yaml")
	original := []byte("repositories: []\n")
	require.NoError(t, os.WriteFile(configPath, original, defaultNewConfigFileMode))

	file, err := createFullPath(configPath)
	require.ErrorIs(t, err, os.ErrExist)
	assert.Nil(t, file)

	content, err := os.ReadFile(configPath) //nolint:gosec // The path is created in this test's temp directory.
	require.NoError(t, err)
	assert.Equal(t, original, content)
}

//nolint:funlen // Focused table of repository update cases.
func TestAddRepository_ErrorsAndExistingEntry(t *testing.T) {
	t.Run("create_file_error", func(t *testing.T) {
		parentFile := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(parentFile, []byte("x"), 0o600))

		settings := newIsolatedEnvSettings(t)
		settings.RepositoryConfig = filepath.Join(parentFile, "repositories.yaml")

		err := addRepository(AddUpdateRepoRequest{Name: "r", URL: "https://example.test"}, settings)
		require.Error(t, err)
	})

	t.Run("corrupt_repo_file", func(t *testing.T) {
		settings := newIsolatedEnvSettings(t)
		require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

		err := addRepository(AddUpdateRepoRequest{Name: "r", URL: "https://example.test"}, settings)
		require.Error(t, err)
	})

	t.Run("download_index_error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotFound)
		}))
		defer srv.Close()

		settings := newIsolatedEnvSettings(t)
		err := addRepository(AddUpdateRepoRequest{Name: "r", URL: srv.URL}, settings)
		require.Error(t, err)
	})

	t.Run("changing URL drops inherited credentials", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"v1","entries":{},"generated":"2025-01-01T00:00:00Z"}`))
		}))
		defer srv.Close()

		settings := newIsolatedEnvSettings(t)
		repoFile := repo.NewFile()
		repoFile.Update(&repo.Entry{
			Name:     "existing",
			URL:      "https://old.example.test",
			Username: "saved-user",
			Password: "saved-password",
		})
		require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, defaultNewConfigFileMode))

		err := addRepository(AddUpdateRepoRequest{Name: "existing", URL: srv.URL}, settings)
		require.NoError(t, err)

		updated, err := repo.LoadFile(settings.RepositoryConfig)
		require.NoError(t, err)

		entry := updated.Get("existing")
		require.NotNil(t, entry)
		assert.Equal(t, srv.URL, entry.URL)
		assert.Empty(t, entry.Username)
		assert.Empty(t, entry.Password)
	})

	t.Run("same URL preserves credentials", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"apiVersion":"v1","entries":{},"generated":"2025-01-01T00:00:00Z"}`))
		}))
		t.Cleanup(srv.Close)

		settings := newIsolatedEnvSettings(t)
		repoFile := repo.NewFile()
		repoFile.Update(&repo.Entry{
			Name:     "existing",
			URL:      srv.URL,
			Username: "saved-user",
			Password: "saved-password",
		})
		require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, defaultNewConfigFileMode))

		require.NoError(t, addRepository(AddUpdateRepoRequest{Name: "existing", URL: srv.URL}, settings))
		updated, err := repo.LoadFile(settings.RepositoryConfig)
		require.NoError(t, err)

		entry := updated.Get("existing")
		require.NotNil(t, entry)
		assert.Equal(t, "saved-user", entry.Username)
		assert.Equal(t, "saved-password", entry.Password)
	})
}

func TestListRepositories_Errors(t *testing.T) {
	t.Run("create_file_error", func(t *testing.T) {
		parentFile := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(parentFile, []byte("x"), 0o600))

		settings := newIsolatedEnvSettings(t)
		settings.RepositoryConfig = filepath.Join(parentFile, "repositories.yaml")

		_, err := listRepositories(settings)
		require.Error(t, err)
	})

	t.Run("corrupt_repo_file", func(t *testing.T) {
		settings := newIsolatedEnvSettings(t)
		require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

		_, err := listRepositories(settings)
		require.Error(t, err)
	})

	t.Run("redacts URL userinfo", func(t *testing.T) {
		settings := newIsolatedEnvSettings(t)
		repositories := repo.NewFile()
		//nolint:gosec // Verifies that HTTP responses never expose template URL credentials.
		repositories.Update(&repo.Entry{
			Name: "private",
			URL:  "https://admin:secret@charts.example.test/path",
		})
		require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

		list, err := listRepositories(settings)
		require.NoError(t, err)
		require.Len(t, list, 1)
		assert.Equal(t, "https://charts.example.test/path", list[0].URL)
		assert.NotContains(t, list[0].URL, "secret")
	})
}

func TestRemoveRepository_Errors(t *testing.T) {
	t.Run("create_file_error", func(t *testing.T) {
		parentFile := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(parentFile, []byte("x"), 0o600))

		settings := newIsolatedEnvSettings(t)
		settings.RepositoryConfig = filepath.Join(parentFile, "repositories.yaml")

		err := RemoveRepository("r", settings)
		require.Error(t, err)
	})

	t.Run("corrupt_repo_file", func(t *testing.T) {
		settings := newIsolatedEnvSettings(t)
		require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

		err := RemoveRepository("r", settings)
		require.Error(t, err)
	})

	t.Run("write_file_error", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root ignores file mode permissions")
		}

		settings := newIsolatedEnvSettings(t)
		repoFile := repo.NewFile()
		repoFile.Update(&repo.Entry{Name: "myrepo", URL: "https://example.test"})
		require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, 0o444))

		err := RemoveRepository("myrepo", settings)
		require.Error(t, err)
	})
}

func TestUpdateRepository_DirectAndErrors(t *testing.T) {
	t.Run("direct_update_success_and_not_found", func(t *testing.T) {
		indexServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte("apiVersion: v1\nentries: {}\n"))
		}))
		t.Cleanup(indexServer.Close)

		settings := newIsolatedEnvSettings(t)
		repoFile := repo.NewFile()
		repoFile.Update(&repo.Entry{Name: "myrepo", URL: indexServer.URL})
		require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, defaultNewConfigFileMode))

		require.NoError(t, UpdateRepository("myrepo", indexServer.URL+"/new", settings))

		loaded, err := repo.LoadFile(settings.RepositoryConfig)
		require.NoError(t, err)
		assert.Equal(t, indexServer.URL+"/new", loaded.Get("myrepo").URL)

		err = UpdateRepository("missing", indexServer.URL+"/new", settings)
		require.ErrorIs(t, err, errRepositoryNotFound)
	})

	t.Run("create_file_error", func(t *testing.T) {
		parentFile := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(parentFile, []byte("x"), 0o600))

		settings := newIsolatedEnvSettings(t)
		settings.RepositoryConfig = filepath.Join(parentFile, "repositories.yaml")

		err := UpdateRepository("myrepo", "https://new.example.test", settings)
		require.Error(t, err)
	})

	t.Run("corrupt_repo_file", func(t *testing.T) {
		settings := newIsolatedEnvSettings(t)
		require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

		err := UpdateRepository("myrepo", "https://new.example.test", settings)
		require.Error(t, err)
	})

	t.Run("write_file_error", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("directory permissions do not block writes on Windows or for root")
		}

		settings, original := seedMutableRepository(t)
		replacement := newUpdateIndexServer(t, "chart-b", false)

		configDir := filepath.Dir(settings.RepositoryConfig)
		info, err := os.Stat(configDir)
		require.NoError(t, err)
		require.NoError(t, os.Chmod(configDir, 0o555)) //nolint:gosec // A read-only directory makes staging fail.
		t.Cleanup(func() { _ = os.Chmod(configDir, info.Mode().Perm()) })

		err = UpdateRepository("mutable", replacement.URL, settings)
		require.ErrorIs(t, err, fs.ErrPermission)

		loaded, err := repo.LoadFile(settings.RepositoryConfig)
		require.NoError(t, err)
		assert.Equal(t, original.URL, loaded.Get("mutable").URL)
	})
}

func newUpdateIndexServer(t *testing.T, chartName string, fail bool) *httptest.Server {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if fail {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}

		index := "apiVersion: v1\nentries:\n  %s:\n" +
			"    - name: %s\n      version: 1.0.0\n      urls: [%s-1.0.0.tgz]\n"
		_, _ = fmt.Fprintf(w, index, chartName, chartName, chartName)
	}))
	t.Cleanup(server.Close)

	return server
}

func requireRepositorySnapshot(
	t *testing.T,
	settings *cli.EnvSettings,
	chartName, repositoryURL string,
) {
	t.Helper()

	chart, url, err := readRepositorySnapshot(settings)
	require.NoError(t, err)
	assert.Equal(t, "mutable/"+chartName, chart)
	assert.Equal(t, repositoryURL, url)
}

func readRepositorySnapshot(settings *cli.EnvSettings) (string, string, error) {
	charts, err := listCharts("", settings)
	if err != nil {
		return "", "", err
	}

	if len(charts) != 1 {
		return "", "", fmt.Errorf("expected one chart, got %d", len(charts))
	}

	repositories, err := listRepositories(settings)
	if err != nil {
		return "", "", err
	}

	if len(repositories) != 1 {
		return "", "", fmt.Errorf("expected one repository, got %d", len(repositories))
	}

	return charts[0].Name, repositories[0].URL, nil
}

func seedMutableRepository(t *testing.T) (*cli.EnvSettings, *httptest.Server) {
	t.Helper()

	server := newUpdateIndexServer(t, "chart-a", false)
	settings := newIsolatedEnvSettings(t)
	require.NoError(t, addRepository(
		AddUpdateRepoRequest{Name: "mutable", URL: server.URL},
		settings,
	))
	requireRepositorySnapshot(t, settings, "chart-a", server.URL)

	return settings, server
}

func TestUpdateRepositoryFailedDownloadKeepsOldState(t *testing.T) {
	settings, serverA := seedMutableRepository(t)
	failingServer := newUpdateIndexServer(t, "", true)
	oldIndex, err := os.ReadFile(filepath.Join(
		settings.RepositoryCache,
		helmpath.CacheIndexFile("mutable"),
	))
	require.NoError(t, err)

	err = UpdateRepository("mutable", failingServer.URL, settings)
	require.Error(t, err)
	loaded, err := repo.LoadFile(settings.RepositoryConfig)
	require.NoError(t, err)
	assert.Equal(t, serverA.URL, loaded.Get("mutable").URL)

	currentIndex, err := os.ReadFile(filepath.Join(
		settings.RepositoryCache,
		helmpath.CacheIndexFile("mutable"),
	))
	require.NoError(t, err)
	assert.Equal(t, oldIndex, currentIndex)
	requireRepositorySnapshot(t, settings, "chart-a", serverA.URL)
}

func TestRemoveRepositoryRemovesCachedState(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: "obsolete", URL: "https://charts.example.test"})
	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))
	require.NoError(t, os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode))
	require.NoError(t, os.WriteFile(
		filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("obsolete")),
		[]byte("index"),
		0o600,
	))
	require.NoError(t, os.WriteFile(
		filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile("obsolete")),
		[]byte("charts"),
		0o600,
	))

	require.NoError(t, RemoveRepository("obsolete", settings))
	assert.NoFileExists(t, filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("obsolete")))
	assert.NoFileExists(t, filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile("obsolete")))
}

func TestRemoveRepositoryIgnoresCacheCleanupFailure(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: "obsolete", URL: "https://charts.example.test"})
	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	// A non-empty directory at the index path makes its removal fail.
	cachedIndex := filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("obsolete"))
	require.NoError(t, os.MkdirAll(filepath.Join(cachedIndex, "entry"), privateRepositoryFolderMode))

	cachedCharts := filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile("obsolete"))
	require.NoError(t, os.WriteFile(cachedCharts, []byte("charts"), privateRepositoryFileMode))

	require.NoError(t, RemoveRepository("obsolete", settings))

	loaded, err := repo.LoadFile(settings.RepositoryConfig)
	require.NoError(t, err)
	assert.False(t, loaded.Has("obsolete"))
	assert.NoFileExists(t, cachedCharts)
}

func TestSharedRepositoryConfigKeepsExistingMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not report Unix permission bits")
	}

	original := newUpdateIndexServer(t, "chart-a", false)
	replacement := newUpdateIndexServer(t, "chart-b", false)

	tests := []struct {
		name   string
		mutate func(*testing.T, *cli.EnvSettings, os.FileMode) error
	}{
		{
			name: "add",
			mutate: func(_ *testing.T, settings *cli.EnvSettings, _ os.FileMode) error {
				return addRepository(AddUpdateRepoRequest{Name: "added", URL: original.URL}, settings)
			},
		},
		{
			name: "remove",
			mutate: func(_ *testing.T, settings *cli.EnvSettings, _ os.FileMode) error {
				return RemoveRepository("existing", settings)
			},
		},
		{
			name: "update URL",
			mutate: func(t *testing.T, settings *cli.EnvSettings, mode os.FileMode) error {
				afterRepositoryIndexPublish = func() {
					journal, err := os.Stat(repositoryUpdateJournalPath(settings))
					if assert.NoError(t, err) {
						assert.Equal(t, mode, journal.Mode().Perm())
					}
				}

				t.Cleanup(func() { afterRepositoryIndexPublish = nil })

				return UpdateRepository("existing", replacement.URL, settings)
			},
		},
	}

	// A group-writable mode also catches files narrowed by the usual 022 umask.
	for _, mode := range []os.FileMode{0o600, 0o660} {
		for _, test := range tests {
			t.Run(fmt.Sprintf("%s %#o", test.name, mode), func(t *testing.T) {
				settings := newIsolatedEnvSettings(t)
				repositories := repo.NewFile()
				repositories.Update(&repo.Entry{Name: "existing", URL: original.URL})
				require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, mode))
				require.NoError(t, os.Chmod(settings.RepositoryConfig, mode))

				require.NoError(t, test.mutate(t, settings, mode))

				info, err := os.Stat(settings.RepositoryConfig)
				require.NoError(t, err)
				assert.Equal(t, mode, info.Mode().Perm())
			})
		}
	}
}

func TestReplaceFileRollbackRestoresOriginalAbsence(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "destination")

	require.NoError(t, os.WriteFile(staged, []byte("new"), 0o600))

	_, rollback, err := replaceFileAtomically(staged, destination)
	require.NoError(t, err)
	rollback()

	assert.NoFileExists(t, destination)
}

func TestUpdateRepositoryPublishesConsistentSnapshot(t *testing.T) {
	settings, serverA := seedMutableRepository(t)
	serverB := newUpdateIndexServer(t, "chart-b", false)
	indexPublished := make(chan struct{})
	resumePublish := make(chan struct{})

	afterRepositoryIndexPublish = func() {
		close(indexPublished)
		<-resumePublish
	}

	t.Cleanup(func() { afterRepositoryIndexPublish = nil })

	updateResult := make(chan error, 1)
	go func() { updateResult <- UpdateRepository("mutable", serverB.URL, settings) }()

	<-indexPublished

	type snapshotResult struct {
		chart string
		url   string
		err   error
	}

	readerResult := make(chan snapshotResult, 1)

	go func() {
		chart, url, err := readRepositorySnapshot(settings)
		readerResult <- snapshotResult{chart: chart, url: url, err: err}
	}()

	select {
	case <-readerResult:
		t.Fatal("reader observed the repository state during split publication")
	case <-time.After(50 * time.Millisecond):
	}

	close(resumePublish)
	require.NoError(t, <-updateResult)

	result := <-readerResult
	require.NoError(t, result.err)
	assert.Equal(t, "mutable/chart-b", result.chart)
	assert.Equal(t, serverB.URL, result.url)
	requireRepositorySnapshot(t, settings, "chart-b", serverB.URL)

	newIndex, err := os.ReadFile(filepath.Join(
		settings.RepositoryCache,
		helmpath.CacheIndexFile("mutable"),
	))
	require.NoError(t, err)
	assert.Contains(t, string(newIndex), "chart-b")
	assert.NotEqual(t, serverA.URL, serverB.URL)
}

func TestRepositoryReadRecoversInterruptedUpdate(t *testing.T) {
	settings, serverA := seedMutableRepository(t)
	serverB := newUpdateIndexServer(t, "chart-b", false)
	transactionDir, err := os.MkdirTemp(
		filepath.Dir(settings.RepositoryConfig),
		".helm-repository-update-",
	)
	require.NoError(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(transactionDir) })

	stagedRepositories := repo.NewFile()
	stagedRepositories.Update(&repo.Entry{Name: "mutable", URL: serverB.URL})

	stagedConfig := filepath.Join(transactionDir, "repositories.yaml")
	require.NoError(t, stagedRepositories.WriteFile(stagedConfig, 0o600))

	indexSettings := *settings
	indexSettings.RepositoryCache = transactionDir
	chartRepo, err := newConfiguredChartRepository(
		&repo.Entry{Name: "mutable", URL: serverB.URL},
		&indexSettings,
	)
	require.NoError(t, err)
	_, err = chartRepo.DownloadIndexFile()
	require.NoError(t, err)
	require.NoError(t, writeRepositoryUpdateJournal(settings, repositoryUpdateJournal{
		TransactionDir: transactionDir,
		RepositoryName: "mutable",
	}))

	requireRepositorySnapshot(t, settings, "chart-b", serverB.URL)
	assert.NotEqual(t, serverA.URL, serverB.URL)
	assert.NoFileExists(t, repositoryUpdateJournalPath(settings))
	assert.NoDirExists(t, transactionDir)
}

func TestRepositorySnapshotCopiesOnlyReferencedIndexes(t *testing.T) {
	settings, _ := seedMutableRepository(t)
	orphan := filepath.Join(settings.RepositoryCache, "removed-index.yaml")
	require.NoError(t, os.WriteFile(orphan, []byte("orphan"), 0o600))

	snapshot, cleanup, err := snapshotRepositorySettings(settings)
	require.NoError(t, err)
	t.Cleanup(cleanup)

	assert.FileExists(t, filepath.Join(snapshot.RepositoryCache, "mutable-index.yaml"))
	assert.NoFileExists(t, filepath.Join(snapshot.RepositoryCache, "removed-index.yaml"))
}

func TestRepositorySnapshotToleratesMissingReferencedIndex(t *testing.T) {
	settings, _ := seedMutableRepository(t)
	require.NoError(t, os.Remove(filepath.Join(
		settings.RepositoryCache,
		helmpath.CacheIndexFile("mutable"),
	)))

	snapshot, cleanup, err := snapshotRepositorySettings(settings)
	require.NoError(t, err)
	t.Cleanup(cleanup)
	assert.NoFileExists(t, filepath.Join(
		snapshot.RepositoryCache,
		helmpath.CacheIndexFile("mutable"),
	))
}

func TestRepositorySnapshotsBoundConcurrentCopies(t *testing.T) {
	previousSlots := repositorySnapshotSlots
	repositorySnapshotSlots = make(chan struct{}, 1)

	t.Cleanup(func() { repositorySnapshotSlots = previousSlots })

	settings, _ := seedMutableRepository(t)
	_, cleanupFirst, err := snapshotRepositorySettings(settings)
	require.NoError(t, err)

	secondResult := make(chan func(), 1)

	go func() {
		_, cleanupSecond, snapshotErr := snapshotRepositorySettings(settings)
		if snapshotErr != nil {
			t.Errorf("second snapshot: %v", snapshotErr)
		}

		secondResult <- cleanupSecond
	}()

	select {
	case cleanupSecond := <-secondResult:
		cleanupSecond()
		t.Fatal("second snapshot was created while the only slot was held")
	case <-time.After(50 * time.Millisecond):
	}

	cleanupFirst()

	select {
	case cleanupSecond := <-secondResult:
		require.NotNil(t, cleanupSecond)
		cleanupSecond()
	case <-time.After(time.Second):
		t.Fatal("second snapshot did not start after the slot was released")
	}
}

func TestRepositorySnapshotsBoundSlotAdmission(t *testing.T) {
	previousSlots := repositorySnapshotSlots
	repositorySnapshotSlots = make(chan struct{}, 1)

	repositorySnapshotSlots <- struct{}{}

	t.Cleanup(func() { repositorySnapshotSlots = previousSlots })

	settings, _ := seedMutableRepository(t)
	started := time.Now()
	_, cleanup, err := snapshotRepositorySettingsWithTimeout(settings, 50*time.Millisecond)
	require.ErrorIs(t, err, errRepositorySnapshotTimeout)
	assert.Nil(t, cleanup)
	assert.Less(t, time.Since(started), time.Second)
}

func TestRepositoryDirectoriesReclaimOnlyAbandonedLeases(t *testing.T) {
	for _, prefix := range []string{repositorySnapshotPrefix, repositoryUpdatePrefix} {
		t.Run(prefix, func(t *testing.T) {
			parent := t.TempDir()

			abandoned, err := os.MkdirTemp(parent, prefix)
			require.NoError(t, err)
			abandonedLease, err := acquireRepositoryDirectoryLease(abandoned)
			require.NoError(t, err)
			require.NoError(t, abandonedLease.Unlock())

			active, err := os.MkdirTemp(parent, prefix)
			require.NoError(t, err)
			activeLease, err := acquireRepositoryDirectoryLease(active)
			require.NoError(t, err)
			t.Cleanup(func() { _ = activeLease.Unlock() })

			unleased, err := os.MkdirTemp(parent, prefix)
			require.NoError(t, err)

			require.NoError(t, reclaimAbandonedRepositoryDirectories(parent, prefix))
			assert.NoDirExists(t, abandoned)
			assert.DirExists(t, active)
			assert.DirExists(t, unleased)
		})
	}
}

func TestRepositoryReclamationWaitsForDirectoryLeaseCreation(t *testing.T) {
	opened := make(chan struct{})
	release := make(chan struct{})
	previousHook := afterRepositoryDirectoryLeaseOpen
	afterRepositoryDirectoryLeaseOpen = func() {
		close(opened)
		<-release
	}

	t.Cleanup(func() { afterRepositoryDirectoryLeaseOpen = previousHook })

	parent := t.TempDir()

	repositorySnapshotSlots <- struct{}{}

	type creationResult struct {
		directory string
		lease     *flock.Flock
		err       error
	}

	created := make(chan creationResult, 1)

	go func() {
		directory, lease, err := createRepositorySnapshotDirectory(parent)
		created <- creationResult{directory: directory, lease: lease, err: err}
	}()

	<-opened

	reclaimed := make(chan error, 1)

	go func() {
		reclaimed <- reclaimAbandonedRepositoryDirectories(parent, repositorySnapshotPrefix)
	}()

	select {
	case err := <-reclaimed:
		t.Fatalf("reclamation completed before the lease was acquired: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	close(release)

	result := <-created
	require.NoError(t, result.err)
	require.NoError(t, <-reclaimed)
	assert.DirExists(t, result.directory)
	require.NoError(t, result.lease.Unlock())
	require.NoError(t, os.RemoveAll(result.directory))
	<-repositorySnapshotSlots
}

func TestRepositoryRecoveryReclaimsAbandonedPreJournalTransaction(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	transaction, err := os.MkdirTemp(
		filepath.Dir(settings.RepositoryConfig),
		repositoryUpdatePrefix,
	)
	require.NoError(t, err)

	lease, err := acquireRepositoryDirectoryLease(transaction)
	require.NoError(t, err)
	require.NoError(t, lease.Unlock())

	require.NoError(t, recoverRepositoryUpdate(settings))
	assert.NoDirExists(t, transaction)
}

func TestDynamicRepositoryQuotaBoundsStoreEntriesAndIndexes(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	settings.RepositoryConfig = filepath.Join(
		filepath.Dir(settings.RepositoryConfig),
		"dynamic-users",
		"user",
		"repositories.yaml",
	)
	settings.RepositoryCache = filepath.Join(filepath.Dir(settings.RepositoryCache), "dynamic-users", "user")

	stagedIndex := filepath.Join(t.TempDir(), "staged-index.yaml")
	require.NoError(t, os.WriteFile(stagedIndex, []byte("index"), 0o600))

	repositories := repo.NewFile()
	for index := 0; index < maxDynamicRepositories; index++ {
		repositories.Update(&repo.Entry{
			Name: fmt.Sprintf("repo-%d", index),
			URL:  "https://charts.example.test",
		})
	}

	err := validateDynamicRepositoryQuota(repositories, "new-repository", stagedIndex, settings)
	require.ErrorContains(t, err, "maximum 16 dynamic Helm repositories")

	oversized := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.FormatInt(maxDynamicRepositoryIndexBytes+1, 10))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(oversized.Close)

	getter := &boundedRepositoryGetter{
		entry: &repo.Entry{URL: oversized.URL},
		limit: maxDynamicRepositoryIndexBytes,
	}
	_, err = getter.Get(oversized.URL)
	require.ErrorIs(t, err, errRepositoryIndexTooLarge)

	require.NoError(t, os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode))

	for index := 0; index < 5; index++ {
		orphan := filepath.Join(settings.RepositoryCache, fmt.Sprintf("orphan-%d-index.yaml", index))
		file, createErr := os.Create(orphan) //nolint:gosec // Test path is controlled by t.TempDir.
		require.NoError(t, createErr)
		require.NoError(t, file.Truncate(maxDynamicRepositoryIndexBytes))
		require.NoError(t, file.Close())
	}

	err = validateDynamicRepositoryQuota(repo.NewFile(), "new-repository", stagedIndex, settings)
	require.ErrorContains(t, err, "dynamic Helm repository cache exceeds")
	assert.True(t, isDynamicRepositoryPath("dynamic-users/user/repositories.yaml"))
	assert.True(t, isScopedRepositoryPath("users/user/repositories.yaml"))
}

func TestAddRepositoryOverQuotaLeavesStoreUnchanged(t *testing.T) {
	server := newUpdateIndexServer(t, "chart-a", false)
	settings := newIsolatedEnvSettings(t)
	settings.RepositoryConfig = filepath.Join(
		filepath.Dir(settings.RepositoryConfig), "dynamic-users", "user", "repositories.yaml")
	settings.RepositoryCache = filepath.Join(settings.RepositoryCache, "dynamic-users", "user")
	require.NoError(t, os.MkdirAll(filepath.Dir(settings.RepositoryConfig), privateRepositoryFolderMode))

	repositories := repo.NewFile()
	for index := range maxDynamicRepositories {
		repositories.Update(&repo.Entry{Name: fmt.Sprintf("repo-%d", index), URL: server.URL})
	}

	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	err := addRepository(AddUpdateRepoRequest{Name: "one-too-many", URL: server.URL}, settings)
	require.ErrorIs(t, err, errDynamicRepositoryLimit)

	saved, err := repo.LoadFile(settings.RepositoryConfig)
	require.NoError(t, err)
	assert.Len(t, saved.Repositories, maxDynamicRepositories)
	assert.False(t, saved.Has("one-too-many"))
	assert.NoFileExists(t, filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("one-too-many")))
	assert.NoFileExists(t, filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile("one-too-many")))
}

func TestDynamicRepositoryQuotaCountsReplacementIndexInCache(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	settings.RepositoryConfig = filepath.Join(
		filepath.Dir(settings.RepositoryConfig),
		"dynamic-users",
		"user",
		"repositories.yaml",
	)
	settings.RepositoryCache = filepath.Join(filepath.Dir(settings.RepositoryCache), "dynamic-users", "user")
	require.NoError(t, os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode))

	for index := 0; index < 4; index++ {
		orphan := filepath.Join(settings.RepositoryCache, fmt.Sprintf("orphan-%d-index.yaml", index))
		file, err := os.Create(orphan) //nolint:gosec // Test path is controlled by t.TempDir.
		require.NoError(t, err)
		require.NoError(t, file.Truncate(maxDynamicRepositoryIndexBytes))
		require.NoError(t, file.Close())
	}

	replacementName := "replacement"
	stagedIndex := filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(replacementName))
	require.NoError(t, os.WriteFile(stagedIndex, []byte("index"), privateRepositoryFileMode))

	err := validateDynamicRepositoryQuota(repo.NewFile(), replacementName, stagedIndex, settings)
	require.ErrorContains(t, err, "dynamic Helm repository cache exceeds")
}

func TestDynamicRepositoryQuotaCountsRetainedChartsFile(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	settings.RepositoryConfig = filepath.Join(
		filepath.Dir(settings.RepositoryConfig),
		"dynamic-users",
		"user",
		"repositories.yaml",
	)
	settings.RepositoryCache = filepath.Join(
		filepath.Dir(settings.RepositoryCache),
		"dynamic-users",
		"user",
	)
	require.NoError(t, os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode))

	name := "replacement"
	chartsPath := filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile(name))
	chartsFile, err := os.Create(chartsPath) //nolint:gosec // Test path is controlled.
	require.NoError(t, err)
	require.NoError(t, chartsFile.Truncate(maxDynamicRepositoryTotalBytes))
	require.NoError(t, chartsFile.Close())

	stagedIndex := filepath.Join(settings.RepositoryCache, "staged-index.yaml")
	require.NoError(t, os.WriteFile(stagedIndex, []byte("index"), privateRepositoryFileMode))

	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: name, URL: "https://charts.example.test"})
	err = validateDynamicRepositoryQuota(repositories, name, stagedIndex, settings)
	require.ErrorContains(t, err, "dynamic Helm repository cache exceeds")
}

func TestDynamicRepositoryQuotaBoundsSerializedConfig(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	settings.RepositoryConfig = filepath.Join(
		filepath.Dir(settings.RepositoryConfig),
		"dynamic-users",
		"user",
		"repositories.yaml",
	)
	settings.RepositoryCache = filepath.Join(filepath.Dir(settings.RepositoryCache), "dynamic-users", "user")
	require.NoError(t, os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode))

	stagedIndex := filepath.Join(settings.RepositoryCache, "metadata-index.yaml")
	require.NoError(t, os.WriteFile(stagedIndex, []byte("index"), privateRepositoryFileMode))

	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{
		Name:     "metadata",
		URL:      "https://charts.example.test",
		Password: strings.Repeat("x", int(maxDynamicRepositoryConfigBytes)),
	})

	err := validateDynamicRepositoryQuota(repositories, "metadata", stagedIndex, settings)
	require.ErrorContains(t, err, "dynamic Helm repository config exceeds")
}

func TestBoundedRepositoryGetterSupportsCustomDefaultTransport(t *testing.T) {
	originalTransport := http.DefaultTransport
	http.DefaultTransport = roundTripperFunc(func(request *http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("unexpected request to %s", request.URL)
	})

	t.Cleanup(func() { http.DefaultTransport = originalTransport })

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := w.Write([]byte("apiVersion: v1\nentries: {}\n"))
		require.NoError(t, err)
	}))
	t.Cleanup(server.Close)

	getter := &boundedRepositoryGetter{
		entry:   &repo.Entry{URL: server.URL},
		limit:   maxRepositoryIndexBytes,
		timeout: time.Second,
	}
	contents, err := getter.Get(server.URL)
	require.NoError(t, err)
	assert.Contains(t, contents.String(), "entries")
}

//nolint:funlen // One table verifies the compatibility policy in every store mode.
func TestConfiguredRepositoryGetterBoundsEveryStoreMode(t *testing.T) {
	index := []byte("apiVersion: v1\nentries: {}\n")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		username, password, ok := request.BasicAuth()
		require.True(t, ok)
		assert.Equal(t, "repository-user", username)
		assert.Equal(t, "repository-password", password)

		_, err := w.Write(index)
		require.NoError(t, err)
	}))
	t.Cleanup(server.Close)

	tests := []struct {
		name      string
		configure func(*cli.EnvSettings)
		limit     int64
		timeout   time.Duration
	}{
		{
			name: "authenticated user",
			configure: func(settings *cli.EnvSettings) {
				root := filepath.Dir(settings.RepositoryConfig)
				settings.RepositoryConfig = filepath.Join(root, "users", "alice", "repositories.yaml")
				settings.RepositoryCache = filepath.Join(root, "users", "alice", "cache")
			},
			limit:   maxRepositoryIndexBytes,
			timeout: generalRepositoryIndexDownloadTimeout,
		},
		{
			name: "shared unsafe store",
			configure: func(settings *cli.EnvSettings) {
				root := filepath.Dir(settings.RepositoryConfig)
				settings.RepositoryConfig = filepath.Join(root, "shared", "repositories.yaml")
				settings.RepositoryCache = filepath.Join(root, "shared", "cache")
			},
			limit:   maxRepositoryIndexBytes,
			timeout: generalRepositoryIndexDownloadTimeout,
		},
		{
			name: "desktop store",
			configure: func(*cli.EnvSettings) {
			},
			limit:   maxRepositoryIndexBytes,
			timeout: generalRepositoryIndexDownloadTimeout,
		},
		{
			name: "dynamic user quota",
			configure: func(settings *cli.EnvSettings) {
				root := filepath.Dir(settings.RepositoryConfig)
				settings.RepositoryConfig = filepath.Join(root, "dynamic-users", "alice", "repositories.yaml")
				settings.RepositoryCache = filepath.Join(root, "dynamic-users", "alice", "cache")
			},
			limit:   maxDynamicRepositoryIndexBytes,
			timeout: repositoryIndexDownloadTimeout,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			settings := newIsolatedEnvSettings(t)
			test.configure(settings)
			require.NoError(t, os.MkdirAll(settings.RepositoryCache, 0o700))

			chartRepo, err := newConfiguredChartRepository(&repo.Entry{
				Name:     "bounded",
				URL:      server.URL,
				Username: "repository-user",
				Password: "repository-password",
			}, settings)
			require.NoError(t, err)

			bounded, ok := chartRepo.Client.(*boundedRepositoryGetter)
			require.True(t, ok)
			assert.Equal(t, test.limit, bounded.limit)
			assert.Equal(t, test.timeout, bounded.timeout)

			indexPath, err := chartRepo.DownloadIndexFile()
			require.NoError(t, err)
			assert.FileExists(t, indexPath)
		})
	}
}

func TestBoundedRepositoryGetterRejectsOversizedChunkedBody(t *testing.T) {
	const limit = 1024

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		flusher, ok := w.(http.Flusher)
		require.True(t, ok)

		w.Header().Set("Transfer-Encoding", "chunked")
		_, err := w.Write(bytes.Repeat([]byte("x"), limit))
		require.NoError(t, err)
		flusher.Flush()

		_, err = w.Write([]byte("x"))
		require.NoError(t, err)
	}))
	t.Cleanup(server.Close)

	getter := &boundedRepositoryGetter{
		entry:   &repo.Entry{URL: server.URL},
		limit:   limit,
		timeout: time.Second,
	}
	_, err := getter.Get(server.URL)
	require.ErrorIs(t, err, errRepositoryIndexTooLarge)
}

func TestBoundedRepositoryGetterAcceptsSuccessfulChunkedBody(t *testing.T) {
	const contents = "apiVersion: v1\nentries: {}\n"

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		flusher, ok := w.(http.Flusher)
		require.True(t, ok)

		_, err := w.Write([]byte(contents))
		require.NoError(t, err)
		flusher.Flush()
	}))
	t.Cleanup(server.Close)

	getter := &boundedRepositoryGetter{
		entry:   &repo.Entry{URL: server.URL},
		limit:   maxRepositoryIndexBytes,
		timeout: time.Second,
	}
	result, err := getter.Get(server.URL)
	require.NoError(t, err)
	assert.Equal(t, contents, result.String())
}

func TestBoundedRepositoryGetterTimesOutStalledBody(t *testing.T) {
	released := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := w.Write([]byte("apiVersion: v1\n"))
		require.NoError(t, err)
		w.(http.Flusher).Flush()
		<-released
	}))

	t.Cleanup(func() {
		close(released)
		server.Close()
	})

	getter := &boundedRepositoryGetter{
		entry:   &repo.Entry{URL: server.URL},
		limit:   maxRepositoryIndexBytes,
		timeout: 50 * time.Millisecond,
	}
	started := time.Now()
	_, err := getter.Get(server.URL)
	require.Error(t, err)
	assert.Less(t, time.Since(started), time.Second)
}

func TestRepositoryDownloadCAFileReplacesSystemRoots(t *testing.T) {
	trustedServer := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(trustedServer.Close)

	caFile := filepath.Join(t.TempDir(), "trusted-ca.pem")
	caPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: trustedServer.Certificate().Raw,
	})
	require.NoError(t, os.WriteFile(caFile, caPEM, privateRepositoryFileMode))

	tlsConfig, err := repositoryDownloadTLSConfig(&repo.Entry{CAFile: caFile}, nil)
	require.NoError(t, err)
	require.NotNil(t, tlsConfig.RootCAs)

	expectedRoots := x509.NewCertPool()
	require.True(t, expectedRoots.AppendCertsFromPEM(caPEM))
	assert.True(t, tlsConfig.RootCAs.Equal(expectedRoots))

	_, err = trustedServer.Certificate().Verify(x509.VerifyOptions{Roots: tlsConfig.RootCAs})
	require.NoError(t, err)
}

// writeTestKeyPair writes the test server's certificate and key as PEM files,
// which also work as a client certificate.
func writeTestKeyPair(t *testing.T, server *httptest.Server) (string, string) {
	t.Helper()

	certFile := filepath.Join(t.TempDir(), "client.crt")
	keyFile := filepath.Join(t.TempDir(), "client.key")

	key, err := x509.MarshalPKCS8PrivateKey(server.TLS.Certificates[0].PrivateKey)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{
		Type: "CERTIFICATE", Bytes: server.Certificate().Raw,
	}), privateRepositoryFileMode))
	require.NoError(t, os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{
		Type: "PRIVATE KEY", Bytes: key,
	}), privateRepositoryFileMode))

	return certFile, keyFile
}

func TestUpdateRepositoryPresentsSavedClientCertificate(t *testing.T) {
	presented := make(chan int, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presented <- len(r.TLS.PeerCertificates)

		_, _ = w.Write([]byte("apiVersion: v1\nentries: {}\n"))
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequestClientCert, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	t.Cleanup(server.Close)

	certFile, keyFile := writeTestKeyPair(t, server)
	settings := newIsolatedEnvSettings(t)
	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{
		Name: "private", URL: server.URL, CAFile: certFile, CertFile: certFile, KeyFile: keyFile,
	})
	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	require.NoError(t, UpdateRepository("private", server.URL, settings))
	assert.Equal(t, 1, <-presented)
}

func TestRepositoryDownloadRejectsUnusableTLSFiles(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(server.Close)

	certFile, _ := writeTestKeyPair(t, server)
	missing := filepath.Join(t.TempDir(), "missing.pem")
	notPEM := filepath.Join(t.TempDir(), "not-a-certificate.pem")
	require.NoError(t, os.WriteFile(notPEM, []byte("not a certificate"), privateRepositoryFileMode))

	tests := []struct {
		name      string
		entry     *repo.Entry
		wantError string
	}{
		{"missing CA file", &repo.Entry{CAFile: missing}, "read repository CA file"},
		{"CA file without certificates", &repo.Entry{CAFile: notPEM}, "contains no certificates"},
		{"client certificate without its key", &repo.Entry{CertFile: certFile}, "load repository client certificate"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			tlsConfig, err := repositoryDownloadTLSConfig(test.entry, nil)
			require.ErrorContains(t, err, test.wantError)
			assert.Nil(t, tlsConfig)
		})
	}
}

func TestDependencyRepositoryRefreshBoundsEveryStoreMode(t *testing.T) {
	tests := []struct {
		name       string
		configure  func(*cli.EnvSettings)
		limit      int64
		registered bool
	}{
		{name: "general store", limit: maxRepositoryIndexBytes, registered: true},
		{
			name: "dynamic store",
			configure: func(settings *cli.EnvSettings) {
				root := filepath.Dir(settings.RepositoryConfig)
				settings.RepositoryConfig = filepath.Join(root, "dynamic-users", "alice", "repositories.yaml")
			},
			limit:      maxDynamicRepositoryIndexBytes,
			registered: true,
		},
		{
			name:  "unregistered dependency",
			limit: maxRepositoryIndexBytes,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			settings := newIsolatedEnvSettings(t)
			if test.configure != nil {
				test.configure(settings)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Length", strconv.FormatInt(test.limit+1, 10))
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(server.Close)

			repositories := repo.NewFile()
			if test.registered {
				repositories.Update(&repo.Entry{Name: "dependency", URL: server.URL})
			}

			require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

			err := refreshDependencyRepositoryIndexes(
				[]*chart.Dependency{{Repository: server.URL}},
				settings,
			)
			require.ErrorIs(t, err, errRepositoryIndexTooLarge)
		})
	}
}

func TestDependencyRepositoryRefreshPreservesEntryIdentityForDuplicateURLs(t *testing.T) {
	seen := make(map[string]int)

	var seenMu sync.Mutex

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username, _, ok := r.BasicAuth()
		require.True(t, ok)

		seenMu.Lock()
		seen[username]++
		seenMu.Unlock()

		_, err := w.Write([]byte("apiVersion: v1\nentries: {}\n"))
		require.NoError(t, err)
	}))
	t.Cleanup(server.Close)

	settings := newIsolatedEnvSettings(t)

	repositories := repo.NewFile()
	for _, identity := range []string{"first", "second"} {
		repositories.Update(&repo.Entry{
			Name:     identity,
			URL:      server.URL,
			Username: identity,
			Password: identity + "-password",
		})
	}

	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	require.NoError(t, refreshDependencyRepositoryIndexes(
		[]*chart.Dependency{{Repository: server.URL}},
		settings,
	))

	seenMu.Lock()
	assert.Equal(t, 1, seen["first"])
	assert.Equal(t, 1, seen["second"])
	seenMu.Unlock()

	for _, identity := range []string{"first", "second"} {
		_, err := os.Stat(filepath.Join(
			settings.RepositoryCache,
			helmpath.CacheIndexFile(identity),
		))
		require.NoError(t, err)
	}
}

func TestDependencyRepositoryRefreshIgnoresUnrelatedConfiguredRepository(t *testing.T) {
	healthy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := w.Write([]byte("apiVersion: v1\nentries: {}\n"))
		require.NoError(t, err)
	}))
	t.Cleanup(healthy.Close)

	unrelatedRequests := 0
	unrelated := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		unrelatedRequests++

		http.Error(w, "offline", http.StatusServiceUnavailable)
	}))
	t.Cleanup(unrelated.Close)

	settings := newIsolatedEnvSettings(t)
	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{Name: "healthy", URL: healthy.URL})
	repositories.Update(&repo.Entry{Name: "unrelated", URL: unrelated.URL})
	require.NoError(t, repositories.WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	require.NoError(t, refreshDependencyRepositoryIndexes(
		[]*chart.Dependency{{Repository: "@healthy"}},
		settings,
	))
	assert.Zero(t, unrelatedRequests)
	assert.FileExists(t, filepath.Join(
		settings.RepositoryCache,
		helmpath.CacheIndexFile("healthy"),
	))
}

func TestDependencyRepositoryRefreshPreparesUnregisteredRepository(t *testing.T) {
	index := []byte("apiVersion: v1\nentries: {}\n")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := w.Write(index)
		require.NoError(t, err)
	}))
	t.Cleanup(server.Close)

	settings := newIsolatedEnvSettings(t)
	require.NoError(t, repo.NewFile().WriteFile(
		settings.RepositoryConfig,
		privateRepositoryFileMode,
	))

	require.NoError(t, refreshDependencyRepositoryIndexes(
		[]*chart.Dependency{{
			Name:       "child",
			Repository: server.URL,
		}},
		settings,
	))

	matches, err := filepath.Glob(filepath.Join(
		settings.RepositoryCache,
		"helm-manager-*-index.yaml",
	))
	require.NoError(t, err)
	require.Len(t, matches, 1)
	assert.FileExists(t, matches[0])
}

func TestDependencyRepositoryRefreshTimesOutStalledIndex(t *testing.T) {
	for _, dynamic := range []bool{false, true} {
		t.Run(fmt.Sprintf("dynamic=%t", dynamic), func(t *testing.T) {
			previousGeneralTimeout := generalRepositoryIndexDownloadTimeout
			previousDynamicTimeout := repositoryIndexDownloadTimeout

			// Only the selected store's timeout is short enough for the time bound.
			generalRepositoryIndexDownloadTimeout = 2 * time.Second
			repositoryIndexDownloadTimeout = 2 * time.Second

			if dynamic {
				repositoryIndexDownloadTimeout = 50 * time.Millisecond
			} else {
				generalRepositoryIndexDownloadTimeout = 50 * time.Millisecond
			}

			t.Cleanup(func() {
				generalRepositoryIndexDownloadTimeout = previousGeneralTimeout
				repositoryIndexDownloadTimeout = previousDynamicTimeout
			})

			released := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, err := w.Write([]byte("apiVersion: v1\n"))
				require.NoError(t, err)
				w.(http.Flusher).Flush()
				<-released
			}))

			t.Cleanup(func() {
				close(released)
				server.Close()
			})

			settings := newIsolatedEnvSettings(t)
			if dynamic {
				root := filepath.Dir(settings.RepositoryConfig)
				settings.RepositoryConfig = filepath.Join(root, "dynamic-users", "alice", "repositories.yaml")
			}

			require.NoError(t, repo.NewFile().WriteFile(
				settings.RepositoryConfig,
				privateRepositoryFileMode,
			))

			started := time.Now()
			err := refreshDependencyRepositoryIndexes(
				[]*chart.Dependency{{Repository: server.URL}},
				settings,
			)
			require.Error(t, err)
			assert.Less(t, time.Since(started), time.Second)
		})
	}
}

func TestDependencyRepositoryRefreshUsesOnePreparationDeadline(t *testing.T) {
	previousIndexTimeout := generalRepositoryIndexDownloadTimeout
	previousRefreshTimeout := dependencyRefreshTimeout
	generalRepositoryIndexDownloadTimeout = time.Second
	dependencyRefreshTimeout = 100 * time.Millisecond

	t.Cleanup(func() {
		generalRepositoryIndexDownloadTimeout = previousIndexTimeout
		dependencyRefreshTimeout = previousRefreshTimeout
	})

	slowRepository := func() *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			time.Sleep(80 * time.Millisecond)

			_, _ = w.Write([]byte("apiVersion: v1\nentries: {}\n"))
		}))
	}

	first := slowRepository()
	t.Cleanup(first.Close)

	second := slowRepository()
	t.Cleanup(second.Close)

	settings := newIsolatedEnvSettings(t)
	require.NoError(t, repo.NewFile().WriteFile(
		settings.RepositoryConfig,
		privateRepositoryFileMode,
	))

	started := time.Now()
	err := refreshDependencyRepositoryIndexes(
		[]*chart.Dependency{
			{Repository: first.URL},
			{Repository: second.URL},
		},
		settings,
	)
	require.Error(t, err)
	assert.Less(t, time.Since(started), 500*time.Millisecond)
}

// roundTripperFunc adapts a test function to http.RoundTripper.
type roundTripperFunc func(*http.Request) (*http.Response, error)

// RoundTrip invokes the adapted transport function.
func (fn roundTripperFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return fn(request)
}

func TestPrepareRepositoryEntryPreservesCredentialsForUnchangedPolicies(t *testing.T) {
	enabled := true
	request := AddUpdateRepoRequest{
		Name:                  "existing",
		URL:                   "https://charts.example.test",
		InsecureSkipTLSverify: &enabled,
		PassCredentialsAll:    &enabled,
	}
	repositories := repo.NewFile()
	repositories.Update(&repo.Entry{
		Name:                  request.Name,
		URL:                   request.URL,
		Username:              "admin",
		Password:              "secret",
		InsecureSkipTLSverify: true,
		PassCredentialsAll:    true,
	})

	updated, replacing := prepareRepositoryEntry(repositories, request)
	require.True(t, replacing)
	assert.Equal(t, "admin", updated.Username)
	assert.Equal(t, "secret", updated.Password)
}

func TestAddRepositoryReplacementPublishesConsistentSnapshot(t *testing.T) {
	settings, serverA := seedMutableRepository(t)
	serverB := newUpdateIndexServer(t, "chart-b", false)
	indexPublished := make(chan struct{})
	resumePublish := make(chan struct{})

	afterRepositoryIndexPublish = func() {
		close(indexPublished)
		<-resumePublish
	}

	t.Cleanup(func() { afterRepositoryIndexPublish = nil })

	replaceResult := make(chan error, 1)
	go func() {
		replaceResult <- addRepository(
			AddUpdateRepoRequest{Name: "mutable", URL: serverB.URL},
			settings,
		)
	}()

	<-indexPublished

	readerDone := make(chan struct{}, 1)

	go func() {
		chart, repositoryURL, err := readRepositorySnapshot(settings)
		assert.NoError(t, err)
		assert.Equal(t, "mutable/chart-b", chart)
		assert.Equal(t, serverB.URL, repositoryURL)

		readerDone <- struct{}{}
	}()

	select {
	case <-readerDone:
		t.Fatal("reader observed the repository state during POST replacement")
	case <-time.After(50 * time.Millisecond):
	}

	close(resumePublish)
	require.NoError(t, <-replaceResult)

	<-readerDone
	requireRepositorySnapshot(t, settings, "chart-b", serverB.URL)
	assert.NotEqual(t, serverA.URL, serverB.URL)
}

func assertRepoBodyLimit(
	t *testing.T,
	prefix string,
	method string,
	call func(http.ResponseWriter, *http.Request),
	exactBody string,
	exactCode int,
	exactSub string,
) {
	t.Helper()

	oversized := `{"name":"repo","url":"https://example.test","padding":"` +
		strings.Repeat("a", int(maxRepositoryRequestBytes)) + `"}`
	oversizedTrailing := `{"name":"repo","url":"https://example.test"}` +
		strings.Repeat(" ", int(maxRepositoryRequestBytes))

	tests := []struct {
		name     string
		body     string
		wantCode int
		wantSub  string
	}{
		{name: prefix + "_oversized", body: oversized, wantCode: http.StatusRequestEntityTooLarge},
		{name: prefix + "_oversized_trailing_ws", body: oversizedTrailing, wantCode: http.StatusRequestEntityTooLarge},
		{
			name:     prefix + "_trailing_json_value",
			body:     `{"name":"repo","url":"https://example.test"}{}`,
			wantCode: http.StatusBadRequest,
		},
		{name: prefix + "_malformed_json", body: "{invalid", wantCode: http.StatusBadRequest},
		{name: prefix + "_exact_limit_decodes", body: exactBody, wantCode: exactCode, wantSub: exactSub},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequestWithContext(context.Background(), method,
				"/clusters/minikube/helm/repositories", strings.NewReader(tc.body))
			require.NoError(t, err)

			rr := httptest.NewRecorder()
			call(rr, req)
			assert.Equal(t, tc.wantCode, rr.Code)

			if tc.wantSub != "" {
				assert.Contains(t, rr.Body.String(), tc.wantSub)
			}
		})
	}
}

func TestRepoHandlers_RequestBodyLimit(t *testing.T) {
	h, err := NewHandlerWithSettings(cache.New[interface{}](), newIsolatedEnvSettings(t))
	require.NoError(t, err)

	addPrefix := `{"url":"https://example.test"}`
	addExact := addPrefix + strings.Repeat(" ", int(maxRepositoryRequestBytes)-len(addPrefix))
	updPrefix := `{"name":"missing","url":"https://example.test"}`
	updExact := updPrefix + strings.Repeat(" ", int(maxRepositoryRequestBytes)-len(updPrefix))

	assertRepoBodyLimit(t, "add_repo", http.MethodPost, h.AddRepo,
		addExact, http.StatusBadRequest, "name is required")
	assertRepoBodyLimit(t, "update_repo", http.MethodPut, h.UpdateRepository,
		updExact, http.StatusNotFound, "")
}
