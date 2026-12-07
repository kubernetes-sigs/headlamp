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

package serviceproxy //nolint:testpackage // Tests exercise unexported service proxy internals.

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

//nolint:funlen // Table-driven test function covering service proxy request dispatching.
func TestHandleServiceProxy(t *testing.T) {
	tests := []struct {
		name           string
		proxyService   *proxyService
		requestURI     string
		mockResponse   string
		mockHeader     string
		mockStatusCode int
		expectedCode   int
		expectedBody   string
		expectedHeader string
		useMockServer  bool
	}{
		// Success cases
		{
			name:           "successful request",
			proxyService:   &proxyService{URIPrefix: "http://example.com"},
			requestURI:     "/test",
			mockResponse:   "Hello, World!",
			mockHeader:     "text/plain",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusOK,
			expectedBody:   "Hello, World!",
			expectedHeader: "text/plain",
			useMockServer:  true,
		},
		{
			name:           "successful request with different response",
			proxyService:   &proxyService{URIPrefix: "http://api.example.com"},
			requestURI:     "/api/v1/data",
			mockResponse:   `{"status": "success", "data": "test"}`,
			mockHeader:     "application/json",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusOK,
			expectedBody:   `{"status": "success", "data": "test"}`,
			expectedHeader: "application/json",
			useMockServer:  true,
		},
		{
			name:           "request with query parameters",
			proxyService:   &proxyService{URIPrefix: "https://service.example.com"},
			requestURI:     "/api?param=value&test=123",
			mockResponse:   "Query processed",
			mockHeader:     "text/plain",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusOK,
			expectedBody:   "Query processed",
			expectedHeader: "text/plain",
			useMockServer:  true,
		},
		{
			name:           "empty response",
			proxyService:   &proxyService{URIPrefix: "http://empty.example.com"},
			requestURI:     "/empty",
			mockResponse:   "",
			mockHeader:     "text/plain",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusOK,
			expectedBody:   "",
			expectedHeader: "text/plain",
			useMockServer:  true,
		},
		// Error cases
		{
			name:           "server returns 404",
			proxyService:   &proxyService{URIPrefix: "http://example.com"},
			requestURI:     "/notfound",
			mockResponse:   "error response",
			mockHeader:     "text/plain",
			mockStatusCode: http.StatusNotFound,
			expectedCode:   http.StatusNotFound,
			expectedBody:   "error response",
			expectedHeader: "text/plain",
			useMockServer:  true,
		},
		{
			name:           "server returns 500",
			proxyService:   &proxyService{URIPrefix: "http://example.com"},
			requestURI:     "/error",
			mockResponse:   "error response",
			mockHeader:     "text/plain",
			mockStatusCode: http.StatusInternalServerError,
			expectedCode:   http.StatusInternalServerError,
			expectedBody:   "error response",
			expectedHeader: "text/plain",
			useMockServer:  true,
		},
		{
			name:           "invalid URL in proxy service",
			proxyService:   &proxyService{URIPrefix: "://invalid-url"},
			requestURI:     "/test",
			mockResponse:   "",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusInternalServerError,
			expectedBody:   "invalid host uri: parse \"://invalid-url\": missing protocol scheme\n",
			useMockServer:  false,
		},
		{
			name:           "invalid request URI",
			proxyService:   &proxyService{URIPrefix: "http://example.com"},
			requestURI:     "://invalid-request-uri",
			mockResponse:   "",
			mockStatusCode: http.StatusOK,
			expectedCode:   http.StatusInternalServerError,
			expectedBody:   "invalid request uri: parse \"://invalid-request-uri\": missing protocol scheme\n",
			useMockServer:  false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Create a mock HTTP server for cases that need it
			if tt.useMockServer {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", tt.mockHeader)
					w.WriteHeader(tt.mockStatusCode)

					if _, err := w.Write([]byte(tt.mockResponse)); err != nil {
						t.Fatal(err)
					}
				}))
				defer server.Close()

				// Update the proxy service to use the mock server
				tt.proxyService.URIPrefix = server.URL
			}

			// Create connection and test
			conn := NewConnection(tt.proxyService)
			w := httptest.NewRecorder()
			handleServiceProxy(context.Background(), conn, tt.requestURI, w)

			assert.Equal(t, tt.expectedCode, w.Code)
			assert.Equal(t, tt.expectedBody, w.Body.String())

			if tt.expectedHeader != "" {
				assert.Equal(t, tt.expectedHeader, w.Header().Get("Content-Type"))
			}
		})
	}
}

