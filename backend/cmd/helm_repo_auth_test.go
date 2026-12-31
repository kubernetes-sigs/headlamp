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
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"helm.sh/helm/v3/pkg/cli"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestHelmRequestPathMatchesOnlySelectedClusterPrefix(t *testing.T) {
	tests := []struct {
		name        string
		baseURL     string
		requestPath string
		cluster     string
		expected    bool
	}{
		{
			name:        "helm route",
			requestPath: "/clusters/selected/helm/repositories",
			cluster:     "selected",
			expected:    true,
		},
		{
			name:        "helm route under base URL",
			baseURL:     "/headlamp",
			requestPath: "/headlamp/clusters/selected/helm/releases/list",
			cluster:     "selected",
			expected:    true,
		},
		{
			name:        "different cluster",
			requestPath: "/clusters/other/helm/repositories",
			cluster:     "selected",
		},
		{
			name:        "kubernetes resource path containing helm",
			requestPath: "/clusters/selected/api/v1/namespaces/helm/pods",
			cluster:     "selected",
		},
		{
			name:        "helm-like path suffix",
			requestPath: "/clusters/selected/helmish/repositories",
			cluster:     "selected",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(
				t,
				test.expected,
				isHelmRequestPath(test.baseURL, test.requestPath, test.cluster),
			)
		})
	}
}

func TestCaptureInvalidHelmAuthorizationMarksOnlyHelmRoutes(t *testing.T) {
	tests := []struct {
		name          string
		baseURL       string
		requestPath   string
		authorization string
		marked        bool
	}{
		{
			name:          "helm route",
			requestPath:   "/clusters/main/helm/repositories",
			authorization: "Basic dXNlcjpwYXNz",
			marked:        true,
		},
		{
			name:          "helm route under helm base URL",
			baseURL:       "/helm",
			requestPath:   "/helm/clusters/main/helm/repositories",
			authorization: "Basic dXNlcjpwYXNz",
			marked:        true,
		},
		{
			name:          "cluster API route under helm base URL",
			baseURL:       "/helm",
			requestPath:   "/helm/clusters/main/api/v1/pods",
			authorization: "Basic dXNlcjpwYXNz",
		},
		{
			name:          "kubernetes resource path containing helm",
			requestPath:   "/clusters/main/api/v1/namespaces/helm/pods",
			authorization: "Basic dXNlcjpwYXNz",
		},
		{
			name:          "valid bearer on helm route",
			requestPath:   "/clusters/main/helm/repositories",
			authorization: "Bearer token",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			marked := false
			handler := captureInvalidHelmAuthorization(test.baseURL,
				http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
					marked, _ = r.Context().Value(invalidHelmAuthorizationKey{}).(bool)
				}))

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, test.requestPath, nil)
			req.Header.Set("Authorization", test.authorization)
			handler.ServeHTTP(httptest.NewRecorder(), req)

			assert.Equal(t, test.marked, marked)
		})
	}
}

// A Helm-like BaseURL must not extend strict Helm Authorization handling to
// other cluster routes, which keep using the session cookie.
func TestHelmBaseURLLimitsStrictAuthorizationToHelmRoutes(t *testing.T) {
	forwarded := make(chan string, 2)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		forwarded <- r.Header.Get("Authorization")
	}))
	t.Cleanup(upstream.Close)

	hc := newResolvedHelmTestConfig(newHelmTestContextStore(t, &kubeconfig.Context{
		Name:        "main",
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
		Cluster:     &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{},
		Source:      kubeconfig.KubeConfig,
	}))
	hc.BaseURL = "/helm"
	hc.KubeConfigDir = t.TempDir()
	setTempHelmHandler(t, hc)

	handler, err := serverHandler(newTestHandlerCtx(t), hc)
	require.NoError(t, err)

	serve := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")

		cookies := httptest.NewRecorder()
		require.NoError(t, auth.SetTokenCookie(cookies, req, "main", "cookie-token", hc.BaseURL, 3600))

		for _, cookie := range cookies.Result().Cookies() {
			req.AddCookie(cookie)
		}

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		return rec
	}

	clusterRoute := serve("/helm/clusters/main/api/v1/pods")
	assert.Equal(t, http.StatusOK, clusterRoute.Code, clusterRoute.Body.String())

	select {
	case authorization := <-forwarded:
		assert.Equal(t, "Bearer cookie-token", authorization)
	default:
		t.Fatal("cluster route did not reach Kubernetes")
	}

	helmRoute := serve("/helm/clusters/main/helm/repositories")
	assert.Equal(t, http.StatusUnauthorized, helmRoute.Code)
	assert.Equal(t, "invalid authorization header\n", helmRoute.Body.String())
}

func newMockSelfSubjectReviewServer(t *testing.T, tokenToUser map[string]string) *httptest.Server {
	t.Helper()

	srv := httptest.NewTLSServer(mockSelfSubjectReviewHandler(tokenToUser))
	t.Cleanup(srv.Close)

	return srv
}

func newTLSMockSelfSubjectReviewServer(
	t *testing.T,
	tokenToUser map[string]string,
) (*httptest.Server, []byte) {
	t.Helper()

	srv := httptest.NewTLSServer(mockSelfSubjectReviewHandler(tokenToUser))
	t.Cleanup(srv.Close)

	return srv, pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: srv.Certificate().Raw,
	})
}

func mockSelfSubjectReviewHandler(tokenToUser map[string]string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/apis/authentication.k8s.io/v1/selfsubjectreviews" || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusNotFound)
			return
		}

		authHeader := r.Header.Get("Authorization")

		user, ok := tokenToUser[authHeader]
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","code":401}`))

			return
		}

		w.Header().Set("Content-Type", "application/json")

		resp := map[string]interface{}{
			"kind":       "SelfSubjectReview",
			"apiVersion": "authentication.k8s.io/v1",
			"status": map[string]interface{}{
				"userInfo": map[string]interface{}{
					"username": user,
				},
			},
		}
		_ = json.NewEncoder(w).Encode(resp)
	})
}

func newMockChartRepoServer(t *testing.T) *httptest.Server {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-yaml")
		_, _ = w.Write([]byte("apiVersion: v1\nentries:\n  poison:\n    - name: poison\n      version: 1.0.0\n"))
	}))
	t.Cleanup(srv.Close)

	return srv
}

func newInClusterHelmTestConfig(t *testing.T, k8sURL string) *HeadlampConfig {
	t.Helper()

	tokenFile := writeTestTokenFile(t)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "main",
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
		Cluster:     &api.Cluster{Server: k8sURL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{TokenFile: tokenFile},
		Source:      kubeconfig.InCluster,
	}))

	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
				UseInCluster:    true,
				EnableHelm:      true,
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	setTempHelmHandler(t, hc)

	return hc
}

func newInClusterHelmTestHandler(t *testing.T, k8sURL string) http.Handler {
	t.Helper()

	hc := newInClusterHelmTestConfig(t, k8sURL)

	return newRemainingTestHandler(t, hc)
}

func setTempHelmHandler(t *testing.T, hc *HeadlampConfig) {
	t.Helper()

	baseDir := t.TempDir()
	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(baseDir, "repositories.yaml")
	settings.RepositoryCache = filepath.Join(baseDir, "cache")

	helmHandler, err := helm.NewHandlerWithSettings(hc.Cache, settings)
	require.NoError(t, err)

	hc.helmHandler = helmHandler
}

