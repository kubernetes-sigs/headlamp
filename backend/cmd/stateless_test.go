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
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime"
)

//nolint:funlen // Table-driven test with multiple cluster configurations
func TestStatelessClustersKubeConfig(t *testing.T) {
	kubeConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfig := base64.StdEncoding.EncodeToString(kubeConfigByte)

	tests := []struct {
		name                string
		clusters            []KubeconfigRequest
		expectedState       int
		expectedNumClusters int
	}{
		{
			name: "valid",
			clusters: []KubeconfigRequest{
				{
					Kubeconfigs: []string{kubeConfig},
				},
			},
			expectedState:       http.StatusOK,
			expectedNumClusters: 2,
		},
		{
			name: "invalid",
			clusters: []KubeconfigRequest{
				{
					Kubeconfigs: []string{"badKubeconfig"},
				},
			},
			expectedState:       http.StatusBadRequest,
			expectedNumClusters: 0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache: cache,
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			for _, clusterReq := range tc.clusters {
				r, err := getResponseFromRestrictedEndpoint(handler, "POST", "/parseKubeConfig", clusterReq)
				if err != nil {
					t.Fatal(err)
				}

				assert.Equal(t, r.Code, tc.expectedState)

				// Verify if the created cluster matches what we asked to be created
				if r.Code == http.StatusOK {
					var config clientConfig

					err = json.Unmarshal(r.Body.Bytes(), &config)
					if err != nil {
						t.Fatal(err)
					}

					assert.Equal(t, tc.expectedNumClusters, len(config.Clusters))
				}
			}
		})
	}
}

func TestParseKubeConfigInvalidJSONReturnsBadRequest(t *testing.T) {
	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()
	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        "",
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache: cache,
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	token := uuid.New().String()
	require.NoError(t, os.Setenv("HEADLAMP_BACKEND_TOKEN", token))

	defer func() { _ = os.Unsetenv("HEADLAMP_BACKEND_TOKEN") }()

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"/parseKubeConfig",
		strings.NewReader("{"),
	)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", token)

	resp := &writeCountingResponseRecorder{ResponseRecorder: httptest.NewRecorder()}
	handler.ServeHTTP(resp, req)

	assert.Equal(t, http.StatusBadRequest, resp.Code)
	assert.Equal(t, 1, resp.writeHeaderCount)
	assert.GreaterOrEqual(t, resp.writeCount, 1)
	assert.Equal(t, "text/plain; charset=utf-8", resp.Header().Get("Content-Type"))
	assert.Equal(t, "Invalid JSON request body\n", resp.Body.String())
	assert.NotContains(t, resp.Body.String(), "clusters")
}

// writeCountingResponseRecorder wraps httptest.ResponseRecorder to count how
// many times Write and WriteHeader are called, so tests can assert that a
// handler writes one response header and the expected response body.
type writeCountingResponseRecorder struct {
	*httptest.ResponseRecorder
	writeCount       int
	writeHeaderCount int
}

func (r *writeCountingResponseRecorder) Write(b []byte) (int, error) {
	if r.writeHeaderCount == 0 {
		r.WriteHeader(http.StatusOK)
	}

	r.writeCount++

	return r.ResponseRecorder.Write(b)
}

func (r *writeCountingResponseRecorder) WriteHeader(code int) {
	r.writeHeaderCount++
	r.ResponseRecorder.WriteHeader(code)
}

func TestParseKubeConfigRequiresKubeconfigs(t *testing.T) {
	tests := []struct {
		name string
		body map[string]interface{}
	}{
		{
			name: "missing kubeconfigs",
			body: map[string]interface{}{},
		},
		{
			name: "singular kubeconfig",
			body: map[string]interface{}{
				"kubeconfig": "bad-or-empty-value",
			},
		},
		{
			name: "empty kubeconfigs",
			body: map[string]interface{}{
				"kubeconfigs": []string{},
			},
		},
		{
			name: "null kubeconfigs",
			body: map[string]interface{}{
				"kubeconfigs": nil,
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache: cache,
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			resp, err := getResponseFromRestrictedEndpoint(handler, "POST", "/parseKubeConfig", tc.body)
			require.NoError(t, err)

			assert.Equal(t, http.StatusBadRequest, resp.Code)
			assert.Equal(t, "kubeconfigs is required\n", resp.Body.String())
			assert.NotContains(t, resp.Body.String(), "clusters")
		})
	}
}

