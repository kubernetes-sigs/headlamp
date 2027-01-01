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
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

func readRepositoryFiles(t *testing.T, settings *cli.EnvSettings) (string, string) {
	t.Helper()

	config, err := os.ReadFile(settings.RepositoryConfig)
	require.NoError(t, err)

	index, err := os.ReadFile(filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("mutable")))
	require.NoError(t, err)

	return string(config), string(index)
}

// writeInterruptedUpdate leaves the journal of an update that stopped after
// staging the given files in transactionDir.
func writeInterruptedUpdate(t *testing.T, settings *cli.EnvSettings, transactionDir string, staged ...string) {
	t.Helper()

	require.NoError(t, os.MkdirAll(transactionDir, privateRepositoryFolderMode))

	for _, name := range staged {
		require.NoError(t, os.WriteFile(
			filepath.Join(transactionDir, name), []byte("staged"), privateRepositoryFileMode))
	}

	journal, err := json.Marshal(repositoryUpdateJournal{
		TransactionDir: transactionDir,
		RepositoryName: "mutable",
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(repositoryUpdateJournalPath(settings), journal, privateRepositoryFileMode))
}

// requireRepositoryOperationsFail runs every operation that first completes an
// interrupted update, and requires each one to fail with that update's error.
func requireRepositoryOperationsFail(t *testing.T, settings *cli.EnvSettings, check func(error) bool) {
	t.Helper()

	request := AddUpdateRepoRequest{Name: "other", URL: "https://charts.example.test"}
	operations := map[string]func() error{
		"add":    func() error { return addRepository(request, settings) },
		"update": func() error { return UpdateRepository("mutable", request.URL, settings) },
		"remove": func() error { return RemoveRepository("mutable", settings) },
		"list": func() error {
			_, err := listRepositories(settings)
			return err
		},
		"list charts": func() error {
			_, err := listCharts("", settings)
			return err
		},
		"snapshot": func() error {
			_, _, err := snapshotRepositorySettings(settings)
			return err
		},
	}

	for name, operation := range operations {
		err := operation()
		require.Error(t, err, name)
		assert.True(t, check(err), "%s: %v", name, err)
	}
}

func TestUnusableInterruptedUpdateLeavesRepositoriesUnchanged(t *testing.T) {
	previousSlots := repositorySnapshotSlots
	repositorySnapshotSlots = make(chan struct{}, 1)

	t.Cleanup(func() { repositorySnapshotSlots = previousSlots })

	index := helmpath.CacheIndexFile("mutable")
	invalidJournal := func(err error) bool {
		return err.Error() == "invalid interrupted Helm repository update journal"
	}

	tests := []struct {
		name    string
		folder  string
		outside bool
		staged  []string
		check   func(error) bool
	}{
		{
			name: "folder outside the repository folder", folder: repositoryUpdatePrefix + "outside", outside: true,
			staged: []string{"repositories.yaml", index}, check: invalidJournal,
		},
		{
			name: "folder that is not an update", folder: "unrelated",
			staged: []string{"repositories.yaml", index}, check: invalidJournal,
		},
		{name: "no staged files", folder: repositoryUpdatePrefix + "empty", check: os.IsNotExist},
		{
			name: "staged index without its config", folder: repositoryUpdatePrefix + "partial",
			staged: []string{index}, check: os.IsNotExist,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			settings, _ := seedMutableRepository(t)
			config, index := readRepositoryFiles(t, settings)

			parent := filepath.Dir(settings.RepositoryConfig)
			if test.outside {
				parent = t.TempDir()
			}

			transactionDir := filepath.Join(parent, test.folder)
			writeInterruptedUpdate(t, settings, transactionDir, test.staged...)
			requireRepositoryOperationsFail(t, settings, test.check)

			currentConfig, currentIndex := readRepositoryFiles(t, settings)
			assert.Equal(t, config, currentConfig)
			assert.Equal(t, index, currentIndex)
			assert.DirExists(t, transactionDir)
			assert.Empty(t, repositorySnapshotSlots, "a failed snapshot must give its slot back")
		})
	}
}

