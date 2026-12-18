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

package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/clusterdiscovery"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/time/rate"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestBuildHeadlampCFG(t *testing.T) {
	store := kubeconfig.NewContextStore()

	t.Run("maps basic fields and splits proxy urls", func(t *testing.T) {
		conf := &config.Config{
			AppName:                "Branded Headlamp",
			Port:                   4444,
			InCluster:              true,
			InClusterContextName:   "test-incluster",
			InsecureSsl:            true,
			KubeConfigDir:          "/kubeconfigs",
			PluginsDir:             "/plugins",
			UserPluginsDir:         "/user-plugins",
			AllowKubeconfigChanges: true,
			EnableServiceProxy:     new(false),
			WatchPluginsChanges:    false,
			BaseURL:                "/headlamp",
			ProxyURLs:              "http://proxy1,http://proxy2",
			CacheMaxClientsets:     512,
		}

		headlampCFG := buildHeadlampCFG(conf, store)

		assert.Equal(t, "Branded Headlamp", headlampCFG.AppName)
		assert.Equal(t, uint(4444), headlampCFG.Port)
		assert.True(t, headlampCFG.UseInCluster)
		assert.Equal(t, "test-incluster", headlampCFG.InClusterContextName)
		assert.True(t, headlampCFG.Insecure)
		assert.Equal(t, "/kubeconfigs", headlampCFG.KubeConfigDir)
		assert.Equal(t, "/plugins", headlampCFG.PluginDir)
		assert.Equal(t, "/user-plugins", headlampCFG.UserPluginDir)
		assert.True(t, headlampCFG.AllowKubeconfigChanges)
		assert.Equal(t, conf.EnableServiceProxy, headlampCFG.EnableServiceProxy)
		assert.False(t, headlampCFG.WatchPluginsChanges)
		assert.Equal(t, "/headlamp", headlampCFG.BaseURL)
		assert.Equal(t, []string{"http://proxy1", "http://proxy2"}, headlampCFG.ProxyURLs)
		assert.Equal(t, store, headlampCFG.KubeConfigStore)
		assert.Equal(t, 512, headlampCFG.CacheMaxClientsets)
	})

	t.Run("empty proxy urls yields empty slice", func(t *testing.T) {
		conf := &config.Config{ProxyURLs: ""}

		headlampCFG := buildHeadlampCFG(conf, store)

		assert.Empty(t, headlampCFG.ProxyURLs)
	})

	t.Run("trims spaces around proxy urls and drops empty entries", func(t *testing.T) {
		conf := &config.Config{ProxyURLs: " http://proxy1 , http://proxy2/*,,"}

		headlampCFG := buildHeadlampCFG(conf, store)

		assert.Equal(t, []string{"http://proxy1", "http://proxy2/*"}, headlampCFG.ProxyURLs)

		c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{HeadlampCFG: headlampCFG}}

		allowed, err := c.proxyURLAllowed("http://proxy2/api")
		require.NoError(t, err)
		assert.True(t, allowed)
	})
}

func TestLoadAdminSettings(t *testing.T) {
	writeSettings := func(t *testing.T, contents string) string {
		t.Helper()

		path := filepath.Join(t.TempDir(), "settings.json")
		require.NoError(t, os.WriteFile(path, []byte(contents), 0o600))

		return path
	}

	t.Run("no path yields no settings", func(t *testing.T) {
		settings, err := loadAdminSettings("")

		require.NoError(t, err)
		assert.Nil(t, settings)
	})

	t.Run("valid json is passed through verbatim", func(t *testing.T) {
		contents := `{"settings":{"tableRowsPerPageOptions":{"$value":[10,20]}}}`
		settings, err := loadAdminSettings(writeSettings(t, contents))

		require.NoError(t, err)
		assert.JSONEq(t, contents, string(settings))
	})

	t.Run("missing file is an error", func(t *testing.T) {
		_, err := loadAdminSettings(filepath.Join(t.TempDir(), "absent.json"))

		require.ErrorContains(t, err, "reading settings file")
	})

	t.Run("invalid json is an error", func(t *testing.T) {
		_, err := loadAdminSettings(writeSettings(t, "{not json"))

		require.ErrorContains(t, err, "not valid JSON")
	})

	t.Run("non-object json is an error", func(t *testing.T) {
		_, err := loadAdminSettings(writeSettings(t, `["not", "a", "settings", "object"]`))

		require.ErrorContains(t, err, "must contain a JSON object")
	})
}

