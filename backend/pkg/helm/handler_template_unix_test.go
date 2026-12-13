//go:build !windows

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

package helm_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/stretchr/testify/require"
	helmcli "helm.sh/helm/v3/pkg/cli"
)

func TestUserTemplateRejectsNamedPipeWithoutBlocking(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")

	require.NoError(t, syscall.Mkfifo(templateConfig, 0o600))
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	t.Setenv("HEADLAMP_HELM_REPOSITORY_TEMPLATE_CONFIG", templateConfig)
	t.Setenv("HEADLAMP_HELM_REPOSITORY_TEMPLATE_CACHE", templateCache)

	settings := helmcli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	handler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), settings)
	require.NoError(t, err)

	result := make(chan error, 1)

	go func() {
		_, err := handler.ForUser("alice", true, "authority")
		result <- err
	}()

	select {
	case err := <-result:
		require.Error(t, err)
	case <-time.After(time.Second):
		t.Fatal("provisioning from a named pipe blocked")
	}
}

func TestUserTemplateUsesPrivatePermissions(t *testing.T) {
	templateDir := t.TempDir()
	templateConfig := filepath.Join(templateDir, "repositories.yaml")
	templateCache := filepath.Join(templateDir, "cache")
	require.NoError(t, os.MkdirAll(templateCache, 0o750))
	require.NoError(t, os.WriteFile(
		templateConfig,
		[]byte("apiVersion: v1\nrepositories:\n- name: trusted\n  url: https://example.test\n"),
		0o600,
	))
	require.NoError(t, os.WriteFile(
		filepath.Join(templateCache, "trusted-index.yaml"),
		[]byte("apiVersion: v1\nentries: {}\n"),
		0o600,
	))
	t.Setenv("HEADLAMP_HELM_REPOSITORY_TEMPLATE_CONFIG", templateConfig)
	t.Setenv("HEADLAMP_HELM_REPOSITORY_TEMPLATE_CACHE", templateCache)

	settings := helmcli.New()
	settings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	settings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	handler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), settings)
	require.NoError(t, err)

	userHandler, err := handler.ForUser("alice", true, "authority")
	require.NoError(t, err)
	t.Cleanup(userHandler.ReleaseUser)

	configInfo, err := os.Stat(userHandler.RepositoryConfig)
	require.NoError(t, err)
	assertPermissions(t, configInfo, 0o600)

	dirInfo, err := os.Stat(filepath.Dir(userHandler.RepositoryConfig))
	require.NoError(t, err)
	assertPermissions(t, dirInfo, 0o700)

	require.NoError(t, os.Chmod(userHandler.RepositoryConfig, 0o644)) //nolint:gosec // Deliberate legacy mode.
	userHandler.RemoveRepo(
		httptest.NewRecorder(),
		httptest.NewRequestWithContext(
			context.Background(),
			http.MethodDelete,
			"/repositories/remove?name=trusted",
			nil,
		),
	)
	rewrittenInfo, err := os.Stat(userHandler.RepositoryConfig)
	require.NoError(t, err)
	assertPermissions(t, rewrittenInfo, 0o600)
}

func assertPermissions(t *testing.T, info os.FileInfo, want os.FileMode) {
	t.Helper()

	require.Equal(t, want, info.Mode().Perm())
}
