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

package helm //nolint:testpackage // Tests cover unexported helm release handlers.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

// newTestCache returns an in-memory cache usable in tests.
func newTestCache() cache.Cache[interface{}] {
	return cache.New[interface{}]()
}

// fakeClientConfig builds a minimal in-memory kubeconfig.
func fakeClientConfig() clientcmd.ClientConfig {
	cfg := clientcmdapi.NewConfig()
	cfg.Clusters["test"] = &clientcmdapi.Cluster{
		Server: "https://127.0.0.1:6443",
	}
	cfg.AuthInfos["test"] = &clientcmdapi.AuthInfo{}
	cfg.Contexts["test"] = &clientcmdapi.Context{
		Cluster:  "test",
		AuthInfo: "test",
	}
	cfg.CurrentContext = "test"

	return clientcmd.NewDefaultClientConfig(*cfg, &clientcmd.ConfigOverrides{})
}

func TestNewHandler(t *testing.T) {
	c := newTestCache()
	h, err := NewHandler(c)
	require.NoError(t, err)
	assert.NotNil(t, h)
	assert.Equal(t, c, h.Cache)
}

func TestNewHandlerWithSettings(t *testing.T) {
	c := newTestCache()
	s := cli.New()
	h, err := NewHandlerWithSettings(c, s)
	require.NoError(t, err)
	assert.NotNil(t, h)
	assert.Equal(t, s, h.EnvSettings)
	assert.Equal(t, c, h.Cache)
}

func TestSetAndGetReleaseStatusNoError(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	err = h.setReleaseStatus("install", "myrelease", "processing", nil)
	require.NoError(t, err)

	s, err := h.getReleaseStatus("install", "myrelease")
	require.NoError(t, err)
	assert.Equal(t, "processing", s.Status)
	assert.Nil(t, s.Err)
}

func TestSetAndGetReleaseStatusWithError(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	releaseErr := errors.New("something went wrong")
	err = h.setReleaseStatus("upgrade", "myrelease", "failed", releaseErr)
	require.NoError(t, err)

	s, err := h.getReleaseStatus("upgrade", "myrelease")
	require.NoError(t, err)
	assert.Equal(t, "failed", s.Status)
	require.NotNil(t, s.Err)
	assert.Equal(t, "something went wrong", *s.Err)
}

func TestReleaseStatusIsolationByOwnerAuthorityAndNamespace(t *testing.T) {
	sharedCache := newTestCache()
	owners := []*Handler{
		{Cache: sharedCache, actionStatusScope: "alice-cluster-a"},
		{Cache: sharedCache, actionStatusScope: "bob-cluster-a"},
		{Cache: sharedCache, actionStatusScope: "alice-cluster-b"},
	}
	namespaces := []string{"team-a", "team-b", "team-a"}
	actions := []string{"install", "upgrade", "rollback", "uninstall"}

	for _, action := range actions {
		t.Run(action, func(t *testing.T) {
			expected := []string{processing, failed, success}

			errs := make(chan error, len(owners))
			for i := range owners {
				i := i
				go func() {
					statusErr := map[int]error{1: fmt.Errorf("%s bob failed", action)}[i]
					errs <- owners[i].setReleaseStatusForNamespace(
						action, namespaces[i], "same-release", expected[i], statusErr,
					)
				}()
			}

			for range owners {
				require.NoError(t, <-errs)
			}

			for i, owner := range owners {
				status, err := owner.getReleaseStatusForNamespace(
					action, namespaces[i], "same-release",
				)
				require.NoError(t, err)
				assert.Equal(t, expected[i], status.Status)

				if i == 1 {
					require.NotNil(t, status.Err)
					assert.Contains(t, *status.Err, action+" bob failed")
				}
			}
		})
	}

	for _, action := range actions {
		_, err := owners[0].getReleaseStatusForNamespace(action, "team-c", "same-release")
		assert.Error(t, err)
	}
}