type mockServiceConnection struct {
	get func(ctx context.Context, requestURI string, w http.ResponseWriter) error
}

func (m mockServiceConnection) Get(ctx context.Context, requestURI string, w http.ResponseWriter) error {
	return m.get(ctx, requestURI, w)
}

func TestHandleServiceProxyDoesNotWriteErrorAfterPartialStream(t *testing.T) {
	w := httptest.NewRecorder()
	conn := mockServiceConnection{
		get: func(ctx context.Context, requestURI string, out http.ResponseWriter) error {
			if _, err := out.Write([]byte("partial")); err != nil {
				return err
			}

			return errors.New("stream aborted")
		},
	}

	handleServiceProxy(context.Background(), conn, "/test", w)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "partial", w.Body.String())
}

func TestHandleServiceProxyWritesErrorBeforeStreamStarts(t *testing.T) {
	w := httptest.NewRecorder()
	conn := mockServiceConnection{
		get: func(ctx context.Context, requestURI string, out http.ResponseWriter) error {
			return errors.New("stream aborted")
		},
	}

	handleServiceProxy(context.Background(), conn, "/test", w)

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Equal(t, "stream aborted\n", w.Body.String())
}

func TestHandleServiceProxyWritesErrorWhenUpstreamBodyFailsBeforeStreamStarts(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Content-Length", "5")
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	conn := NewConnection(&proxyService{URIPrefix: server.URL})
	w := httptest.NewRecorder()

	handleServiceProxy(context.Background(), conn, "/", w)

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Contains(t, w.Body.String(), "streaming response")
}

func TestDisableResponseCaching(t *testing.T) {
	w := httptest.NewRecorder()
	disableResponseCaching(w)

	assert.Equal(t, "no-cache, private, max-age=0", w.Header().Get("Cache-Control"))
	assert.Equal(t, "no-cache", w.Header().Get("Pragma"))
	assert.Equal(t, "0", w.Header().Get("X-Accel-Expires"))
}

// TestRequestHandlerSendsNoCacheHeaders is a regression test for the
// cache-suppression headers being registered with defer, which ran only after
// the response had been written and therefore never reached the client. The
// headers must be observed from a real server round-trip: a ResponseRecorder's
// live header map would show them even when they were set too late to be sent.
func TestRequestHandlerSendsNoCacheHeaders(t *testing.T) {
	store := kubeconfig.NewContextStore()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = mux.SetURLVars(r, map[string]string{"clusterName": "unknown", "namespace": "default", "name": "svc"})
		RequestHandler(store, false, w, r)
	}))
	defer server.Close()

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL, nil)
	if !assert.NoError(t, err) {
		return
	}

	resp, err := http.DefaultClient.Do(req)
	if !assert.NoError(t, err) {
		return
	}

	defer func() { _ = resp.Body.Close() }()

	// The unknown cluster makes the handler take the early 404 error path;
	// the no-cache headers must be present on every response.
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
	assert.Equal(t, "no-cache, private, max-age=0", resp.Header.Get("Cache-Control"))
	assert.Equal(t, "no-cache", resp.Header.Get("Pragma"))
	assert.Equal(t, "0", resp.Header.Get("X-Accel-Expires"))
	assert.NotEmpty(t, resp.Header.Get("Expires"))
	assert.Equal(t, "sandbox", resp.Header.Get("Content-Security-Policy"))
	assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
}

// createMockService creates a mock Kubernetes service for testing.
func createMockService(namespace, name string) *corev1.Service {
	return &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: namespace,
		},
		Spec: corev1.ServiceSpec{
			Ports: []corev1.ServicePort{
				{
					Name: "https",
					Port: 443,
				},
			},
		},
	}
}