func TestBuildHeadlampCFGDiscoverySources(t *testing.T) {
	conf := &config.Config{DiscoverySources: map[string]clusterdiscovery.Settings{
		"cluster_inventory": {Enabled: true, Namespaces: "team-a,team-b"},
		"cluster_api":       {Enabled: true, Namespaces: "workloads"},
		"third_source":      {Enabled: true, Namespaces: "another"},
	}}

	headlampCFG := buildHeadlampCFG(conf, kubeconfig.NewContextStore())

	assert.Equal(t, conf.DiscoverySources, headlampCFG.DiscoverySources)
}

func TestSplitOIDCScopes(t *testing.T) {
	assert.Equal(t,
		[]string{"profile", "email", "offline_access"},
		splitOIDCScopes("profile, email, , offline_access"),
	)
	assert.Empty(t, splitOIDCScopes(" ,\t"))
}

func TestCreateHeadlampConfig_ConfiguresCacheMaxClientsets(t *testing.T) {
	k8cache.ResetForTesting()
	t.Cleanup(k8cache.ResetForTesting)

	conf := &config.Config{
		AppName:            "Headlamp Test",
		CacheMaxClientsets: 128,
		SessionTTL:         86400,
	}

	headlampConfig := createHeadlampConfig(conf)
	assert.NotNil(t, headlampConfig)
	assert.Equal(t, 128, headlampConfig.ClientsetCache.MaxClientsetsForTesting())
}

func TestCreateHeadlampConfig_AppliesCacheMaxClientsetsToProductionCache(t *testing.T) {
	k8cache.ResetForTesting()
	t.Cleanup(k8cache.ResetForTesting)

	headlampConfig := createHeadlampConfig(&config.Config{
		CacheMaxClientsets: 2,
		SessionTTL:         86400,
	})
	require.NotNil(t, headlampConfig.ClientsetCache)

	for i := range 3 {
		key := fmt.Sprintf("cluster-%d", i)
		context := &kubeconfig.Context{
			Name:        key,
			Cluster:     &api.Cluster{Server: "https://" + key + ".example.test"},
			AuthInfo:    &api.AuthInfo{},
			KubeContext: &api.Context{Cluster: key},
		}
		_, err := headlampConfig.ClientsetCache.GetClientSet(key, context, "token")
		require.NoError(t, err)
	}

	assert.Equal(t, 2, headlampConfig.ClientsetCache.Len())
}

func TestCreateHeadlampConfig_AppliesHelmRepositoryFailureLimits(t *testing.T) {
	type appliedLimits struct {
		limit rate.Limit
		burst int
		delay time.Duration
	}

	var applied []appliedLimits

	previous := applyHelmRepositoryFailureLimits
	applyHelmRepositoryFailureLimits = func(limit rate.Limit, burst int, delay time.Duration) {
		applied = append(applied, appliedLimits{limit: limit, burst: burst, delay: delay})
	}

	t.Cleanup(func() { applyHelmRepositoryFailureLimits = previous })

	k8cache.ResetForTesting()
	t.Cleanup(k8cache.ResetForTesting)

	limitArgs := []string{
		"go run ./cmd", "--helm-repository-failure-rate=3/h",
		"--helm-repository-failure-burst=2", "--helm-repository-failure-delay=0",
	}

	conf, err := config.Parse(limitArgs)
	require.NoError(t, err)
	require.NotNil(t, createHeadlampConfig(conf))
	assert.Empty(t, applied, "limits must not be applied while Helm is disabled")

	conf, err = config.Parse(append(limitArgs, "--enable-helm"))
	require.NoError(t, err)
	require.NotNil(t, createHeadlampConfig(conf))
	require.Len(t, applied, 1)
	assert.InDelta(t, 3.0/3600, float64(applied[0].limit), 1e-12)
	assert.Equal(t, 2, applied[0].burst)
	assert.Zero(t, applied[0].delay)
}