func TestParseKubeConfigValidClusterReturnedWhenBatchContainsInvalidEntry(t *testing.T) {
	kubeConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	validKubeConfig := base64.StdEncoding.EncodeToString(kubeConfigByte)

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()
	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        "",
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache: cache,
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	body := map[string]interface{}{
		"kubeconfigs": []string{validKubeConfig, "not-valid-base64-!!!"},
	}

	resp, err := getResponseFromRestrictedEndpoint(handler, "POST", "/parseKubeConfig", body)
	require.NoError(t, err)

	// Valid clusters should still be returned even though one entry in the batch is invalid.
	// Previously the whole batch would fail with 400, silently dropping all valid clusters.
	assert.Equal(t, http.StatusOK, resp.Code)

	var config clientConfig

	require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &config))
	assert.Greater(t, len(config.Clusters), 0, "expected valid clusters to be returned despite the invalid entry")
}

func TestStatelessClusterApiRequest(t *testing.T) {
	kubeConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfig := base64.StdEncoding.EncodeToString(kubeConfigByte)

	tests := []struct {
		name   string
		userID string
	}{
		{
			name:   "minikube",
			userID: uuid.New().String(),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()
			require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
				Name: "existing-configured", Cluster: &api.Cluster{Server: "https://configured"},
				KubeContext: &api.Context{Cluster: "existing-configured"},
			}))
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache:            cache,
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: &telemetry.RequestHandler{},
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)
			globalBefore := c.getClusters()
			require.NotEmpty(t, globalBefore)

			requestPath := fmt.Sprintf("/clusters/%s/version/", tc.name)
			//nolint:noctx // Test HTTP request does not require context cancellation
			req, err := http.NewRequest("GET", requestPath, nil)
			require.NoError(t, err)

			req.Header.Set("KUBECONFIG", kubeConfig)
			req.Header.Set("X-HEADLAMP-USER-ID", tc.userID)

			// Perform the request
			resp := httptest.NewRecorder()
			handler.ServeHTTP(resp, req)

			registered, err := c.KubeConfigStore.GetContext(statelessContextKey(tc.name, tc.userID))
			require.NoError(t, err)
			require.Equal(t, statelessContextKey(tc.name, tc.userID), registered.Name)
			require.Equal(t, tc.name, registered.KubeContext.Cluster)
			require.True(t, registered.Internal)
			require.Equal(t, globalBefore, c.getClusters(), "stateless registration must not change global clusters")
		})
	}
}

func TestMarshalCustomObject(t *testing.T) {
	// Create a mock runtime.Unknown object
	mockInfo := &runtime.Unknown{
		Raw: []byte(`{"customName": "test-cluster", "otherField": "value"}`),
	}

	result, err := MarshalCustomObject(mockInfo, "test-context")
	assert.NoError(t, err)
	assert.Equal(t, "test-cluster", result.CustomName)
}

func TestHandleStatelessReqUsesCustomDisplayNameAsContextKey(t *testing.T) {
	const userID = "user-a"

	const displayName = "display-cluster"

	rawKubeconfig := `apiVersion: v1
kind: Config
clusters:
- name: real-cluster
  cluster:
    server: https://example.invalid
contexts:
- name: raw-context
  context:
    cluster: real-cluster
    user: real-user
    extensions:
    - name: headlamp_info
      extension:
        customName: display-cluster
users:
- name: real-user
  user:
    token: test-token
current-context: raw-context
`

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()
	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache: cache,
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/display-cluster/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": displayName})
	req.Header.Set("X-HEADLAMP-USER-ID", userID)

	contextKey, err := c.handleStatelessReq(req, base64.StdEncoding.EncodeToString([]byte(rawKubeconfig)))
	require.NoError(t, err)

	expectedContextKey := statelessContextKey(displayName, userID)
	assert.Equal(t, expectedContextKey, contextKey)

	keys, err := kubeConfigStore.GetContextKeys()
	require.NoError(t, err)
	assert.Contains(t, keys, expectedContextKey)
}

func TestStatelessContextKeyCollision(t *testing.T) {
	first := statelessContextKey("ab", "c")
	second := statelessContextKey("a", "bc")

	assert.NotEqual(t, first, second)
}

func TestStatelessContextKeyWithoutUserID(t *testing.T) {
	assert.Equal(t, "cluster-a", statelessContextKey("cluster-a", ""))
}

