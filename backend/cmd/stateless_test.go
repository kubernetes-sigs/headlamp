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

	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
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
			t.Setenv("HOME", t.TempDir())

			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						KubeConfigDir:         t.TempDir(),
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache: cache,
				},
			}
			c.KubeConfigDir = t.TempDir()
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
				KubeConfigDir:         t.TempDir(),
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
						KubeConfigDir:         t.TempDir(),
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
				KubeConfigDir:         t.TempDir(),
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

// TestParseKubeConfigReturnsUsableClusters checks that broken entries of a kubeconfig do
// not hide the clusters next to them, on the desktop and in-cluster.
func TestParseKubeConfigReturnsUsableClusters(t *testing.T) {
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://api.example.com"}
	config.AuthInfos["user"] = &api.AuthInfo{Token: "test-token"}
	config.Contexts["usable"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.Contexts["no-cluster"] = &api.Context{Cluster: "missing", AuthInfo: "user"}
	config.Contexts["unreadable-name"] = &api.Context{
		Cluster: "cluster", AuthInfo: "user", Extensions: map[string]runtime.Object{
			"headlamp_info": &runtime.Unknown{Raw: []byte(`{"customName":123}`)},
		},
	}

	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	for _, inCluster := range []bool{false, true} {
		t.Run(fmt.Sprintf("in-cluster=%t", inCluster), func(t *testing.T) {
			c := HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{UseInCluster: inCluster},
			}}

			req, err := makeJSONReq(http.MethodPost, "/parseKubeConfig",
				KubeconfigRequest{Kubeconfigs: []string{base64.StdEncoding.EncodeToString(data)}})
			require.NoError(t, err)

			rr := httptest.NewRecorder()
			c.parseKubeConfig(rr, req)
			require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())

			var got clientConfig

			require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
			require.Len(t, got.Clusters, 1)
			assert.Equal(t, "usable", got.Clusters[0].Name)
			assert.Equal(t, "https://api.example.com", got.Clusters[0].Server)
		})
	}
}

func TestParseKubeConfigAllowsLocalCredentialsOnlyOnDesktop(t *testing.T) {
	data, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{"api": {
			Server: "https://api.example.com", CertificateAuthority: "/etc/headlamp/ca.pem",
		}},
		AuthInfos: map[string]*api.AuthInfo{"user": {Exec: &api.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1", Command: "aws",
			Args: []string{"eks", "get-token"}, InteractiveMode: api.NeverExecInteractiveMode,
		}}},
		Contexts:       map[string]*api.Context{"eks": {Cluster: "api", AuthInfo: "user"}},
		CurrentContext: "eks",
	})
	require.NoError(t, err)

	body := map[string]interface{}{"kubeconfigs": []string{base64.StdEncoding.EncodeToString(data)}}

	for _, test := range []struct {
		name       string
		inCluster  bool
		wantStatus int
	}{
		{name: "desktop", wantStatus: http.StatusOK},
		{name: "in-cluster", inCluster: true, wantStatus: http.StatusBadRequest},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("KUBERNETES_SERVICE_HOST", "")
			t.Setenv("KUBERNETES_SERVICE_PORT", "")

			c := HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					UseInCluster:          test.inCluster,
					EnableDynamicClusters: true,
					KubeConfigDir:         t.TempDir(),
					KubeConfigStore:       kubeconfig.NewContextStore(),
				},
				Cache: cache.New[interface{}](),
			}}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			resp, err := getResponseFromRestrictedEndpoint(handler, "POST", "/parseKubeConfig", body)
			require.NoError(t, err)
			require.Equal(t, test.wantStatus, resp.Code, resp.Body.String())

			if test.wantStatus == http.StatusOK {
				var config clientConfig

				require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &config))
				require.Len(t, config.Clusters, 1)
				assert.Equal(t, "eks", config.Clusters[0].Name)
			}
		})
	}
}