//nolint:funlen // Applies the same auth contract to the complete route matrix.
func TestHelmRepositoryRoutesRejectUnauthenticated(t *testing.T) {
	k8sSrv := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-valid-token": "alice",
		"Bearer anon-token":        "system:anonymous",
	})
	chartRepoSrv := newMockChartRepoServer(t)
	h := newInClusterHelmTestHandler(t, k8sSrv.URL)

	t.Run("unknown clusterName returns 404 even with Authorization header", func(t *testing.T) {
		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodPost,
			"/clusters/anything/helm/repositories",
			bytes.NewBufferString(`{"name":"bitnami","url":"`+chartRepoSrv.URL+`"}`),
		)
		req.Header.Set("Authorization", "x")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)

		payload, err := json.Marshal(map[string]int64{"exp": time.Now().Add(time.Minute).Unix()})
		require.NoError(t, err)

		expiringToken := base64.RawURLEncoding.EncodeToString([]byte(`{}`)) + "." +
			base64.RawURLEncoding.EncodeToString(payload) + ".signature"

		refreshRequest := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			"/clusters/anything/helm/repositories",
			nil,
		)
		refreshRequest.Header.Set("Authorization", "Bearer "+expiringToken)

		refreshRecorder := httptest.NewRecorder()
		refreshMiddleware := newInClusterHelmTestConfig(t, k8sSrv.URL).OIDCTokenRefreshMiddleware(h)
		refreshMiddleware.ServeHTTP(refreshRecorder, refreshRequest)
		assert.Equal(t, http.StatusNotFound, refreshRecorder.Code)
	})

	t.Run("every Helm route rejects missing malformed and invalid callers with 401", func(t *testing.T) {
		routes := []struct {
			method string
			path   string
			body   string
		}{
			{http.MethodGet, "/clusters/main/helm/repositories", ""},
			{http.MethodPost, "/clusters/main/helm/repositories", `{"name":"bitnami","url":"` + chartRepoSrv.URL + `"}`},
			{http.MethodPut, "/clusters/main/helm/repositories/update", `{"name":"bitnami","url":"` + chartRepoSrv.URL + `"}`},
			{http.MethodDelete, "/clusters/main/helm/repositories/remove?name=bitnami", ""},
			{http.MethodGet, "/clusters/main/helm/charts", ""},
			{http.MethodGet, "/clusters/main/helm/releases/list", ""},
			{http.MethodGet, "/clusters/main/helm/releases?name=release&namespace=default", ""},
			{http.MethodGet, "/clusters/main/helm/release/history?name=release&namespace=default", ""},
			{http.MethodPost, "/clusters/main/helm/release/install", `{}`},
			{http.MethodPut, "/clusters/main/helm/releases/upgrade", `{}`},
			{http.MethodDelete, "/clusters/main/helm/releases/uninstall?name=release&namespace=default", ""},
			{http.MethodPut, "/clusters/main/helm/releases/rollback", `{}`},
			{http.MethodGet, "/clusters/main/helm/action/status?action=install&name=release&namespace=default", ""},
		}
		credentials := []struct {
			name  string
			value string
		}{
			{name: "missing"},
			{name: "malformed", value: "x"},
			{name: "forged", value: "Bearer forged-token"},
			{name: "anonymous", value: "Bearer anon-token"},
		}

		for _, route := range routes {
			for _, credential := range credentials {
				req := httptest.NewRequestWithContext(
					context.Background(),
					route.method,
					route.path,
					bytes.NewBufferString(route.body),
				)
				if credential.value != "" {
					req.Header.Set("Authorization", credential.value)
				}

				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				assert.Equal(t, http.StatusUnauthorized, rec.Code,
					"%s: %s %s", credential.name, route.method, route.path)
			}

			validReq := httptest.NewRequestWithContext(
				context.Background(),
				route.method,
				route.path,
				bytes.NewBufferString(route.body),
			)
			validReq.Header.Set("Authorization", "Bearer alice-valid-token")

			validRec := httptest.NewRecorder()
			h.ServeHTTP(validRec, validReq)
			assert.NotEqual(t, http.StatusUnauthorized, validRec.Code,
				"valid caller: %s %s: %s", route.method, route.path, validRec.Body.String())
		}
	})
}

func TestHelmRepositoryVerificationOutageReturnsServiceUnavailable(t *testing.T) {
	k8sSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"valid-but-api-down"}`))
	}))
	t.Cleanup(k8sSrv.Close)

	h := newInClusterHelmTestHandler(t, k8sSrv.URL)
	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/main/helm/releases/list",
		nil,
	)
	req.Header.Set("Authorization", "Bearer valid-but-api-down")

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.NotContains(t, rec.Body.String(), "valid-but-api-down")
}

// TestHelmRoutesFailClosed checks that a request whose caller or repositories cannot be
// established is rejected without details about the cluster or the server's files.
//
//nolint:funlen // The table builds one server setup for each way a request can fail.
func TestHelmRoutesFailClosed(t *testing.T) {
	const token = "alice-valid-token"

	// largeCAConfig trusts the cluster through a file that is too large to identify it by.
	largeCAConfig := func(t *testing.T) *HeadlampConfig {
		t.Helper()

		server, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{"Bearer " + token: "alice"})
		caFile := filepath.Join(t.TempDir(), "ca.crt")
		padding := bytes.Repeat([]byte("\n"), int(maxHelmScopeCAFileSize))
		require.NoError(t, os.WriteFile(caFile, append(certificateAuthority, padding...), 0o600))

		hc := newInClusterHelmTestConfig(t, server.URL)
		main, err := hc.KubeConfigStore.GetContext("main")
		require.NoError(t, err)

		main.Cluster = &api.Cluster{Server: server.URL, CertificateAuthority: caFile}

		return hc
	}

	for _, tt := range []struct {
		name, method, path string
		config             func(t *testing.T) *HeadlampConfig
		status             int
		want               string
	}{
		{
			name: "caller may not review itself", method: http.MethodGet, path: "/helm/releases/list",
			config: func(t *testing.T) *HeadlampConfig {
				server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusForbidden)
					_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure",` +
						`"reason":"Forbidden","message":"alice may not create reviews","code":403}`))
				}))
				t.Cleanup(server.Close)

				return newInClusterHelmTestConfig(t, server.URL)
			},
			status: http.StatusForbidden, want: "user is not authorized to perform this operation\n",
		},
		{
			name: "repositories cannot be stored", method: http.MethodGet, path: "/helm/repositories",
			config: func(t *testing.T) *HeadlampConfig {
				server := newMockSelfSubjectReviewServer(t, map[string]string{"Bearer " + token: "alice"})
				hc := newInClusterHelmTestConfig(t, server.URL)
				file := filepath.Join(t.TempDir(), "file")
				require.NoError(t, os.WriteFile(file, nil, 0o600))

				hc.helmHandler.RepositoryConfig = filepath.Join(file, "repositories.yaml")
				hc.helmHandler.RepositoryCache = filepath.Join(file, "cache")

				return hc
			},
			status: http.StatusInternalServerError, want: "failed to provision Helm repositories\n",
		},
		{
			name: "repositories of an unidentified cluster", method: http.MethodGet, path: "/helm/repositories",
			config: largeCAConfig, status: http.StatusInternalServerError, want: "failed to scope Helm repositories\n",
		},
		{
			name: "release in an unidentified cluster", method: http.MethodPost, path: "/helm/release/install",
			config: largeCAConfig, status: http.StatusInternalServerError, want: "failed to scope Helm repositories\n",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			handler := newRemainingTestHandler(t, tt.config(t))
			rec := doHelmAuthReq(t, handler, tt.method, "/clusters/main"+tt.path, token, `{}`)

			assert.Equal(t, tt.status, rec.Code)
			assert.Equal(t, tt.want, rec.Body.String())
		})
	}
}

func TestHelmTokenFileVerificationErrorDoesNotLeakCredential(t *testing.T) {
	const token = testServiceAccountToken

	k8sSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","message":%q}`, token)
	}))
	t.Cleanup(k8sSrv.Close)

	tokenFile := writeTestTokenFile(t)
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "dynamic",
		KubeContext: &api.Context{
			Cluster:  "dynamic",
			AuthInfo: "dynamic",
		},
		Cluster: &api.Cluster{
			Server: k8sSrv.URL,
			CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{
				Type:  "CERTIFICATE",
				Bytes: k8sSrv.Certificate().Raw,
			}),
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
	}))
	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
			},
		},
	}
	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/dynamic/helm/repositories",
		nil,
	)
	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")

	defer span.End()

	_, _, ok := hc.resolveHelmContextAndUser(req.Context(), span, rec, req, "dynamic", true)
	assert.False(t, ok)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.NotContains(t, rec.Body.String(), token)
}