func TestActionStatusAliasResolvesLatestNamespace(t *testing.T) {
	h := &Handler{Cache: newTestCache(), actionStatusScope: "alice-cluster"}
	require.NoError(t, h.setReleaseStatusForNamespace("install", "team-a", "release", success, nil))

	namespace, err := h.actionStatusNamespace("install", "release")
	require.NoError(t, err)
	assert.Equal(t, "team-a", namespace)

	setAlias := func(namespaces map[string]time.Time) {
		t.Helper()
		require.NoError(t, h.Cache.SetWithTTL(
			context.Background(),
			h.actionStatusAliasKey("install", "release"),
			actionStatusAlias{Namespaces: namespaces},
			statusCacheTimeout,
		))
	}

	now := time.Now()
	setAlias(map[string]time.Time{
		"team-a": now.Add(time.Minute),
		"team-b": now.Add(2 * time.Minute),
	})

	namespace, err = h.actionStatusNamespace("install", "release")
	require.NoError(t, err)
	assert.Equal(t, "team-b", namespace)

	setAlias(map[string]time.Time{
		"team-a": now.Add(time.Minute),
		"team-c": now.Add(2 * time.Minute),
		"team-b": now.Add(2 * time.Minute),
	})

	// Map iteration order varies between reads, so repeat the tied lookup.
	for range 16 {
		namespace, err = h.actionStatusNamespace("install", "release")
		require.NoError(t, err)
		assert.Equal(t, "team-b", namespace)
	}

	setAlias(map[string]time.Time{
		"team-a": now.Add(time.Minute),
		"team-b": now.Add(-time.Second),
	})

	namespace, err = h.actionStatusNamespace("install", "release")
	require.NoError(t, err)
	assert.Equal(t, "team-a", namespace)

	setAlias(map[string]time.Time{"team-a": now.Add(-time.Second)})

	_, err = h.actionStatusNamespace("install", "release")
	require.Error(t, err)
}

func TestActionStatusAliasPrunesAndBoundsNamespaceCandidates(t *testing.T) { //nolint:funlen // alias lifecycle table.
	t.Run("prunes expired candidates", func(t *testing.T) {
		h := &Handler{Cache: newTestCache(), actionStatusScope: "alice-cluster"}
		require.NoError(t, h.setReleaseStatusForNamespace("install", "old", "release", success, nil))

		value, err := h.Cache.Get(context.Background(), h.actionStatusAliasKey("install", "release"))
		require.NoError(t, err)
		data, err := json.Marshal(value)
		require.NoError(t, err)

		var alias actionStatusAlias
		require.NoError(t, json.Unmarshal(data, &alias))
		alias.Namespaces["old"] = time.Now().Add(-time.Second)
		require.NoError(t, h.Cache.SetWithTTL(
			context.Background(),
			h.actionStatusAliasKey("install", "release"),
			alias,
			statusCacheTimeout,
		))

		require.NoError(t, h.setReleaseStatusForNamespace("install", "current", "release", success, nil))
		aliasValue, err := h.readActionStatusAlias("install", "release")
		require.NoError(t, err)
		assert.Equal(t, map[string]time.Time{"current": aliasValue.Namespaces["current"]}, aliasValue.Namespaces)
	})

	t.Run("marks exhausted alias ambiguous", func(t *testing.T) {
		h := &Handler{Cache: newTestCache(), actionStatusScope: "alice-cluster"}
		for i := range maxActionStatusNamespaces + 1 {
			require.NoError(t, h.setReleaseStatusForNamespace(
				"install",
				fmt.Sprintf("namespace-%02d", i),
				"release",
				success,
				nil,
			))
		}

		alias, err := h.readActionStatusAlias("install", "release")
		require.NoError(t, err)
		assert.Len(t, alias.Namespaces, maxActionStatusNamespaces)
		assert.True(t, alias.Overflow)
		assert.True(t, alias.OverflowUntil.After(time.Now()))

		_, err = h.actionStatusNamespace("install", "release")
		require.Error(t, err)

		alias.Namespaces = map[string]time.Time{
			"survivor": time.Now().Add(statusCacheTimeout),
		}
		alias.OverflowUntil = time.Now().Add(-time.Second)
		require.NoError(t, h.Cache.SetWithTTL(
			context.Background(),
			h.actionStatusAliasKey("install", "release"),
			alias,
			statusCacheTimeout,
		))

		namespace, err := h.actionStatusNamespace("install", "release")
		require.NoError(t, err)
		assert.Equal(t, "survivor", namespace)
	})

	t.Run("rejects oversized namespace", func(t *testing.T) {
		h := &Handler{Cache: newTestCache(), actionStatusScope: "alice-cluster"}
		err := h.setReleaseStatusForNamespace(
			"install",
			strings.Repeat("x", maxActionStatusNamespaceLength+1),
			"release",
			success,
			nil,
		)
		assert.ErrorContains(t, err, "namespace is longer")
	})
}