//nolint:funlen // Long test function containing multiple getAuthToken test scenarios.
func TestGetAuthToken(t *testing.T) {
	tests := []struct {
		name          string
		clusterName   string
		setupRequest  func() *http.Request
		expectedToken string
		expectError   bool
		errorMsg      string
	}{
		{
			name:        "token from cookie",
			clusterName: "my-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-my-cluster.0",
					Value:    "cookie-token-xyz",
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})

				return req
			},
			expectedToken: "cookie-token-xyz",
			expectError:   false,
		},
		{
			name:        "token from Authorization header when no cookie exists",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "Bearer header-token-123")

				return req
			},
			expectedToken: "header-token-123",
			expectError:   false,
		},
		{
			// The OIDC refresh middleware puts a renewed token in Authorization
			// while the request cookie still holds the expired one.
			name:        "Authorization header takes precedence over cookie",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-test-cluster.0",
					Value:    "cookie-token-loses",
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
				req.Header.Set("Authorization", "Bearer header-token-wins")

				return req
			},
			expectedToken: "header-token-wins",
			expectError:   false,
		},
		{
			name:        "empty bearer token in Authorization header falls back to cookie",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-test-cluster.0",
					Value:    "cookie-token-xyz",
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
				req.Header.Set("Authorization", "Bearer ")

				return req
			},
			expectedToken: "cookie-token-xyz",
			expectError:   false,
		},
		{
			name:        "no Authorization header and no cookie returns error",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				return req
			},
			expectError: true,
			errorMsg:    "unauthorized",
		},
		{
			name:        "Authorization header with only Bearer keyword",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "Bearer")

				return req
			},
			expectedToken: "Bearer",
			expectError:   false,
		},
		{
			name:        "Authorization header with Bearer and space only - error",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "Bearer ")

				return req
			},
			expectError: true,
			errorMsg:    "unauthorized",
		},
		{
			name:        "Authorization header with lowercase bearer prefix",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "bearer lowercase-token")

				return req
			},
			expectedToken: "lowercase-token",
			expectError:   false,
		},
		{
			name:        "Authorization header with extra whitespace",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "  Bearer   spaced-token  ")

				return req
			},
			expectedToken: "spaced-token",
			expectError:   false,
		},
		{ //nolint:gosec // Hardcoded mock bearer token string used strictly for unit testing.
			name:        "valid token with Bearer prefix",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "Bearer valid-token-value")

				return req
			},
			expectedToken: "valid-token-value",
			expectError:   false,
		},
		{
			name:        "Authorization header without Bearer prefix",
			clusterName: "test-cluster",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/test", nil)
				req.Header.Set("Authorization", "just-a-token")

				return req
			},
			expectedToken: "just-a-token",
			expectError:   false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := tt.setupRequest()
			token, err := getAuthToken(req, tt.clusterName)

			if tt.expectError {
				assert.Error(t, err)

				if tt.errorMsg != "" {
					assert.Contains(t, err.Error(), tt.errorMsg)
				}
			} else {
				assert.NoError(t, err)
				assert.Equal(t, tt.expectedToken, token)
			}
		})
	}
}