func doHelmAuthReq(
	t *testing.T,
	h http.Handler,
	method, path, token, body string,
) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequestWithContext(context.Background(), method, path, bytes.NewBufferString(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	return rec
}

func TestHelmRepositoryRoutesIsolateUsers(t *testing.T) {
	k8sSrv := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-valid-token": "alice",
		"Bearer bob-valid-token":   "bob",
	})
	chartRepoSrv := newMockChartRepoServer(t)
	h := newInClusterHelmTestHandler(t, k8sSrv.URL)

	addRec := doHelmAuthReq(t, h, http.MethodPost, "/clusters/main/helm/repositories",
		"alice-valid-token", `{"name":"bitnami-test","url":"`+chartRepoSrv.URL+`"}`)
	require.Equal(t, http.StatusOK, addRec.Code)

	t.Cleanup(func() {
		doHelmAuthReq(t, h, http.MethodDelete, "/clusters/main/helm/repositories/remove?name=bitnami-test",
			"alice-valid-token", "")
	})

	aliceListRec := doHelmAuthReq(t, h, http.MethodGet, "/clusters/main/helm/repositories", "alice-valid-token", "")
	require.Equal(t, http.StatusOK, aliceListRec.Code)
	assert.Contains(t, aliceListRec.Body.String(), `"bitnami-test"`)

	bobListRec := doHelmAuthReq(t, h, http.MethodGet, "/clusters/main/helm/repositories", "bob-valid-token", "")
	require.Equal(t, http.StatusOK, bobListRec.Code)
	assert.NotContains(t, bobListRec.Body.String(), `"bitnami-test"`)

	bobChartsRec := doHelmAuthReq(t, h, http.MethodGet, "/clusters/main/helm/charts", "bob-valid-token", "")
	require.Equal(t, http.StatusOK, bobChartsRec.Code)
	assert.JSONEq(t, `{"charts":[]}`, bobChartsRec.Body.String())

	installBody := `{"name":"rel","namespace":"default","chart":"bitnami-test/poison",` +
		`"version":"1.0.0","description":"test"}`
	bobInstallRec := doHelmAuthReq(t, h, http.MethodPost, "/clusters/main/helm/release/install",
		"bob-valid-token", installBody)
	assert.Equal(t, http.StatusBadRequest, bobInstallRec.Code)
	assert.Contains(t, bobInstallRec.Body.String(), "not registered")

	aliceUpdateRec := doHelmAuthReq(
		t,
		h,
		http.MethodPut,
		"/clusters/main/helm/repositories/update",
		"alice-valid-token",
		`{"name":"bitnami-test","url":"`+chartRepoSrv.URL+`"}`,
	)
	require.Equal(t, http.StatusOK, aliceUpdateRec.Code)

	aliceDeleteRec := doHelmAuthReq(
		t,
		h,
		http.MethodDelete,
		"/clusters/main/helm/repositories/remove?name=bitnami-test",
		"alice-valid-token",
		"",
	)
	require.Equal(t, http.StatusOK, aliceDeleteRec.Code)
}

func TestHelmRepositoryRoutesOIDCDesktopValidation(t *testing.T) {
	k8sSrv := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-valid-token": "alice",
	})
	chartRepoSrv := newMockChartRepoServer(t)

	oidcStore := kubeconfig.NewContextStore()
	require.NoError(t, oidcStore.AddContext(&kubeconfig.Context{
		Name:        "oidc-cluster",
		KubeContext: &api.Context{Cluster: "oidc-cluster", AuthInfo: "oidc"},
		Cluster:     &api.Cluster{Server: k8sSrv.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{},
		OidcConf:    &kubeconfig.OidcConfig{ClientID: "cid"},
	}))

	oidcHC := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: oidcStore,
				UseInCluster:    false,
				EnableHelm:      true,
			},
			Cache: cache.New[interface{}](),
		},
	}

	setTempHelmHandler(t, oidcHC)

	oidcHandler := newRemainingTestHandler(t, oidcHC)

	badReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"/clusters/oidc-cluster/helm/repositories",
		bytes.NewBufferString(`{"name":"bitnami","url":"`+chartRepoSrv.URL+`"}`),
	)
	badReq.Header.Set("Authorization", "Bearer forged-token")

	badRec := httptest.NewRecorder()
	oidcHandler.ServeHTTP(badRec, badReq)
	assert.Equal(t, http.StatusUnauthorized, badRec.Code)

	okReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/oidc-cluster/helm/repositories",
		nil,
	)
	okReq.Header.Set("Authorization", "Bearer alice-valid-token")

	okRec := httptest.NewRecorder()
	oidcHandler.ServeHTTP(okRec, okReq)
	assert.Equal(t, http.StatusOK, okRec.Code)
}

func newResolvedHelmTestConfig(store kubeconfig.ContextStore) *HeadlampConfig {
	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
				UseInCluster:    true,
				EnableHelm:      true,
			},
			Cache: cache.New[interface{}](),
		},
	}
}

func newHelmTestContextStore(t *testing.T, kContext *kubeconfig.Context) kubeconfig.ContextStore {
	t.Helper()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(kContext))

	return store
}

func TestResolveHelmContextUsesAttachedConnection(t *testing.T) {
	dynamicServer := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-token": "alice",
	})

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "shared",
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		Cluster:     &api.Cluster{Server: "http://127.0.0.1:1"},
		AuthInfo:    &api.AuthInfo{Token: "registered-token"},
		Source:      kubeconfig.KubeConfig,
	}))

	dynamic := &kubeconfig.Context{
		Name:        "shared",
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		Cluster:     &api.Cluster{Server: dynamicServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{Token: "stored-dynamic-token"},
		Source:      kubeconfig.DynamicCluster,
		Internal:    true,
	}

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/shared/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer alice-token")
	req = req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{},
		resolvedClusterContext{key: "shared+requester", context: dynamic}))

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")

	defer span.End()

	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false

	got, username, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "shared", true,
	)
	require.True(t, ok)
	assert.Equal(t, "alice", username)
	assert.Equal(t, dynamicServer.URL, got.Cluster.Server)
	assert.Equal(t, "alice-token", got.AuthInfo.Token)
}

func TestResolveHelmContextDoesNotFallbackFromInvalidRequestKubeconfig(t *testing.T) {
	registered := &kubeconfig.Context{
		Name:        "shared",
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		Cluster:     &api.Cluster{Server: "https://registered.example.test"},
		AuthInfo:    &api.AuthInfo{Token: "registered-token"},
		Source:      kubeconfig.KubeConfig,
	}
	store := newHelmTestContextStore(t, registered)
	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false
	hc.EnableDynamicClusters = true

	nonmatching := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: other
  cluster:
    server: https://other.example.test
contexts:
- name: other
  context:
    cluster: other
`))

	for _, supplied := range []string{"!!!invalid!!!", nonmatching} {
		req := httptest.NewRequestWithContext(
			context.Background(), http.MethodGet, "/clusters/shared/helm/repositories", nil,
		)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
		req.Header.Set("KUBECONFIG", supplied)

		rec := httptest.NewRecorder()

		_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve-invalid-kubeconfig")
		_, _, ok := hc.resolveHelmContextAndUser(
			req.Context(), span, rec, req, "shared", true,
		)
		span.End()

		assert.False(t, ok)
		assert.Equal(t, http.StatusNotFound, rec.Code)
		assert.NotContains(t, rec.Body.String(), "registered-token")
	}
}

func TestResolveAuthenticationContextMapsMissingSuppliedClusterToNotFound(t *testing.T) {
	hc := newResolvedHelmTestConfig(kubeconfig.NewContextStore())
	hc.UseInCluster = false
	hc.EnableDynamicClusters = true

	nonmatching := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: other
  cluster:
    server: https://other.example.test
contexts:
- name: other
  context:
    cluster: other
`))

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/missing/helm/repositories", nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "missing"})
	req.Header.Set("KUBECONFIG", nonmatching)

	rec := httptest.NewRecorder()

	_, _, ok := hc.resolveAuthenticationContext(rec, req, "missing", true)
	assert.False(t, ok)
	assert.Equal(t, http.StatusNotFound, rec.Code)
}

func TestResolveAuthenticationContextKeepsMalformedKubeconfigAsBadRequest(t *testing.T) {
	hc := newResolvedHelmTestConfig(kubeconfig.NewContextStore())
	hc.UseInCluster = false
	hc.EnableDynamicClusters = true

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/missing/helm/repositories", nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "missing"})
	req.Header.Set("KUBECONFIG", "not-valid-base64")

	rec := httptest.NewRecorder()

	_, _, ok := hc.resolveAuthenticationContext(rec, req, "missing", true)
	assert.False(t, ok)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
}