func TestCreateHeadlampConfig_CacheMaxClientsetsPrecedence(t *testing.T) {
	t.Run("omitted option preserves legacy HEADLAMP_MAX_CLIENTSETS", func(t *testing.T) {
		k8cache.ResetForTesting()
		t.Cleanup(k8cache.ResetForTesting)
		t.Setenv("HEADLAMP_MAX_CLIENTSETS", "1024")

		conf, err := config.Parse([]string{"go run ./cmd"})
		require.NoError(t, err)

		headlampConfig := createHeadlampConfig(conf)
		assert.NotNil(t, headlampConfig)
		assert.Equal(t, 1024, headlampConfig.ClientsetCache.MaxClientsetsForTesting())
	})

	t.Run("explicit --cache-max-clientsets=256 overrides HEADLAMP_MAX_CLIENTSETS", func(t *testing.T) {
		k8cache.ResetForTesting()
		t.Cleanup(k8cache.ResetForTesting)
		t.Setenv("HEADLAMP_MAX_CLIENTSETS", "1024")

		conf, err := config.Parse([]string{"go run ./cmd", "--cache-max-clientsets=256"})
		require.NoError(t, err)

		headlampConfig := createHeadlampConfig(conf)
		assert.NotNil(t, headlampConfig)
		assert.Equal(t, 256, headlampConfig.ClientsetCache.MaxClientsetsForTesting())
	})
}

func TestCreateHeadlampConfig_InitializesClientsetCache(t *testing.T) {
	conf := &config.Config{}
	cfg := createHeadlampConfig(conf)

	assert.NotNil(t, cfg.ClientsetCache, "createHeadlampConfig must initialize ClientsetCache")
}

func TestCreateHeadlampHandler_DefaultsNilClientsetCache(t *testing.T) {
	store := kubeconfig.NewContextStore()
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			TelemetryHandler: &telemetry.RequestHandler{},
			Cache:            cache.New[interface{}](),
		},
	}

	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)

	_ = createHeadlampHandler(ctx, cfg)

	assert.NotNil(t, cfg.ClientsetCache, "createHeadlampHandler must initialize nil ClientsetCache")
}

func TestBuildHeadlampCFGServerIdleTimeout(t *testing.T) {
	store := kubeconfig.NewContextStore()

	conf, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=650s"})
	require.NoError(t, err)

	headlampCFG := buildHeadlampCFG(conf, store)
	assert.Equal(t, 650*time.Second, headlampCFG.ServerIdleTimeout)
	assert.True(t, headlampCFG.ServerIdleTimeoutExplicit)

	zeroConf, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=0"})
	require.NoError(t, err)

	zeroCFG := buildHeadlampCFG(zeroConf, store)
	assert.Zero(t, zeroCFG.ServerIdleTimeout)
	assert.True(t, zeroCFG.ServerIdleTimeoutExplicit)

	headlampCfg := createHeadlampConfig(conf)
	assert.Equal(t, 650*time.Second, headlampCfg.ServerIdleTimeout)
	assert.True(t, headlampCfg.ServerIdleTimeoutExplicit)
}

func newIdleTimeoutTestConfig(timeout time.Duration, explicit bool) *HeadlampConfig {
	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ServerIdleTimeout:         timeout,
				ServerIdleTimeoutExplicit: explicit,
			},
		},
	}
}