//nolint:funlen // Long test function covering multiple GetServiceFromCluster error scenarios.
func TestGetServiceFromCluster(t *testing.T) {
	tests := []struct {
		name           string
		namespace      string
		serviceName    string
		setupService   bool
		ports          []corev1.ServicePort
		portSelector   string
		expectedPort   int32
		mockError      error
		expectedStatus int
		expectError    bool
	}{
		{
			name:           "service not found",
			namespace:      "default",
			serviceName:    "nonexistent-service",
			setupService:   false,
			mockError:      nil,
			expectedStatus: http.StatusNotFound,
			expectError:    true,
		},
		{
			name:           "service found successfully",
			namespace:      "default",
			serviceName:    "test-service",
			setupService:   true,
			expectedPort:   443,
			mockError:      nil,
			expectedStatus: http.StatusOK,
			expectError:    false,
		},
		{
			name:           "service in different namespace",
			namespace:      "kube-system",
			serviceName:    "metrics-server",
			setupService:   true,
			expectedPort:   443,
			mockError:      nil,
			expectedStatus: http.StatusOK,
			expectError:    false,
		},
		{
			name:           "port selected by name",
			namespace:      "default",
			serviceName:    "metrics-service",
			setupService:   true,
			ports:          []corev1.ServicePort{{Name: "metrics", Port: 9090}},
			portSelector:   "metrics",
			expectedPort:   9090,
			expectedStatus: http.StatusOK,
			expectError:    false,
		},
		{
			name:           "port selected by number",
			namespace:      "default",
			serviceName:    "metrics-service",
			setupService:   true,
			ports:          []corev1.ServicePort{{Name: "metrics", Port: 9090}},
			portSelector:   "9090",
			expectedPort:   9090,
			expectedStatus: http.StatusOK,
			expectError:    false,
		},
		{
			name:           "unknown port selector",
			namespace:      "default",
			serviceName:    "metrics-service",
			setupService:   true,
			ports:          []corev1.ServicePort{{Name: "metrics", Port: 9090}},
			portSelector:   "web",
			expectedStatus: http.StatusNotFound,
			expectError:    true,
		},
		{
			name:         "udp port selector is not found",
			namespace:    "default",
			serviceName:  "metrics-service",
			setupService: true,
			ports: []corev1.ServicePort{
				{Name: "metrics", Port: 9090, Protocol: corev1.ProtocolUDP},
			},
			portSelector:   "metrics",
			expectedStatus: http.StatusNotFound,
			expectError:    true,
		},
		{
			name:           "no default port without http or https",
			namespace:      "default",
			serviceName:    "metrics-service",
			setupService:   true,
			ports:          []corev1.ServicePort{{Name: "metrics", Port: 9090}},
			expectedStatus: http.StatusNotFound,
			expectError:    true,
		},
		{
			name:           "unauthorized access",
			namespace:      "default",
			serviceName:    "restricted-service",
			setupService:   false,
			portSelector:   "metrics",
			mockError:      k8serrors.NewUnauthorized("user does not have permission"),
			expectedStatus: http.StatusUnauthorized,
			expectError:    true,
		},
		{
			name:         "forbidden access",
			namespace:    "default",
			serviceName:  "forbidden-service",
			setupService: false,
			portSelector: "metrics",
			mockError: k8serrors.NewForbidden(
				schema.GroupResource{Resource: "services"},
				"forbidden-service",
				nil,
			),
			expectedStatus: http.StatusForbidden,
			expectError:    true,
		},
		{
			name:           "internal server error from cluster",
			namespace:      "default",
			serviceName:    "failing-service",
			setupService:   false,
			portSelector:   "metrics",
			mockError:      k8serrors.NewInternalError(errors.New("etcd connection timeout")),
			expectedStatus: http.StatusInternalServerError,
			expectError:    true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var cs *fake.Clientset

			switch {
			case tt.mockError != nil:
				// Create a fake clientset with a reactor to simulate errors
				cs = fake.NewClientset()
				cs.PrependReactor("get", "services", func(action k8stesting.Action) (handled bool, ret runtime.Object, err error) {
					return true, nil, tt.mockError
				})
			case tt.setupService:
				// Setup a mock service
				service := createMockService(tt.namespace, tt.serviceName)
				if tt.ports != nil {
					service.Spec.Ports = tt.ports
				}

				cs = fake.NewClientset(service)
			default:
				// Empty clientset (service not found)
				cs = fake.NewClientset()
			}

			ps, status, err := getServiceFromCluster(
				context.Background(), cs, tt.namespace, tt.serviceName, tt.portSelector,
			)

			assert.Equal(t, tt.expectedStatus, status)

			if tt.expectError {
				assert.Error(t, err)
				assert.Nil(t, ps)
			} else {
				assert.NoError(t, err)
				assert.NotNil(t, ps)
				assert.Equal(t, tt.serviceName, ps.Name)
				assert.Equal(t, tt.namespace, ps.Namespace)
				assert.Equal(t, tt.expectedPort, ps.Port)
			}
		})
	}
}