//nolint:funlen // Table-driven test verifying JSON error details for different failure modes
func TestParseKubeConfigReturnsSetupErrorDetailsAsJSON(t *testing.T) {
	invalidCAKubeconfig := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: prod-cluster
  cluster:
    server: https://example.invalid
    certificate-authority-data: "!!!not-base64!!!"
contexts:
- name: prod
  context:
    cluster: prod-cluster
    user: prod-user
users:
- name: prod-user
  user:
    token: test-token
`))

	tests := []struct {
		name        string
		kubeconfigs []string
		wantContain string
	}{
		{
			name:        "invalid certificate authority data",
			kubeconfigs: []string{invalidCAKubeconfig},
			wantContain: "Invalid base64 encoding in certificate-authority-data",
		},
		{
			name:        "invalid base64 payload",
			kubeconfigs: []string{"not-valid-base64-!!!"},
			wantContain: "error decoding base64 kubeconfig",
		},
		{
			name:        "deduplicates repeated error lines",
			kubeconfigs: []string{"not-valid-base64-!!!", "not-valid-base64-!!!"},
			wantContain: "error decoding base64 kubeconfig",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						EnableDynamicClusters: true,
						KubeConfigDir:         t.TempDir(),
						KubeConfigStore:       kubeconfig.NewContextStore(),
					},
					Cache: cache.New[interface{}](),
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			resp, err := getResponseFromRestrictedEndpoint(handler, http.MethodPost, "/parseKubeConfig", map[string]any{
				"kubeconfigs": tc.kubeconfigs,
			})
			require.NoError(t, err)

			assert.Equal(t, http.StatusBadRequest, resp.Code)
			assert.Contains(t, resp.Header().Get("Content-Type"), "application/json")

			var errBody struct {
				Message string `json:"message"`
			}
			require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &errBody))
			assert.Contains(t, errBody.Message, tc.wantContain)
			assert.Equal(t, 1, strings.Count(errBody.Message, tc.wantContain))
		})
	}
}

//nolint:funlen // Test covers setup, request dispatch, and response assertions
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
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						KubeConfigDir:         t.TempDir(),
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache:            cache,
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: &telemetry.RequestHandler{},
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)
			headers := map[string]string{
				"KUBECONFIG":         kubeConfig,
				"X-HEADLAMP-USER-ID": tc.userID,
			}
			requestPath := fmt.Sprintf("/clusters/%s/version/", tc.name)
			//nolint:noctx // Test HTTP request does not require context cancellation
			req, err := http.NewRequest("GET", requestPath, nil)
			require.NoError(t, err)

			// Add headers to the request
			for key, value := range headers {
				req.Header.Add(key, value)
			}

			// Perform the request
			resp := httptest.NewRecorder()
			handler.ServeHTTP(resp, req)

			configuredClusters := c.getClusters()

			for _, cluster := range configuredClusters {
				assert.NotEqual(t, tc.name, cluster.Name,
					"stateless connections must not become global configuration")
			}

			stored, err := kubeConfigStore.GetContext(statelessContextKey(tc.name, tc.userID))
			require.NoError(t, err)
			assert.True(t, stored.Internal)
			assert.Equal(t, kubeconfig.DynamicCluster, stored.Source)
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
		{
			name:           "Server context protocol selects registered cluster and strips header",
			protocols:      "base64.binary.k8s.io, headlamp.server-context.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    "test-cluster",
			expectedHeader: "base64.binary.k8s.io",
		},
		{
			name:          "Only server context protocol removes the header",
			protocols:     "headlamp.server-context.k8s.io",
			clusterName:   "test-cluster",
			expectedKey:   "test-cluster",
			headerDeleted: true,
		},
		{
			name:           "Server context protocol takes precedence over authorization protocol",
			protocols:      "base64url.headlamp.authorization.k8s.io.user123, headlamp.server-context.k8s.io, v4.channel.k8s.io",
			clusterName:    "test-cluster",
			expectedKey:    "test-cluster",
			expectedHeader: "v4.channel.k8s.io",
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