func TestForAuthorityScopesUsernameLessActionStatus(t *testing.T) {
	base := &Handler{Cache: newTestCache()}
	clusterA := base.ForAuthority("cluster-a")
	clusterB := base.ForAuthority("cluster-b")

	require.NoError(t, clusterA.setReleaseStatusForNamespace(
		"install", "default", "release", success, nil,
	))
	status, err := clusterA.getReleaseStatusForNamespace("install", "default", "release")
	require.NoError(t, err)
	assert.Equal(t, success, status.Status)

	_, err = clusterB.getReleaseStatusForNamespace("install", "default", "release")
	require.Error(t, err)
}

func TestGetReleaseStatusCacheMiss(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	s, err := h.getReleaseStatus("install", "nonexistent")
	// cache miss must return an error and no status
	assert.Error(t, err)
	assert.Nil(t, s)
}

func TestSetReleaseStatusOverwritesPreviousValue(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	require.NoError(t, h.setReleaseStatus("install", "myrelease", "processing", nil))
	require.NoError(t, h.setReleaseStatus("install", "myrelease", "success", nil))

	s, err := h.getReleaseStatus("install", "myrelease")
	require.NoError(t, err)
	assert.Equal(t, "success", s.Status)
}

func TestSetReleaseStatusSilentDoesNotPanic(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)
	// should not panic even when called with an error value
	h.setReleaseStatusSilent("delete", "myrelease", "failed", errors.New("oops"))

	s, err := h.getReleaseStatus("delete", "myrelease")
	require.NoError(t, err)
	assert.Equal(t, "failed", s.Status)
}

func TestRestConfigGetterToRESTConfig(t *testing.T) {
	g := &restConfigGetter{
		clientConfig: fakeClientConfig(),
		namespace:    "default",
	}

	cfg, err := g.ToRESTConfig()
	require.NoError(t, err)
	assert.Equal(t, "https://127.0.0.1:6443", cfg.Host)
}

func TestRestConfigGetterToRawKubeConfigLoader(t *testing.T) {
	cc := fakeClientConfig()
	g := &restConfigGetter{clientConfig: cc, namespace: "default"}
	assert.Equal(t, cc, g.ToRawKubeConfigLoader())
}

func TestRestConfigGetterToDiscoveryClient(t *testing.T) {
	g := &restConfigGetter{
		clientConfig: fakeClientConfig(),
		namespace:    "default",
	}

	dc, err := g.ToDiscoveryClient()
	require.NoError(t, err)
	assert.NotNil(t, dc)
}

func TestRestConfigGetterToRESTMapper(t *testing.T) {
	g := &restConfigGetter{
		clientConfig: fakeClientConfig(),
		namespace:    "default",
	}

	rm, err := g.ToRESTMapper()
	require.NoError(t, err)
	assert.NotNil(t, rm)
}