//nolint:funlen // Table-driven test function covering request URI parsing edge cases.
func TestParseInfoFromRequest(t *testing.T) {
	tests := []struct {
		name                string
		setupRequest        func() *http.Request
		expectedClusterName string
		expectedNamespace   string
		expectedName        string
		expectedRequestURI  string
		expectedPort        string
	}{
		{
			name: "standard case with all parameters",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/clusters/test-cluster/namespaces/test-namespace/services/test-service/proxy?request=/api/v1/data",
					nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "test-cluster",
					"namespace":   "test-namespace",
					"name":        "test-service",
				})

				return req
			},
			expectedClusterName: "test-cluster",
			expectedNamespace:   "test-namespace",
			expectedName:        "test-service",
			expectedRequestURI:  "/api/v1/data",
		},
		{
			name: "cluster name with hyphens and numbers",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/clusters/prod-cluster-123/namespaces/kube-system/services/metrics-server/proxy?request=/metrics",
					nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "prod-cluster-123",
					"namespace":   "kube-system",
					"name":        "metrics-server",
				})

				return req
			},
			expectedClusterName: "prod-cluster-123",
			expectedNamespace:   "kube-system",
			expectedName:        "metrics-server",
			expectedRequestURI:  "/metrics",
		},
		{
			name: "request URI with query parameters",
			setupRequest: func() *http.Request {
				// The & in the request parameter needs to be URL encoded as %26
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/api/endpoint?param1=value1%26param2=value2", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/api/endpoint?param1=value1&param2=value2",
		},
		{
			name: "empty request URI parameter",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/proxy", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "cluster1",
					"namespace":   "ns1",
					"name":        "svc1",
				})

				return req
			},
			expectedClusterName: "cluster1",
			expectedNamespace:   "ns1",
			expectedName:        "svc1",
			expectedRequestURI:  "",
		},
		{
			name: "request URI with special characters encoded",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/api/v1/users%2F123%2Fprofile", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "test",
					"namespace":   "app",
					"name":        "backend",
				})

				return req
			},
			expectedClusterName: "test",
			expectedNamespace:   "app",
			expectedName:        "backend",
			expectedRequestURI:  "/api/v1/users/123/profile",
		},
		{
			name: "missing mux variables returns empty strings",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/proxy?request=/test", nil)
				// Not setting any mux vars
				return req
			},
			expectedClusterName: "",
			expectedNamespace:   "",
			expectedName:        "",
			expectedRequestURI:  "/test",
		},
		{
			name: "service name with dots (for headless services)",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET", "/proxy?request=/health", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "cluster",
					"namespace":   "default",
					"name":        "my-service.default.svc.cluster.local",
				})

				return req
			},
			expectedClusterName: "cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service.default.svc.cluster.local",
			expectedRequestURI:  "/health",
		},
		{
			name: "complex request URI with path and multiple query params",
			setupRequest: func() *http.Request {
				// The & in the request parameter needs to be URL encoded as %26
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/api/v2/search?q=test%26limit=10%26offset=0", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "production",
					"namespace":   "api-namespace",
					"name":        "search-service",
				})

				return req
			},
			expectedClusterName: "production",
			expectedNamespace:   "api-namespace",
			expectedName:        "search-service",
			expectedRequestURI:  "/api/v2/search?q=test&limit=10&offset=0",
		},
		{
			name: "servicePort selected by name",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/metrics&servicePort=metrics", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/metrics",
			expectedPort:        "metrics",
		},
		{
			name: "servicePort selected by number",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/&servicePort=8080", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/",
			expectedPort:        "8080",
		},
		{
			name: "servicePort specified before request",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?servicePort=metrics&request=/metrics", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/metrics",
			expectedPort:        "metrics",
		},
		{
			name: "empty servicePort parameter",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/&servicePort=", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/",
			expectedPort:        "",
		},
		{
			name: "legacy port parameter is not a selector",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/metrics&port=metrics", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/metrics",
			expectedPort:        "",
		},
		{
			name: "encoded request query next to servicePort",
			setupRequest: func() *http.Request {
				req := httptest.NewRequestWithContext(context.Background(), "GET",
					"/proxy?request=/api?a=b%26c=d&servicePort=metrics", nil)
				req = mux.SetURLVars(req, map[string]string{
					"clusterName": "my-cluster",
					"namespace":   "default",
					"name":        "my-service",
				})

				return req
			},
			expectedClusterName: "my-cluster",
			expectedNamespace:   "default",
			expectedName:        "my-service",
			expectedRequestURI:  "/api?a=b&c=d",
			expectedPort:        "metrics",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := tt.setupRequest()
			clusterName, namespace, name, requestURI, port := parseInfoFromRequest(req)
			assert.Equal(t, tt.expectedClusterName, clusterName)
			assert.Equal(t, tt.expectedNamespace, namespace)
			assert.Equal(t, tt.expectedName, name)
			assert.Equal(t, tt.expectedRequestURI, requestURI)
			assert.Equal(t, tt.expectedPort, port)
		})
	}
}