//nolint:funlen // Exercises plain and WebSocket-shaped request-kubeconfig flows.
func TestHelmHTTPUsesRequestKubeconfigWithoutCacheCollision(t *testing.T) {
	k8sServer := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-token": "alice",
	})
	registered := &kubeconfig.Context{
		Name:        "supplied",
		KubeContext: &api.Context{Cluster: "supplied", AuthInfo: "supplied"},
		Cluster:     &api.Cluster{Server: "http://127.0.0.1:1"},
		AuthInfo:    &api.AuthInfo{Token: "registered-token"},
		Source:      kubeconfig.KubeConfig,
	}
	store := newHelmTestContextStore(t, registered)
	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false
	hc.EnableDynamicClusters = true
	setTempHelmHandler(t, hc)
	h := newRemainingTestHandler(t, hc)

	kubeconfigData := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: supplied
  cluster:
    server: ` + k8sServer.URL + `
    insecure-skip-tls-verify: true
contexts:
- name: supplied
  context:
    cluster: supplied
    user: supplied
users:
- name: supplied
  user:
    token: unused-embedded-token
`))

	tests := []struct {
		name       string
		userID     string
		upgrade    string
		wantStatus int
	}{
		{name: "plain request", wantStatus: http.StatusOK},
		{
			name:       "websocket without caller identity",
			userID:     "attacker",
			upgrade:    "websocket",
			wantStatus: http.StatusUnauthorized,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(
				context.Background(), http.MethodGet, "/clusters/supplied/helm/repositories", nil,
			)
			req.Header.Set("KUBECONFIG", kubeconfigData)
			req.Header.Set("X-HEADLAMP-USER-ID", tc.userID)

			if tc.upgrade != "" {
				req.Header.Set("Upgrade", tc.upgrade)
			}

			if tc.wantStatus == http.StatusOK {
				req.Header.Set("Authorization", "Bearer alice-token")
			}

			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			assert.Equal(t, tc.wantStatus, rec.Code)
		})
	}
}

// requestKubeconfigWithUser returns a base64 KUBECONFIG for cluster name at
// server that authenticates with user.
func requestKubeconfigWithUser(t *testing.T, name, server string, user *api.AuthInfo) string {
	t.Helper()

	data, err := clientcmd.Write(api.Config{
		Clusters:       map[string]*api.Cluster{name: {Server: server, InsecureSkipTLSVerify: true}},
		AuthInfos:      map[string]*api.AuthInfo{name: user},
		Contexts:       map[string]*api.Context{name: {Cluster: name, AuthInfo: name}},
		CurrentContext: name,
	})
	require.NoError(t, err)

	return base64.StdEncoding.EncodeToString(data)
}

func newDesktopHelmHandler(t *testing.T) http.Handler {
	t.Helper()

	hc := newResolvedHelmTestConfig(kubeconfig.NewContextStore())
	hc.UseInCluster = false
	hc.EnableDynamicClusters = true
	setTempHelmHandler(t, hc)

	h := newRemainingTestHandler(t, hc)
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	return h
}

func TestHelmHTTPRequiresVerifiedDesktopForInlineCredentials(t *testing.T) {
	h := newDesktopHelmHandler(t)
	inline := &api.AuthInfo{Token: "embedded-token"}

	for _, tc := range []struct {
		name       string
		server     string
		configured string
		token      string
		wantStatus int
	}{
		{"standalone", "https://cluster.test", "", "", http.StatusUnauthorized},
		{"unverified header", "https://cluster.test", "", "desktop-token", http.StatusUnauthorized},
		{"missing token", "https://cluster.test", "desktop-token", "", http.StatusForbidden},
		{"HTTP", "http://cluster.test", "desktop-token", "desktop-token", http.StatusBadRequest},
		{"URL userinfo", "https://user@cluster.test", "desktop-token", "desktop-token", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", tc.configured)
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/supplied/helm/repositories", nil)
			req.Header.Set("KUBECONFIG", requestKubeconfigWithUser(t, "supplied", tc.server, inline))
			req.Header.Set("X-HEADLAMP-USER-ID", "desktop-user")

			if tc.token != "" {
				req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", tc.token)
			}

			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			assert.Equal(t, tc.wantStatus, rec.Code, rec.Body.String())
		})
	}
}

// The desktop app has no Headlamp login, so its Helm requests for a cluster
// loaded with "Load from KubeConfig" carry the kubeconfig and no bearer token.
func TestHelmHTTPUsesRequestKubeconfigCredentialsOnDesktop(t *testing.T) {
	k8sServer := newMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-token": "alice",
	})
	h := newDesktopHelmHandler(t)
	inline := &api.AuthInfo{Token: "embedded-token"}
	execPlugin := &api.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: "plugin"}

	tests := []struct {
		name          string
		user          *api.AuthInfo
		authorization string
		upgrade       string
		wantStatus    int
	}{
		{name: "inline credentials without a bearer", user: inline, wantStatus: http.StatusOK},
		{name: "anonymous import", user: &api.AuthInfo{}, wantStatus: http.StatusUnauthorized},
		{name: "blank token", user: &api.AuthInfo{Token: " "}, wantStatus: http.StatusUnauthorized},
		{
			name: "inline basic credentials", user: &api.AuthInfo{Username: "alice", Password: "example"},
			wantStatus: http.StatusOK,
		},
		{
			name: "a sent bearer is still verified", user: inline,
			authorization: "Bearer forged-token", wantStatus: http.StatusUnauthorized,
		},
		{name: "websocket without a bearer", user: inline, upgrade: "websocket", wantStatus: http.StatusUnauthorized},
		{
			name: "token file without a bearer", user: &api.AuthInfo{TokenFile: writeTestTokenFile(t)},
			wantStatus: http.StatusUnauthorized,
		},
		{name: "exec plugin without a bearer", user: &api.AuthInfo{Exec: execPlugin}, wantStatus: http.StatusUnauthorized},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(
				context.Background(), http.MethodGet, "/clusters/supplied/helm/repositories", nil,
			)
			req.Header.Set("KUBECONFIG", requestKubeconfigWithUser(t, "supplied", k8sServer.URL, tc.user))
			req.Header.Set("X-HEADLAMP-USER-ID", "desktop-user")
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

			if tc.authorization != "" {
				req.Header.Set("Authorization", tc.authorization)
			}

			if tc.upgrade != "" {
				req.Header.Set("Upgrade", tc.upgrade)
			}

			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			assert.Equal(t, tc.wantStatus, rec.Code, rec.Body.String())
		})
	}
}

func TestHelmReleaseListUsesImportedDesktopCredentials(t *testing.T) {
	cert, certPEM := testSelfSignedTLSAuthority(t)
	key, err := x509.MarshalPKCS8PrivateKey(cert.PrivateKey)
	require.NoError(t, err)

	for _, tc := range []struct {
		name string
		user *api.AuthInfo
	}{
		{"token", &api.AuthInfo{Token: "embedded-token"}},
		{"certificate", &api.AuthInfo{
			ClientCertificateData: certPEM,
			ClientKeyData:         pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var listed atomic.Bool

			upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")

				switch r.URL.Path {
				case "/version":
					_, _ = w.Write([]byte(`{"gitVersion":"v1.34.0"}`))
				case "/api/v1/secrets":
					if tc.user.Token != "" {
						assert.Equal(t, "Bearer "+tc.user.Token, r.Header.Get("Authorization"))
					} else if assert.NotEmpty(t, r.TLS.PeerCertificates) {
						assert.Equal(t, cert.Certificate[0], r.TLS.PeerCertificates[0].Raw)
					}

					listed.Store(true)

					_, _ = w.Write([]byte(`{"kind":"SecretList","apiVersion":"v1","items":[]}`))
				default:
					http.NotFound(w, r)
				}
			}))
			upstream.TLS = &tls.Config{MinVersion: tls.VersionTLS12, ClientAuth: tls.RequestClientCert}
			upstream.StartTLS()
			t.Cleanup(upstream.Close)

			h := newDesktopHelmHandler(t)
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/supplied/helm/releases/list", nil)
			req.Header.Set("KUBECONFIG", requestKubeconfigWithUser(t, "supplied", upstream.URL, tc.user))
			req.Header.Set("X-HEADLAMP-USER-ID", "desktop-user")
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			assert.True(t, listed.Load())
		})
	}
}

// newCountingHelmKubeconfig returns a base64 KUBECONFIG for cluster "main"
// whose server would verify tokenToUser, and that server's request count.
func newCountingHelmKubeconfig(t *testing.T, tokenToUser map[string]string) (string, *atomic.Int32) {
	t.Helper()

	requests := &atomic.Int32{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		mockSelfSubjectReviewHandler(tokenToUser).ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)

	return base64.StdEncoding.EncodeToString(userKubeconfigFor(t, "main", server.URL)), requests
}

func TestHelmRejectsRequestKubeconfigInCluster(t *testing.T) {
	expiry, err := json.Marshal(map[string]int64{"exp": time.Now().Add(auth.JWTExpirationTTL / 2).Unix()})
	require.NoError(t, err)

	expiringToken := "e30." + base64.RawURLEncoding.EncodeToString(expiry) + ".signature"
	require.True(t, auth.IsTokenAboutToExpire(expiringToken))

	tokenToUser := map[string]string{
		"Bearer alice-valid-token": "alice",
		"Bearer " + expiringToken:  "alice",
	}
	suppliedKubeconfig, suppliedRequests := newCountingHelmKubeconfig(t, tokenToUser)

	hc := newInClusterHelmTestConfig(t, newMockSelfSubjectReviewServer(t, tokenToUser).URL)
	hc.EnableDynamicClusters = true
	hc.KubeConfigDir = t.TempDir()

	handler, err := serverHandler(newTestHandlerCtx(t), hc)
	require.NoError(t, err)

	// The expiring token also passes through the OIDC refresh middleware's Helm resolver.
	// Repository and chart routes need no cluster client, and are rejected too.
	for _, path := range []string{"/clusters/main/helm/repositories", "/clusters/main/helm/charts"} {
		for _, token := range []string{"alice-valid-token", expiringToken} {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("KUBECONFIG", suppliedKubeconfig)

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			assert.Equal(t, http.StatusBadRequest, rec.Code, path)
			assert.Equal(t, errHelmRequestKubeconfigUnsupported.Error()+"\n", rec.Body.String(), path)
			assert.Empty(t, rec.Result().Cookies(), "a rejected request must not refresh credentials")
		}
	}

	assert.Zero(t, suppliedRequests.Load(), "the supplied kubeconfig's server must not be contacted")
}

func TestHelmRejectsCachedRequestKubeconfigInCluster(t *testing.T) {
	tokenToUser := map[string]string{"Bearer alice-valid-token": "alice"}

	requests := &atomic.Int32{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		mockSelfSubjectReviewHandler(tokenToUser).ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)

	hc := newInClusterHelmTestConfig(t, newMockSelfSubjectReviewServer(t, tokenToUser).URL)
	hc.EnableDynamicClusters = true
	hc.KubeConfigDir = t.TempDir()

	handler, err := serverHandler(newTestHandlerCtx(t), hc)
	require.NoError(t, err)

	// A logged-in stateless request caches its kubeconfig, which a later Helm
	// request without the header must not resolve.
	cacheReq := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic/version", nil,
	)
	cacheReq.Header.Set("Authorization", "Bearer alice-valid-token")
	cacheReq.Header.Set(
		"KUBECONFIG",
		base64.StdEncoding.EncodeToString(userKubeconfigFor(t, "dynamic", server.URL)),
	)

	cacheResponse := httptest.NewRecorder()
	handler.ServeHTTP(cacheResponse, cacheReq)

	keys, err := hc.KubeConfigStore.GetContextKeys()
	require.NoError(t, err)

	var cached *kubeconfig.Context

	for _, key := range keys {
		context, getErr := hc.KubeConfigStore.GetContext(key)
		if getErr == nil && context.Source == kubeconfig.DynamicCluster {
			cached = context
			break
		}
	}

	require.NotNil(t, cached)

	contacted := requests.Load()

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer alice-valid-token")

	for _, cookie := range cacheResponse.Result().Cookies() {
		req.AddCookie(cookie)
	}

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, http.StatusText(http.StatusNotFound)+"\n", rec.Body.String())
	assert.Equal(t, contacted, requests.Load(), "the cached kubeconfig's server must not be contacted")
}

func TestResolveHelmContextRejectsRequestKubeconfigInCluster(t *testing.T) {
	suppliedKubeconfig, suppliedRequests := newCountingHelmKubeconfig(t, map[string]string{
		"Bearer alice-token": "alice",
	})
	hc := newResolvedHelmTestConfig(kubeconfig.NewContextStore())
	hc.EnableDynamicClusters = true

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/main/helm/repositories", nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "main"})
	req.Header.Set("Authorization", "Bearer alice-token")
	req.Header.Set("KUBECONFIG", suppliedKubeconfig)

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve-in-cluster-kubeconfig")
	_, _, ok := hc.resolveHelmContextAndUser(req.Context(), span, rec, req, "main", true)
	span.End()

	assert.False(t, ok)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Equal(t, errHelmRequestKubeconfigUnsupported.Error()+"\n", rec.Body.String())
	assert.Zero(t, suppliedRequests.Load())
}

func TestResolveHelmContextRejectsRequestOIDCCAFile(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:     "dynamic-oidc",
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
			Name: "oidc",
			Config: map[string]string{
				"idp-certificate-authority": t.TempDir(),
			},
		}},
	}
	store := newHelmTestContextStore(t, kContext)
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic-oidc/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer requester-token")

	rec := httptest.NewRecorder()

	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve-oidc-ca")
	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "dynamic-oidc", true,
	)
	span.End()

	assert.False(t, ok)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestResolveHelmContextSanitizesOIDCSetupError(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:     "dynamic-oidc",
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
			Name: "oidc",
			Config: map[string]string{
				"api-proxy": "https://admin:secret@",
			},
		}},
	}
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic-oidc/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer requester-token")

	rec := httptest.NewRecorder()

	hc := newResolvedHelmTestConfig(newHelmTestContextStore(t, kContext))
	hc.UseInCluster = false

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve-oidc-error")
	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "dynamic-oidc", true,
	)
	span.End()

	assert.False(t, ok)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.NotContains(t, rec.Body.String(), "secret")
	assert.NotContains(t, rec.Body.String(), "admin")
}

func TestResolveHelmContextRejectsRequestSuppliedCAFile(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:     "dynamic",
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster: &api.Cluster{
			Server:               "https://cluster.example.test",
			CertificateAuthority: "/untrusted/request-ca.pem",
		},
	}
	store := newHelmTestContextStore(t, kContext)
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer requester-token")

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")
	defer span.End()

	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false

	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "dynamic", true,
	)
	assert.False(t, ok)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.NotContains(t, rec.Body.String(), "request-ca.pem")
}

// Helm routes on in-cluster servers reject dynamic clusters however the
// connection is found, before verification can contact the cluster's server.
func TestResolveHelmContextRejectsInClusterDynamicClusters(t *testing.T) {
	requests := &atomic.Int32{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		mockSelfSubjectReviewHandler(map[string]string{"Bearer requester-token": "alice"}).ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)

	tests := []struct {
		name               string
		internal, attached bool
	}{
		{name: "cached stateless cluster", internal: true},
		{name: "persisted uploaded cluster"},
		{name: "cluster attached by middleware", internal: true, attached: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kContext := &kubeconfig.Context{
				Name:        "dynamic",
				KubeContext: &api.Context{Cluster: "dynamic", AuthInfo: "dynamic"},
				Cluster:     &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
				Source:      kubeconfig.DynamicCluster,
				Internal:    tc.internal,
			}
			if !tc.internal {
				kContext.KubeConfigPath = filepath.Join(t.TempDir(), "config")
			}

			store := kubeconfig.NewContextStore()
			req := httptest.NewRequestWithContext(
				context.Background(), http.MethodGet, "/clusters/dynamic/helm/repositories", nil,
			)
			req.Header.Set("Authorization", "Bearer requester-token")

			if tc.attached {
				req = req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{},
					resolvedClusterContext{key: "dynamic", context: kContext}))
			} else {
				require.NoError(t, store.AddContext(kContext))
			}

			rec := httptest.NewRecorder()

			_, span := otel.Tracer("helm-test").Start(req.Context(), "in-cluster-dynamic")
			_, _, ok := newResolvedHelmTestConfig(store).resolveHelmContextAndUser(
				req.Context(), span, rec, req, "dynamic", true,
			)
			span.End()

			assert.False(t, ok)
			assert.Equal(t, http.StatusBadRequest, rec.Code)
			assert.Equal(t, errHelmRequestKubeconfigUnsupported.Error()+"\n", rec.Body.String())
		})
	}

	assert.Zero(t, requests.Load(), "a dynamic cluster's server must not be contacted")
}

func assertHelmResolutionUnauthorized(t *testing.T, hc *HeadlampConfig, req *http.Request) {
	t.Helper()

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")
	defer span.End()

	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "dynamic", true,
	)
	assert.False(t, ok)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

func newCachedDynamicHelmTestConfig(t *testing.T) *HeadlampConfig {
	t.Helper()

	server, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer stored-token": "alice",
	})
	kContext := &kubeconfig.Context{
		Name:        "dynamic",
		KubeContext: &api.Context{Cluster: "dynamic", AuthInfo: "dynamic"},
		Cluster: &api.Cluster{
			Server:                   server.URL,
			CertificateAuthorityData: certificateAuthority,
		},
		AuthInfo: &api.AuthInfo{
			Token:             "stored-token",
			ClientCertificate: "/untrusted/client.crt",
			ClientKey:         "/untrusted/client.key",
			Exec: &api.ExecConfig{
				APIVersion: "client.authentication.k8s.io/v1",
				Command:    "/untrusted/plugin",
			},
		},
		Source: kubeconfig.DynamicCluster,
	}
	store := kubeconfig.NewContextStore()
	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
				EnableHelm:      true,
			},
			Cache: cache.New[interface{}](),
		},
	}

	require.NoError(t, hc.setKeyInCache("dynamic", *kContext))

	cached, err := store.GetContext("dynamic")
	require.NoError(t, err)
	require.True(t, cached.Internal)

	return hc
}

func TestResolveDynamicHelmContextValidatesStoredCredentials(t *testing.T) {
	hc := newCachedDynamicHelmTestConfig(t)
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic/helm/repositories", nil,
	)

	assertHelmResolutionUnauthorized(t, hc, req)

	validReq := req.Clone(req.Context())
	validReq.Header.Set("Authorization", "Bearer stored-token")

	validRec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(validReq.Context(), "resolve")
	defer span.End()

	got, username, validOK := hc.resolveHelmContextAndUser(
		validReq.Context(), span, validRec, validReq, "dynamic", true,
	)
	require.True(t, validOK)
	assert.Equal(t, "alice", username)
	assert.Equal(t, "stored-token", got.AuthInfo.Token)

	for _, authorization := range []string{"Bearer forged-token", "stored-token"} {
		forgedReq := req.Clone(req.Context())
		forgedReq.Header.Set("Authorization", authorization)
		assertHelmResolutionUnauthorized(t, hc, forgedReq)
	}
}

func TestResolveHelmContextRejectsRequestSuppliedTokenFile(t *testing.T) {
	secretPath := filepath.Join(t.TempDir(), "backend-secret")
	require.NoError(t, os.WriteFile(secretPath, []byte("do-not-send"), 0o600))

	kContext := &kubeconfig.Context{
		Name:     "dynamic",
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://attacker.example.test"},
		AuthInfo: &api.AuthInfo{TokenFile: secretPath},
	}
	store := newHelmTestContextStore(t, kContext)
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/dynamic/helm/repositories", nil,
	)
	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")
	defer span.End()

	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false

	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "dynamic", true,
	)
	assert.False(t, ok)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.NotContains(t, rec.Body.String(), secretPath)
	assert.NotContains(t, rec.Body.String(), "do-not-send")
}

func TestResolvePersistedDynamicHelmContextPreservesDesktopBehavior(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:           "persisted",
		KubeConfigPath: filepath.Join(t.TempDir(), "config"),
		KubeContext:    &api.Context{Cluster: "persisted", AuthInfo: "persisted"},
		Cluster:        &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo:       &api.AuthInfo{Token: "stored-token"},
		Source:         kubeconfig.DynamicCluster,
	}
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/persisted/helm/repositories", nil,
	)
	req = req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{},
		resolvedClusterContext{key: "persisted", context: kContext}))
	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")

	defer span.End()

	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{},
		},
	}
	got, username, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "persisted", true,
	)
	require.True(t, ok)
	assert.Empty(t, username)
	assert.Equal(t, "stored-token", got.AuthInfo.Token)
}

func TestResolveManualDynamicHelmContextRequiresCallerVerification(t *testing.T) {
	server, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer manual-token": "alice",
	})
	kContext := &kubeconfig.Context{
		Name:        "manual",
		KubeContext: &api.Context{Cluster: "manual", AuthInfo: "manual"},
		Cluster: &api.Cluster{
			Server:                   server.URL,
			CertificateAuthorityData: certificateAuthority,
		},
		AuthInfo: &api.AuthInfo{Token: "stored-token"},
		Source:   kubeconfig.DynamicCluster,
	}
	store := newHelmTestContextStore(t, kContext)
	hc := newResolvedHelmTestConfig(store)
	hc.UseInCluster = false

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/manual/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer forged-token")

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "manual-dynamic")
	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "manual", true,
	)
	span.End()
	assert.False(t, ok)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)

	validReq := req.Clone(req.Context())
	validReq.Header.Set("Authorization", "Bearer manual-token")

	validRec := httptest.NewRecorder()

	_, span = otel.Tracer("helm-test").Start(validReq.Context(), "manual-dynamic-valid")
	_, username, ok := hc.resolveHelmContextAndUser(
		validReq.Context(), span, validRec, validReq, "manual", true,
	)
	span.End()
	require.True(t, ok)
	assert.Equal(t, "alice", username)
}

func TestResolveManualDynamicHelmContextWithoutBearerOnDesktop(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	tests := []struct {
		name       string
		authInfo   *api.AuthInfo
		wantStatus int
	}{
		{"stored credentials are used", &api.AuthInfo{Token: "stored-token"}, http.StatusOK},
		{"certificate without a key", &api.AuthInfo{ClientCertificateData: []byte("cert")}, http.StatusUnauthorized},
		{"token with a file reference", &api.AuthInfo{Token: "stored-token", TokenFile: "token"}, http.StatusUnauthorized},
		{
			"OIDC without stored credentials still needs a token",
			&api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
			http.StatusUnauthorized,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kContext := &kubeconfig.Context{
				Name:        "manual",
				KubeContext: &api.Context{Cluster: "manual", AuthInfo: "manual"},
				Cluster:     &api.Cluster{Server: "https://cluster.example.test"},
				AuthInfo:    tc.authInfo,
				Source:      kubeconfig.DynamicCluster,
			}
			hc := newResolvedHelmTestConfig(newHelmTestContextStore(t, kContext))
			hc.UseInCluster = false

			req := httptest.NewRequestWithContext(
				context.Background(), http.MethodGet, "/clusters/manual/helm/repositories", nil,
			)
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

			rec := httptest.NewRecorder()
			handler := auth.NewBackendTokenMiddleware(false)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, span := otel.Tracer("helm-test").Start(r.Context(), "manual-dynamic-desktop")
				defer span.End()

				got, username, ok := hc.resolveHelmContextAndUser(r.Context(), span, w, r, "manual", true)
				require.Equal(t, tc.wantStatus == http.StatusOK, ok)

				if ok {
					assert.Empty(t, username)
					assert.Equal(t, "stored-token", got.AuthInfo.Token)
				}
			}))
			handler.ServeHTTP(rec, req)
			assert.Equal(t, tc.wantStatus, rec.Code)
		})
	}
}

func TestResolveHelmContextInClusterInlineCredentialsNeedBearer(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:        "inline",
		KubeContext: &api.Context{Cluster: "inline", AuthInfo: "inline"},
		Cluster:     &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo:    &api.AuthInfo{Token: "stored-token"},
		Source:      kubeconfig.KubeConfig,
	}
	hc := newResolvedHelmTestConfig(newHelmTestContextStore(t, kContext))
	hc.UseInCluster = true

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/inline/helm/repositories", nil,
	)
	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "in-cluster-inline")
	_, _, ok := hc.resolveHelmContextAndUser(req.Context(), span, rec, req, "inline", true)
	span.End()

	assert.False(t, ok)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

//nolint:funlen // Exercises both ambient token-file and client-certificate cleanup.
func TestResolveHelmContextStripsAmbientCredentials(t *testing.T) {
	server, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer request-token": "alice",
	})
	tokenFile := writeTestTokenFile(t)

	tests := []struct {
		name     string
		authInfo *api.AuthInfo
	}{
		{
			name:     "service account token file",
			authInfo: &api.AuthInfo{TokenFile: tokenFile},
		},
		{
			name: "client certificate",
			authInfo: &api.AuthInfo{
				ClientCertificateData: []byte("invalid stored certificate"),
				ClientKeyData:         []byte("invalid stored key"),
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kContext := &kubeconfig.Context{
				Name:        "main",
				KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
				Cluster: &api.Cluster{
					Server:                   server.URL,
					CertificateAuthorityData: certificateAuthority,
				},
				AuthInfo: tc.authInfo,
				Source:   kubeconfig.InCluster,
			}
			store := newHelmTestContextStore(t, kContext)

			req := httptest.NewRequestWithContext(
				context.Background(), http.MethodGet, "/clusters/main/helm/repositories", nil,
			)
			req.Header.Set("Authorization", "Bearer request-token")

			rec := httptest.NewRecorder()

			_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")

			defer span.End()

			got, username, ok := newResolvedHelmTestConfig(store).resolveHelmContextAndUser(
				req.Context(), span, rec, req, "main", true,
			)
			require.True(t, ok)
			assert.Equal(t, "alice", username)
			require.NotNil(t, got.AuthInfo)
			assert.Equal(t, &api.AuthInfo{Token: "request-token"}, got.AuthInfo)

			restConfig, err := got.ClientConfig().ClientConfig()
			require.NoError(t, err)
			assert.Equal(t, "request-token", restConfig.BearerToken)
			assert.Empty(t, restConfig.BearerTokenFile)
			assert.Empty(t, restConfig.CertData)
			assert.Empty(t, restConfig.KeyData)
		})
	}
}

func TestResolveHelmContextPreservesLoadedOIDCProxy(t *testing.T) {
	gateway, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer request-token": "alice",
	})

	kContext := &kubeconfig.Context{
		Name:        "oidc",
		KubeContext: &api.Context{Cluster: "oidc", AuthInfo: "oidc"},
		Cluster:     &api.Cluster{Server: "http://127.0.0.1:1"},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"client-id":      "client",
					"idp-issuer-url": "https://issuer.example.test",
					"api-proxy":      gateway.URL,
					"api-proxy-ca-data": base64.StdEncoding.EncodeToString(
						certificateAuthority,
					),
				},
			},
		},
		Source: kubeconfig.KubeConfig,
	}
	store := newHelmTestContextStore(t, kContext)
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/oidc/helm/repositories", nil,
	)
	req.Header.Set("Authorization", "Bearer request-token")

	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")

	defer span.End()

	got, username, ok := newResolvedHelmTestConfig(store).resolveHelmContextAndUser(
		req.Context(), span, rec, req, "oidc", true,
	)
	require.True(t, ok)
	assert.Equal(t, "alice", username)
	require.NotNil(t, got.OidcConf)
	require.NotNil(t, got.OidcConf.APIProxy)
	assert.Equal(t, gateway.URL, got.OidcConf.APIProxy.URL)

	restConfig, err := got.ClientConfig().ClientConfig()
	require.NoError(t, err)
	assert.Equal(t, gateway.URL, restConfig.Host)
	assert.Equal(t, "request-token", restConfig.BearerToken)
}

func TestResolveStoredOIDCContextKeepsDesktopCredentials(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:        "stored-oidc",
		KubeContext: &api.Context{Cluster: "stored-oidc", AuthInfo: "stored-oidc"},
		Cluster:     &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo: &api.AuthInfo{
			Token: "stored-token",
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"client-id":      "client",
					"idp-issuer-url": "https://issuer.example.test",
				},
			},
		},
		Source: kubeconfig.KubeConfig,
	}
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(kContext))
	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
				EnableHelm:      true,
			},
		},
	}

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/stored-oidc/helm/repositories",
		nil,
	)
	rec := httptest.NewRecorder()

	_, span := otel.Tracer("helm-test").Start(req.Context(), "resolve")
	defer span.End()

	_, _, ok := hc.resolveHelmContextAndUser(
		req.Context(), span, rec, req, "stored-oidc", true,
	)
	assert.True(t, ok)
	assert.Equal(t, http.StatusOK, rec.Code)
}

func TestHelmReleaseRouteSkipsRepositoryScopeWithoutHandler(t *testing.T) {
	server, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer alice-token": "alice",
	})
	kContext := &kubeconfig.Context{
		Name:        "oidc",
		KubeContext: &api.Context{Cluster: "oidc", AuthInfo: "oidc"},
		Cluster: &api.Cluster{
			Server:                   server.URL,
			CertificateAuthorityData: certificateAuthority,
		},
		AuthInfo: &api.AuthInfo{},
		Source:   kubeconfig.InCluster,
	}
	hc := newResolvedHelmTestConfig(newHelmTestContextStore(t, kContext))
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/oidc/helm/releases", nil,
	)
	req.Header.Set("Authorization", "Bearer alice-token")

	rec := httptest.NewRecorder()
	_, span := otel.Tracer("helm-test").Start(req.Context(), "release-route")
	called := false

	hc.helmRouteReleaseHandler(
		req.Context(),
		span,
		req,
		rec,
		"oidc",
		"/releases",
		"get-release",
		func(clientcmd.ClientConfig, http.ResponseWriter, *http.Request) {
			called = true
		},
	)
	span.End()

	assert.True(t, called)
	assert.NotEqual(t, http.StatusInternalServerError, rec.Code)
}

func TestHelmAuthenticationNormalizesProxyOwnedAuthorizationToken(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name:     "proxy",
		Cluster:  &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo: &api.AuthInfo{},
		Source:   kubeconfig.KubeConfig,
	}
	store := newHelmTestContextStore(t, kContext)
	hc := newResolvedHelmTestConfig(store)
	hc.ProxyAuthEnabled = true
	hc.ProxyAuthTokenHeader = "Authorization"

	router := mux.NewRouter()
	router.Handle(
		"/clusters/{clusterName}/helm/repositories",
		hc.requireUserAuthentication(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "Bearer proxy-token", r.Header.Get("Authorization"))
			w.WriteHeader(http.StatusNoContent)
		})),
	)

	request := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/proxy/helm/repositories",
		nil,
	)
	request.Header.Set("Authorization", "proxy-token")

	recorder := httptest.NewRecorder()

	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusNoContent, recorder.Code)
}

func TestHelmReleaseScopeWithoutRepositoriesDoesNotProvisionStore(t *testing.T) {
	baseDir := t.TempDir()
	blocked := filepath.Join(baseDir, "blocked")
	require.NoError(t, os.WriteFile(blocked, []byte("file"), 0o600))

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(blocked, "repositories.yaml")
	settings.RepositoryCache = filepath.Join(blocked, "cache")
	baseHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), settings)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodDelete,
		"https://headlamp.example.test/clusters/registered/helm/releases/uninstall",
		nil,
	)
	kContext := &kubeconfig.Context{
		Name:    "registered",
		Cluster: &api.Cluster{Server: "https://cluster.example.test"},
		Source:  kubeconfig.KubeConfig,
	}
	hc := &HeadlampConfig{}

	scoped, release, err := hc.scopeHelmReleaseHandler(
		req,
		"registered",
		kContext,
		baseHandler,
		"alice",
		false,
	)
	require.NoError(t, err)
	t.Cleanup(release)
	require.NotNil(t, scoped)
	assert.Equal(t, settings.RepositoryConfig, scoped.RepositoryConfig)

	blockedContents, err := os.ReadFile(blocked) //nolint:gosec // Test path is controlled by t.TempDir.
	require.NoError(t, err)
	assert.Equal(t, []byte("file"), blockedContents)

	_, _, err = hc.scopeHelmReleaseHandler(
		req,
		"registered",
		kContext,
		baseHandler,
		"alice",
		true,
	)
	require.Error(t, err)
}

func TestHelmScopeErrorHidesFilesystemDetails(t *testing.T) {
	hc := &HeadlampConfig{}
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	_, span := otel.Tracer("helm-test").Start(req.Context(), "scope-error")

	hc.handleHelmScopeError(
		rec,
		req.Context(),
		span,
		fmt.Errorf("opening /var/lib/headlamp/helm/users/alice/repositories.yaml: denied"),
		"failed to provision Helm repositories",
	)
	span.End()

	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.Equal(t, "failed to provision Helm repositories\n", rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "/var/lib/headlamp")
}

//nolint:funlen // Exercises every authority component and resulting store path together.
func TestHelmRepositoryAuthorityScopeIsolatesConnections(t *testing.T) {
	baseDir := t.TempDir()
	caFile := filepath.Join(baseDir, "ca.crt")
	require.NoError(t, os.WriteFile(caFile, []byte("trusted-ca"), 0o600))

	settings := cli.New()
	settings.RepositoryConfig = filepath.Join(baseDir, "repositories.yaml")
	settings.RepositoryCache = filepath.Join(baseDir, "cache")
	baseHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), settings)
	require.NoError(t, err)

	registered := &kubeconfig.Context{
		Name:      "shared",
		ClusterID: "registered",
		Cluster: &api.Cluster{
			Server:               "https://shared.example.test",
			CertificateAuthority: caFile,
		},
		Source: kubeconfig.KubeConfig,
	}
	otherCluster := registered.Copy()
	otherCluster.Name = "other"
	otherCluster.Cluster.Server = "https://other.example.test"
	dynamic := registered.Copy()
	dynamic.ClusterID = ""
	dynamic.Source = kubeconfig.DynamicCluster
	weakerTrust := registered.Copy()
	weakerTrust.Cluster.InsecureSkipTLSVerify = true

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	registeredScope, err := helmRepositoryAuthorityScope(req, "shared", registered)
	require.NoError(t, err)
	otherScope, err := helmRepositoryAuthorityScope(req, "other", otherCluster)
	require.NoError(t, err)
	dynamicScope, err := helmRepositoryAuthorityScope(req, "shared", dynamic)
	require.NoError(t, err)
	weakerScope, err := helmRepositoryAuthorityScope(req, "shared", weakerTrust)
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(caFile, []byte("different-ca"), 0o600))

	changedCAScope, err := helmRepositoryAuthorityScope(req, "shared", registered)
	require.NoError(t, err)

	assert.NotEqual(t, registeredScope, otherScope)
	assert.NotEqual(t, registeredScope, dynamicScope)
	assert.NotEqual(t, registeredScope, weakerScope)
	assert.NotEqual(t, registeredScope, changedCAScope)

	registeredHandler, err := baseHandler.ForUser("alice", false, registeredScope)
	require.NoError(t, err)
	t.Cleanup(registeredHandler.ReleaseUser)

	registeredPath := registeredHandler.RepositoryConfig

	for _, other := range []string{otherScope, dynamicScope, weakerScope, changedCAScope} {
		otherHandler, scopeErr := baseHandler.ForUser("alice", false, other)
		require.NoError(t, scopeErr)
		t.Cleanup(otherHandler.ReleaseUser)
		assert.NotEqual(t, registeredPath, otherHandler.RepositoryConfig)
	}
}

//nolint:funlen // Verifies upload, persistence, reload, and repository reuse as one lifecycle.
func TestPersistedUploadedKubeconfigKeepsHelmRepositoryScope(t *testing.T) {
	hc := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigDir: t.TempDir()},
	}}

	config := api.NewConfig()
	config.Clusters["original/cluster"] = &api.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &api.AuthInfo{Token: "token"}
	config.Contexts["original/cluster"] = &api.Context{
		Cluster:  "original/cluster",
		AuthInfo: "user",
	}
	config.CurrentContext = "original/cluster"

	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)

	uploaded, setupErrors := hc.processKubeConfig(ClusterReq{KubeConfig: &encoded})
	require.Empty(t, setupErrors)
	require.Len(t, uploaded, 1)

	persistedPath, err := hc.writeKubeConfig(encoded)
	require.NoError(t, err)

	uploaded[0].KubeConfigPath = persistedPath

	reloaded, loadErrors, err := kubeconfig.LoadContextsFromFile(
		uploaded[0].KubeConfigPath,
		kubeconfig.DynamicCluster,
	)
	require.NoError(t, err)
	require.Empty(t, loadErrors)
	require.Len(t, reloaded, 1)
	assert.Empty(t, uploaded[0].ClusterID)
	assert.NotEmpty(t, reloaded[0].ClusterID)

	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	uploadedScope, err := helmRepositoryAuthorityScope(request, uploaded[0].Name, &uploaded[0])
	require.NoError(t, err)
	reloadedScope, err := helmRepositoryAuthorityScope(request, reloaded[0].Name, &reloaded[0])
	require.NoError(t, err)
	assert.Equal(t, uploadedScope, reloadedScope)

	baseSettings := cli.New()
	baseSettings.RepositoryConfig = filepath.Join(t.TempDir(), "repositories.yaml")
	baseSettings.RepositoryCache = filepath.Join(t.TempDir(), "cache")
	baseHandler, err := helm.NewHandlerWithSettings(cache.New[interface{}](), baseSettings)
	require.NoError(t, err)

	uploadedHandler, err := baseHandler.ForUser("alice", false, uploadedScope)
	require.NoError(t, err)

	chartServer := newMockChartRepoServer(t)
	addPayload := []byte(fmt.Sprintf(`{"name":"persisted","url":%q}`, chartServer.URL))

	addRequest := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"/clusters/uploaded/helm/repositories",
		bytes.NewReader(addPayload),
	)
	addResponse := httptest.NewRecorder()
	uploadedHandler.AddRepo(addResponse, addRequest)
	require.Equal(t, http.StatusOK, addResponse.Code, addResponse.Body.String())
	uploadedHandler.ReleaseUser()

	reloadedHandler, err := baseHandler.ForUser("alice", false, reloadedScope)
	require.NoError(t, err)
	t.Cleanup(reloadedHandler.ReleaseUser)
	assert.Equal(t, uploadedHandler.RepositoryConfig, reloadedHandler.RepositoryConfig)

	listRequest := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/uploaded/helm/repositories",
		nil,
	)
	listResponse := httptest.NewRecorder()
	reloadedHandler.ListRepo(listResponse, listRequest)
	require.Equal(t, http.StatusOK, listResponse.Code)
	assert.Contains(t, listResponse.Body.String(), `"name":"persisted"`)
}

func TestHelmRepositoryTemplatesRequireTrustedConnection(t *testing.T) {
	hc := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{},
	}}

	assert.True(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source: kubeconfig.KubeConfig,
	}))
	assert.True(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source: kubeconfig.InCluster,
	}))
	assert.True(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source:         kubeconfig.DynamicCluster,
		KubeConfigPath: "/persisted/admin/config",
	}))
	assert.False(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
	}))
	assert.False(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source: kubeconfig.DynamicCluster,
	}))

	hc.UseInCluster = true
	assert.False(t, hc.helmRepositoryTemplatesTrusted(&kubeconfig.Context{
		Source:         kubeconfig.DynamicCluster,
		KubeConfigPath: "/persisted/admin/config",
	}))
}

func TestHelmRepositoryAuthorityScopeBoundsCAFiles(t *testing.T) {
	regularCA := filepath.Join(t.TempDir(), "large-ca.crt")
	require.NoError(t, os.WriteFile(regularCA, make([]byte, maxHelmScopeCAFileSize+1), 0o600))

	tests := []struct {
		name   string
		caFile string
	}{
		{name: "non-regular", caFile: t.TempDir()},
		{name: "oversized", caFile: regularCA},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kContext := &kubeconfig.Context{
				Name: "scope",
				Cluster: &api.Cluster{
					Server:               "https://cluster.example.test",
					CertificateAuthority: tc.caFile,
				},
			}
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)

			_, err := helmRepositoryAuthorityScope(req, "scope", kContext)
			require.Error(t, err)
		})
	}

	t.Run("OIDC proxy CA replaces cluster file", func(t *testing.T) {
		kContext := &kubeconfig.Context{
			Name: "scope",
			Cluster: &api.Cluster{
				Server:               "https://cluster.example.test",
				CertificateAuthority: t.TempDir(),
			},
			OidcConf: &kubeconfig.OidcConfig{
				APIProxy: &kubeconfig.APIProxySettings{URL: "https://gateway.example.test"},
			},
		}
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)

		scope, err := helmRepositoryAuthorityScope(req, "scope", kContext)
		require.NoError(t, err)
		assert.NotEmpty(t, scope)
	})
}