func TestNewActionConfig(t *testing.T) {
	cfg, err := NewActionConfig(fakeClientConfig(), "default")
	require.NoError(t, err)
	assert.NotNil(t, cfg)
}

func TestNewActionConfigLogger(t *testing.T) {
	var (
		loggedMsg    string
		loggedFields map[string]string
	)

	oldLogger := logger.SetLogFunc(func(level uint, fields map[string]string, err interface{}, msg string) {
		loggedMsg = msg
		loggedFields = fields
	})
	defer logger.SetLogFunc(oldLogger)

	cfg, err := NewActionConfig(fakeClientConfig(), "test-namespace")
	require.NoError(t, err)
	require.NotNil(t, cfg)
	require.NotNil(t, cfg.Log)

	cfg.Log("release %s created with %d revisions", "my-app", 2)
	assert.Equal(t, "release my-app created with 2 revisions", loggedMsg)
	assert.Equal(t, "test-namespace", loggedFields["namespace"])

	cfg.Log("clearing release cache")
	assert.Equal(t, "clearing release cache", loggedMsg)
}

func TestSetReleaseStatusKeyIsolation(t *testing.T) {
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	require.NoError(t, h.setReleaseStatus("install", "rel", "processing", nil))
	require.NoError(t, h.setReleaseStatus("upgrade", "rel", "success", nil))

	install, err := h.getReleaseStatus("install", "rel")
	require.NoError(t, err)
	assert.Equal(t, "processing", install.Status)

	upgrade, err := h.getReleaseStatus("upgrade", "rel")
	require.NoError(t, err)
	assert.Equal(t, "success", upgrade.Status)
}

func TestNewActionConfigDeferredKubeError(t *testing.T) {
	badCC := clientcmd.NewDefaultClientConfig(clientcmdapi.Config{}, &clientcmd.ConfigOverrides{})
	// Helm defers kubeconfig errors to actual API calls, not Init
	// so this returns a valid config even with empty kubeconfig
	cfg, err := NewActionConfig(badCC, "default")
	require.NoError(t, err)
	assert.NotNil(t, cfg)
}

func TestRestConfigGetterToDiscoveryClientBadConfig(t *testing.T) {
	g := &restConfigGetter{
		clientConfig: clientcmd.NewDefaultClientConfig(clientcmdapi.Config{}, &clientcmd.ConfigOverrides{}),
		namespace:    "default",
	}
	_, err := g.ToDiscoveryClient()
	assert.Error(t, err)
}

func TestRestConfigGetterToDiscoveryClientInvalidCAData(t *testing.T) {
	cfg := clientcmdapi.NewConfig()
	cfg.Clusters["test"] = &clientcmdapi.Cluster{
		Server:                   "https://127.0.0.1:6443",
		CertificateAuthorityData: []byte("not a certificate"),
	}
	cfg.AuthInfos["test"] = &clientcmdapi.AuthInfo{}
	cfg.Contexts["test"] = &clientcmdapi.Context{Cluster: "test", AuthInfo: "test"}
	cfg.CurrentContext = "test"

	g := &restConfigGetter{
		clientConfig: clientcmd.NewDefaultClientConfig(*cfg, &clientcmd.ConfigOverrides{}),
		namespace:    "default",
	}

	// The REST config is valid, but the HTTP client cannot load the CA data.
	_, err := g.ToRESTConfig()
	require.NoError(t, err)

	dc, err := g.ToDiscoveryClient()
	require.Error(t, err)
	assert.Nil(t, dc)
}

func TestRestConfigGetterToRESTMapperBadConfig(t *testing.T) {
	g := &restConfigGetter{
		clientConfig: clientcmd.NewDefaultClientConfig(clientcmdapi.Config{}, &clientcmd.ConfigOverrides{}),
		namespace:    "default",
	}
	_, err := g.ToRESTMapper()
	assert.Error(t, err)
}

