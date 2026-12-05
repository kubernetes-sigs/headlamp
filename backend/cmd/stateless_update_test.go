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

package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

// newEchoServer answers with its name and the credentials it was given.
func newEchoServer(t *testing.T, name string) string {
	t.Helper()

	// client-go sends credentials only over TLS.
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		//nolint:gosec // Echoing the header back to the test is the point.
		_, _ = fmt.Fprintf(w, "%s %s", name, r.Header.Get("Authorization"))
	}))
	t.Cleanup(server.Close)

	return server.URL
}

// A browser sends its kubeconfig with every request. A change to it must reach
// the cluster although the context is still cached.
func TestStatelessRequestUsesAChangedKubeconfig(t *testing.T) {
	first := newEchoServer(t, "first")
	second := newEchoServer(t, "second")

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	}

	// send proxies a request as the cluster route does, and returns the cached context.
	send := func(user, server, want string) *kubeconfig.Context {
		document := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- {name: c, cluster: {server: %q, insecure-skip-tls-verify: true}}
contexts:
- {name: prod, context: {cluster: c%s}}
users:
- {name: u, user: {token: new}}
- {name: old, user: {token: old}}
`, server, user)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/version", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "prod"})

		key, err := c.handleStatelessReq(req, base64.StdEncoding.EncodeToString([]byte(document)))
		require.NoError(t, err)

		cached, err := c.KubeConfigStore.GetContext(key)
		require.NoError(t, err)

		response := httptest.NewRecorder()
		require.NoError(t, cached.ProxyRequest(response, req))
		assert.Equal(t, want, response.Body.String())

		return cached
	}

	original := send(", user: old", first, "first Bearer old")
	assert.Same(t, original, send(", user: old", first, "first Bearer old"))

	send(", user: u", first, "first Bearer new")
	send(", user: u", second, "second Bearer new")

	// A context without a user is cached like any other.
	anonymous := send("", second, "second ")
	assert.Same(t, anonymous, send("", second, "second "))
}

// Without a user ID a kubeconfig is keyed by its cluster name, which a cluster
// of the server's own can have too. It must not take that cluster's place.
func TestStatelessRequestLeavesAConfiguredClusterAlone(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	}

	configured := &kubeconfig.Context{
		Name:     "prod",
		Cluster:  &api.Cluster{Server: "https://configured.example.com"},
		AuthInfo: &api.AuthInfo{},
	}
	require.NoError(t, c.KubeConfigStore.AddContext(configured))

	document := `apiVersion: v1
kind: Config
clusters:
- {name: c, cluster: {server: "https://supplied.example.com"}}
contexts:
- {name: prod, context: {cluster: c}}
`
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod"})

	key, err := c.handleStatelessReq(req, base64.StdEncoding.EncodeToString([]byte(document)))
	require.NoError(t, err)

	cached, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)
	assert.Same(t, configured, cached)
}

// changingStore replaces a context right after it is first added, as a concurrent
// request with another kubeconfig can.
type changingStore struct {
	kubeconfig.ContextStore
	changed *kubeconfig.Context
}

func (s *changingStore) AddContextWithKeyAndTTL(
	headlampContext *kubeconfig.Context, key string, ttl time.Duration,
) error {
	if err := s.ContextStore.AddContextWithKeyAndTTL(headlampContext, key, ttl); err != nil {
		return err
	}

	return s.ContextStore.AddContextWithKeyAndTTL(s.changed, key, ttl)
}

func statelessDocument(server string) string {
	return base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- {name: c, cluster: {server: %q}}
contexts:
- {name: prod, context: {cluster: c}}
`, server)))
}

func newStatelessConfig(store kubeconfig.ContextStore) *HeadlampConfig {
	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       store,
			},
			Cache: cache.New[interface{}](),
		},
	}
}

func TestStatelessRequestKeepsItsOwnConnection(t *testing.T) {
	c := newStatelessConfig(&changingStore{
		ContextStore: kubeconfig.NewContextStore(),
		changed: &kubeconfig.Context{
			Cluster:  &api.Cluster{Server: "https://concurrent.example.com"},
			AuthInfo: &api.AuthInfo{},
			Internal: true,
		},
	})

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod"})
	req.Header.Set("KUBECONFIG", statelessDocument("https://own.example.com"))

	bound, kContext := c.resolveRequestContext(req, "prod")
	require.NotNil(t, kContext)
	assert.Equal(t, "https://own.example.com", kContext.Cluster.Server)

	key, err := c.getContextKeyForRequest(bound)
	require.NoError(t, err)

	_, used, err := c.getContextWithWebSocketFallback(bound, key)
	require.NoError(t, err)
	assert.Same(t, kContext, used)
}

// A WebSocket sends no kubeconfig, so parsing a changed one must update the
// context that is cached for the browser.
func TestParseKubeConfigUpdatesACachedContext(t *testing.T) {
	c := newStatelessConfig(kubeconfig.NewContextStore())
	key := statelessContextKey("prod", "browser")

	parse := func(userID, server string) {
		body := fmt.Sprintf(`{"kubeconfigs": [%q]}`, statelessDocument(server))
		req := httptest.NewRequestWithContext(context.Background(),
			http.MethodPost, "/parseKubeConfig", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-HEADLAMP-USER-ID", userID)

		response := httptest.NewRecorder()
		c.parseKubeConfig(response, req)
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	}
	cachedServer := func() string {
		cached, err := c.KubeConfigStore.GetContext(key)
		require.NoError(t, err)

		return cached.Cluster.Server
	}

	parse("browser", "https://first.example.com")

	_, err := c.KubeConfigStore.GetContext(key)
	require.Error(t, err, "parsing must not add a context")

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod"})
	req.Header.Set("X-HEADLAMP-USER-ID", "browser")
	_, err = c.handleStatelessReq(req, statelessDocument("https://first.example.com"))
	require.NoError(t, err)

	parse("", "https://second.example.com")
	parse("another-browser", "https://second.example.com")
	assert.Equal(t, "https://first.example.com", cachedServer())

	parse("browser", "https://second.example.com")
	assert.Equal(t, "https://second.example.com", cachedServer())
}