func TestNewHTTPServer_AppliesIdleTimeout(t *testing.T) {
	handler := http.NewServeMux()

	tests := []struct {
		name string
		cfg  *HeadlampConfig
		want time.Duration
	}{
		{name: "nil config preserves default idle timeout", cfg: nil, want: serverIdleTimeout},
		{
			name: "zero-value HeadlampCFG without explicit flag preserves default idle timeout",
			cfg:  newIdleTimeoutTestConfig(0, false),
			want: serverIdleTimeout,
		},
		{
			name: "negative direct struct timeout falls back to safe default",
			cfg:  newIdleTimeoutTestConfig(-5*time.Second, true),
			want: serverIdleTimeout,
		},
		{
			name: "positive configured idle timeout is applied",
			cfg:  newIdleTimeoutTestConfig(650*time.Second, true),
			want: 650 * time.Second,
		},
		{
			name: "explicit zero disables idle timeout",
			cfg:  newIdleTimeoutTestConfig(0, true),
			want: 0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := newHTTPServer(tc.cfg, "127.0.0.1:4466", handler)
			assert.Equal(t, "127.0.0.1:4466", srv.Addr)
			assert.Equal(t, handler, srv.Handler)
			assert.Equal(t, serverReadHeaderTimeout, srv.ReadHeaderTimeout)
			assert.Equal(t, tc.want, srv.IdleTimeout)
		})
	}
}

func startKeepAliveTestServer(t *testing.T, idleTimeout time.Duration, explicit bool) string {
	t.Helper()

	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	srv := newHTTPServer(newIdleTimeoutTestConfig(idleTimeout, explicit), ln.Addr().String(), handler)

	go func() {
		_ = srv.Serve(ln)
	}()

	t.Cleanup(func() { _ = srv.Close() })

	return ln.Addr().String()
}

func sendKeepAliveRequest(t *testing.T, conn net.Conn, reader *bufio.Reader, addr string) (int, error) {
	t.Helper()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+addr+"/health", nil)
	require.NoError(t, err)
	require.NoError(t, req.Write(conn))

	resp, err := http.ReadResponse(reader, req)
	if err != nil {
		return 0, err
	}

	_, _ = io.Copy(io.Discard, resp.Body)
	require.NoError(t, resp.Body.Close())

	return resp.StatusCode, nil
}

func dialKeepAliveTestConn(t *testing.T, addr string) (net.Conn, *bufio.Reader) {
	t.Helper()

	conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", addr)
	require.NoError(t, err)

	t.Cleanup(func() { _ = conn.Close() })

	return conn, bufio.NewReader(conn)
}

func TestNewHTTPServer_KeepAliveIdleTimeoutBehavior(t *testing.T) {
	t.Run("closes persistent connection after configured idle timeout", func(t *testing.T) {
		addr := startKeepAliveTestServer(t, 30*time.Millisecond, true)
		conn, reader := dialKeepAliveTestConn(t, addr)

		status, err := sendKeepAliveRequest(t, conn, reader, addr)
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, status)

		// Wait for the server to close the idle socket rather than relying on a fixed sleep.
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))

		_, peekErr := reader.Peek(1)
		require.ErrorIs(t, peekErr, io.EOF, "server should close idle keep-alive connection")
		require.NoError(t, conn.SetReadDeadline(time.Time{}))

		_, err = sendKeepAliveRequest(t, conn, reader, addr)
		require.Error(t, err, "idle persistent connection should fail after server close")
	})

	for _, tc := range []struct {
		name    string
		timeout time.Duration
	}{
		{name: "keeps persistent connection open when idle timeout is raised", timeout: 5 * time.Second},
		{name: "keeps persistent connection open when idle timeout is explicitly disabled (0)", timeout: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			addr := startKeepAliveTestServer(t, tc.timeout, true)
			conn, reader := dialKeepAliveTestConn(t, addr)

			status, err := sendKeepAliveRequest(t, conn, reader, addr)
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, status)

			time.Sleep(100 * time.Millisecond)

			status, err = sendKeepAliveRequest(t, conn, reader, addr)
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, status)
		})
	}
}