func TestGetReleaseStatusUnmarshalError(t *testing.T) {
	c := newTestCache()
	h, err := NewHandler(c)
	require.NoError(t, err)

	key := h.releaseStatusKey("install", "", "badrelease")
	err = c.SetWithTTL(context.Background(), key, "this-is-not-a-stat-struct", statusCacheTimeout)
	require.NoError(t, err)

	_, err = h.getReleaseStatus("install", "badrelease")
	assert.Error(t, err)
}

const (
	helmExecHelperEnv = "HEADLAMP_TEST_HELM_EXEC_HELPER"
	helmExecCountEnv  = "HEADLAMP_TEST_HELM_EXEC_COUNT"
)

func TestHelmExecPluginProcess(t *testing.T) {
	if os.Getenv(helmExecHelperEnv) != "1" {
		return
	}

	if countFile := os.Getenv(helmExecCountEnv); countFile != "" {
		f, err := os.OpenFile(countFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600) //nolint:gosec // test counter path.
		if err == nil {
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}

	os.Exit(1)
}

func countHelmExecLines(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path) //nolint:gosec // test path.
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}

	require.NoError(t, err)

	return strings.Count(string(data), "\n")
}

func newFailingHelmExecConfig(t *testing.T, serverURL, countFile string) clientcmd.ClientConfig {
	t.Helper()

	exe, err := os.Executable()
	require.NoError(t, err)

	cfg := clientcmdapi.NewConfig()
	cfg.Clusters["test"] = &clientcmdapi.Cluster{
		Server:                serverURL,
		InsecureSkipTLSVerify: true,
	}
	cfg.AuthInfos["test"] = &clientcmdapi.AuthInfo{
		Exec: &clientcmdapi.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1beta1",
			Command:    exe,
			Args:       []string{"-test.run=^TestHelmExecPluginProcess$"},
			Env: []clientcmdapi.ExecEnvVar{
				{Name: helmExecHelperEnv, Value: "1"},
				{Name: helmExecCountEnv, Value: countFile},
			},
			InteractiveMode: clientcmdapi.IfAvailableExecInteractiveMode,
		},
	}
	cfg.Contexts["test"] = &clientcmdapi.Context{Cluster: "test", AuthInfo: "test"}
	cfg.CurrentContext = "test"

	return clientcmd.NewDefaultClientConfig(*cfg, &clientcmd.ConfigOverrides{})
}

func TestRestConfigGetterBlocksPausedExecInDiscoveryAndActionConfig(t *testing.T) {
	countFile := filepath.Join(t.TempDir(), "count")

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	cc := newFailingHelmExecConfig(t, upstream.URL, countFile)
	h, err := NewHandler(newTestCache())
	require.NoError(t, err)

	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/?namespace=default", nil)
	h.ListRelease(cc, rec1, req1)
	assert.Equal(t, http.StatusUnauthorized, rec1.Code)
	assert.Equal(t, "true", rec1.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Equal(t, 1, countHelmExecLines(t, countFile))

	getter := &restConfigGetter{clientConfig: cc, namespace: "default"}
	restCfg, err := getter.ToRESTConfig()
	require.NoError(t, err)
	assert.Nil(t, restCfg.ExecProvider)

	httpClient, err := rest.HTTPClientFor(restCfg)
	require.NoError(t, err)

	actionReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, upstream.URL+"/api", nil)
	require.NoError(t, err)

	resp, actionErr := httpClient.Do(actionReq)
	if resp != nil {
		_ = resp.Body.Close()
	}

	require.ErrorIs(t, actionErr, exec.ErrAuthPaused)

	dc, err := getter.ToDiscoveryClient()
	require.NoError(t, err)

	_, discErr := dc.ServerGroups()
	require.ErrorIs(t, discErr, exec.ErrAuthPaused)

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/?namespace=default", nil)
	h.ListRelease(cc, rec2, req2)
	assert.Equal(t, http.StatusUnauthorized, rec2.Code)
	assert.Equal(t, "true", rec2.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Equal(t, 1, countHelmExecLines(t, countFile))
}