func TestWebsocketConnContextKey(t *testing.T) { //nolint:funlen // Table covers comma spacing and header deletion.
	testCases := []struct {
		name           string
		protocols      string
		clusterName    string
		expectedKey    string
		expectedHeader string
		headerDeleted  bool
	}{
		{
			name:           "With authorization protocol",
			protocols:      "base64url.headlamp.authorization.k8s.io.user123, v4.channel.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    statelessContextKey("test-cluster", "user123"),
			expectedHeader: "v4.channel.k8s.io",
		},
		{
			name:           "Without authorization protocol",
			protocols:      "v4.channel.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    "test-cluster",
			expectedHeader: "v4.channel.k8s.io",
		},
		{
			name:           "No spaces with identity first",
			protocols:      "base64url.headlamp.authorization.k8s.io.user123,v4.channel.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    statelessContextKey("test-cluster", "user123"),
			expectedHeader: "v4.channel.k8s.io",
		},
		{
			name:           "No spaces with channel first",
			protocols:      "v4.channel.k8s.io,base64url.headlamp.authorization.k8s.io.user123",
			clusterName:    "test-cluster",
			expectedKey:    statelessContextKey("test-cluster", "user123"),
			expectedHeader: "v4.channel.k8s.io",
		},
		{
			name:           "Multiple remaining protocols without spaces",
			protocols:      "base64url.headlamp.authorization.k8s.io.user123,v4.channel.k8s.io,v3.channel.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    statelessContextKey("test-cluster", "user123"),
			expectedHeader: "v4.channel.k8s.io, v3.channel.k8s.io",
		},
		{
			name:          "Only identity protocol removes the header",
			protocols:     "base64url.headlamp.authorization.k8s.io.user123",
			clusterName:   "test-cluster",
			expectedKey:   statelessContextKey("test-cluster", "user123"),
			headerDeleted: true,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "/", nil)
			req.Header.Set("Sec-Websocket-Protocol", tc.protocols)

			key := websocketConnContextKey(req, tc.clusterName)
			assert.Equal(t, tc.expectedKey, key)

			if tc.headerDeleted {
				assert.Empty(t, req.Header.Values("Sec-Websocket-Protocol"))
			} else {
				assert.Equal(t, tc.expectedHeader, req.Header.Get("Sec-Websocket-Protocol"))
			}
		})
	}
}

func TestMarshalCustomObject_InvalidJSON(t *testing.T) {
	mockInfo := &runtime.Unknown{
		Raw: []byte(`{invalid-json`),
	}

	_, err := MarshalCustomObject(mockInfo, "test-context")
	assert.Error(t, err)
}

// Test real routing after same-name connection replacement, not only store state.
//
//nolint:funlen // Table-driven routing covers endpoint, credentials, and TLS changes.
func TestStatelessConnectionReplacement(t *testing.T) {
	for _, change := range []string{"endpoint", "credentials", "TLS"} {
		t.Run(change, func(t *testing.T) {
			upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]string{
					"host": r.Host, "authorization": r.Header.Get("Authorization"),
				})
			})
			first := httptest.NewTLSServer(upstream)
			second := httptest.NewTLSServer(upstream)

			defer first.Close()
			defer second.Close()

			store := kubeconfig.NewContextStore()
			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{EnableDynamicClusters: true, KubeConfigStore: store},
				Cache:       cache.New[interface{}](), TelemetryConfig: GetDefaultTestTelemetryConfig(),
				TelemetryHandler: &telemetry.RequestHandler{},
			}}
			handler := createHeadlampHandler(newTestHandlerCtx(t), c)
			kubeConfig := func(server, token string, insecure bool) string {
				data, err := clientcmd.Write(api.Config{
					Clusters:       map[string]*api.Cluster{"same": {Server: server, InsecureSkipTLSVerify: insecure}},
					AuthInfos:      map[string]*api.AuthInfo{"user": {Token: token}},
					Contexts:       map[string]*api.Context{"same": {Cluster: "same", AuthInfo: "user"}},
					CurrentContext: "same",
				})
				require.NoError(t, err)

				return base64.StdEncoding.EncodeToString(data)
			}
			request := func(config string) *httptest.ResponseRecorder {
				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/same/version", nil)
				req.Header.Set("KUBECONFIG", config)
				req.Header.Set("X-HEADLAMP-USER-ID", "replacement-user")

				resp := httptest.NewRecorder()
				handler.ServeHTTP(resp, req)

				return resp
			}
			require.Equal(t, http.StatusOK, request(kubeConfig(first.URL, "old-token", true)).Code)

			old, err := store.GetContext(statelessContextKey("same", "replacement-user"))
			require.NoError(t, err)
			require.Equal(t, http.StatusOK, request(kubeConfig(first.URL, "old-token", true)).Code)

			unchanged, err := store.GetContext(statelessContextKey("same", "replacement-user"))
			require.NoError(t, err)
			require.Same(t, old, unchanged)

			server, token, insecure := first.URL, "old-token", true

			switch change {
			case "endpoint":
				server = second.URL
			case "credentials":
				token = "new-token"
			case "TLS":
				insecure = false
			}

			result := request(kubeConfig(server, token, insecure))
			updated, err := store.GetContext(statelessContextKey("same", "replacement-user"))
			require.NoError(t, err)
			require.NotSame(t, old, updated)
			assert.Equal(t, server, updated.Cluster.Server)
			assert.Equal(t, token, updated.AuthInfo.Token)
			assert.Equal(t, insecure, updated.Cluster.InsecureSkipTLSVerify)
			assert.True(t, updated.Internal)

			if change == "TLS" {
				// Reusing the previous insecure proxy would incorrectly succeed.
				assert.Equal(t, http.StatusBadGateway, result.Code)
			} else {
				assert.Equal(t, http.StatusOK, result.Code)

				var received map[string]string
				require.NoError(t, json.Unmarshal(result.Body.Bytes(), &received))
				assert.Equal(t, strings.TrimPrefix(server, "https://"), received["host"])
				assert.Equal(t, "Bearer "+token, received["authorization"])
			}
		})
	}
}