func TestCorruptUpdateJournalIsReported(t *testing.T) {
	settings, _ := seedMutableRepository(t)
	config, index := readRepositoryFiles(t, settings)
	require.NoError(t, os.WriteFile(repositoryUpdateJournalPath(settings), []byte("{"), privateRepositoryFileMode))

	_, err := listRepositories(settings)
	require.ErrorContains(t, err, "decoding interrupted Helm repository update")

	currentConfig, currentIndex := readRepositoryFiles(t, settings)
	assert.Equal(t, config, currentConfig)
	assert.Equal(t, index, currentIndex)
}

func TestUpdateJournalBoundsAndFileTypeChecks(t *testing.T) {
	t.Run("oversized journal is rejected", func(t *testing.T) {
		settings, _ := seedMutableRepository(t)
		config, index := readRepositoryFiles(t, settings)
		oversized := bytes.Repeat([]byte("a"), int(maxRepositoryUpdateJournalBytes)+1)
		require.NoError(t, os.WriteFile(repositoryUpdateJournalPath(settings), oversized, privateRepositoryFileMode))

		_, err := listRepositories(settings)
		require.ErrorContains(t, err, "Helm repository update journal exceeds")

		currentConfig, currentIndex := readRepositoryFiles(t, settings)
		assert.Equal(t, config, currentConfig)
		assert.Equal(t, index, currentIndex)
	})

	t.Run("non-regular journal is rejected", func(t *testing.T) {
		settings, _ := seedMutableRepository(t)
		config, index := readRepositoryFiles(t, settings)
		require.NoError(t, os.Mkdir(repositoryUpdateJournalPath(settings), privateRepositoryFolderMode))

		_, err := listRepositories(settings)
		if runtime.GOOS == "windows" {
			require.ErrorContains(t, err, "file is not regular")
		} else {
			require.ErrorContains(t, err, "Helm repository update journal is not a regular file")
		}

		currentConfig, currentIndex := readRepositoryFiles(t, settings)
		assert.Equal(t, config, currentConfig)
		assert.Equal(t, index, currentIndex)
	})
}

// A folder in place of a file makes publishing that file fail on every platform.
func replaceWithFolder(t *testing.T, path string) {
	t.Helper()

	require.NoError(t, os.Remove(path))
	require.NoError(t, os.MkdirAll(filepath.Join(path, "entry"), privateRepositoryFolderMode))
}

func TestUpdateRepositoryRestoresIndexWhenConfigCannotBePublished(t *testing.T) {
	settings, _ := seedMutableRepository(t)
	_, index := readRepositoryFiles(t, settings)
	replacement := newUpdateIndexServer(t, "chart-b", false)

	afterRepositoryIndexPublish = func() {
		_, published := readRepositoryFiles(t, settings)
		assert.Contains(t, published, "chart-b")
		replaceWithFolder(t, settings.RepositoryConfig)
	}

	t.Cleanup(func() { afterRepositoryIndexPublish = nil })

	require.Error(t, UpdateRepository("mutable", replacement.URL, settings))

	restored, err := os.ReadFile(filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("mutable")))
	require.NoError(t, err)
	assert.Equal(t, index, string(restored))
	assert.NoFileExists(t, repositoryUpdateJournalPath(settings))
}

func TestUpdateRepositoryKeepsConfigWhenIndexCannotBePublished(t *testing.T) {
	settings, original := seedMutableRepository(t)
	replacement := newUpdateIndexServer(t, "chart-b", false)

	replaceWithFolder(t, filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile("mutable")))
	require.Error(t, UpdateRepository("mutable", replacement.URL, settings))

	loaded, err := repo.LoadFile(settings.RepositoryConfig)
	require.NoError(t, err)
	assert.Equal(t, original.URL, loaded.Get("mutable").URL)
	assert.NoFileExists(t, repositoryUpdateJournalPath(settings))
}

func TestRepositorySnapshotOfInvalidConfigFreesItsSlot(t *testing.T) {
	previousSlots := repositorySnapshotSlots
	repositorySnapshotSlots = make(chan struct{}, 1)

	t.Cleanup(func() { repositorySnapshotSlots = previousSlots })

	settings, _ := seedMutableRepository(t)
	require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), privateRepositoryFileMode))

	_, _, err := snapshotRepositorySettings(settings)
	require.Error(t, err)
	assert.Empty(t, repositorySnapshotSlots)

	leftovers, err := fs.Glob(os.DirFS(filepath.Dir(settings.RepositoryCache)), repositorySnapshotPrefix+"*")
	require.NoError(t, err)
	assert.Empty(t, leftovers)
}