func TestStatelessUnchangedConnection(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
	}}
	context := kubeconfig.Context{
		Name: "same", KubeContext: &api.Context{Cluster: "same", AuthInfo: "user"},
		Cluster: &api.Cluster{Server: "https://same"}, AuthInfo: &api.AuthInfo{Token: "token"},
	}
	key := statelessContextKey("same", "user")
	_, registerErr := c.setKeyInCache(key, context)
	require.NoError(t, registerErr)

	first, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	_, registerErr = c.setKeyInCache(key, context)
	require.NoError(t, registerErr)

	second, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)
	require.Same(t, first, second)
}

func TestStatelessUnchangedConnectionWithoutUser(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
	}}
	incoming := kubeconfig.Context{
		Name:        "anonymous",
		KubeContext: &api.Context{Cluster: "anonymous"},
		Cluster:     &api.Cluster{Server: "https://same"},
	}
	key := statelessContextKey("anonymous", "")
	first, err := c.setKeyInCache(key, incoming)
	require.NoError(t, err)
	require.NotNil(t, first.ClientConfig())
	require.NotNil(t, first.AuthInfo)

	for range 3 {
		selected, err := c.setKeyInCache(key, incoming)
		require.NoError(t, err)
		require.Same(t, first, selected)
	}
}

func TestStatelessConfiguredConnectionCollision(t *testing.T) {
	for _, server := range []string{"https://configured", "https://supplied"} {
		t.Run(server, func(t *testing.T) {
			store := kubeconfig.NewContextStore()
			configured := &kubeconfig.Context{
				Name: "shared", KubeContext: &api.Context{Cluster: "shared", AuthInfo: "user"},
				Cluster: &api.Cluster{Server: "https://configured"}, AuthInfo: &api.AuthInfo{Token: "configured-token"},
			}
			require.NoError(t, store.AddContext(configured))
			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{EnableDynamicClusters: true, KubeConfigStore: store},
			}}

			token := "configured-token"
			if server != "https://configured" {
				token = "supplied-token"
			}

			data, err := clientcmd.Write(api.Config{
				Clusters:  map[string]*api.Cluster{"shared": {Server: server}},
				AuthInfos: map[string]*api.AuthInfo{"user": {Token: token}},
				Contexts:  map[string]*api.Context{"shared": {Cluster: "shared", AuthInfo: "user"}}, CurrentContext: "shared",
			})
			require.NoError(t, err)

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/shared/version", nil)
			req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
			key, err := c.handleStatelessReq(req, base64.StdEncoding.EncodeToString(data))
			require.ErrorContains(t, err, "conflicts with a configured cluster")
			require.Empty(t, key)

			preserved, err := store.GetContext("shared")
			require.NoError(t, err)
			require.Same(t, configured, preserved)
			require.False(t, preserved.Internal)
			require.Equal(t, "https://configured", preserved.Cluster.Server)
			require.Equal(t, "configured-token", preserved.AuthInfo.Token)
		})
	}
}
