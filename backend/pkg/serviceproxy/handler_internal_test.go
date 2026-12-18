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

package serviceproxy

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

//nolint:funlen // The subtests cover each trust and fallback boundary.
func TestServiceProxyRequestHandlerErrors(t *testing.T) {
	t.Run("missing auth token returns 401", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:        "c1",
			Source:      kubeconfig.InCluster,
			KubeContext: &api.Context{Cluster: "c1"},
			Cluster:     &api.Cluster{Server: "https://10.0.0.1"},
			AuthInfo:    &api.AuthInfo{TokenFile: "/tmp/sa-tok"}, //nolint:gosec // Test fixture path.
		}))

		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/serviceproxy/default/svc?request=/", nil),
			map[string]string{"clusterName": "c1", "namespace": "default", "name": "svc"},
		)
		rec := httptest.NewRecorder()
		RequestHandler(store, false, rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
	})

	t.Run("missing auth token for OIDC context returns 401", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:        "c1",
			Source:      kubeconfig.KubeConfig,
			KubeContext: &api.Context{Cluster: "c1"},
			Cluster:     &api.Cluster{Server: "https://10.0.0.1"},
			OidcConf:    &kubeconfig.OidcConfig{ClientID: "headlamp"},
		}))

		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/serviceproxy/default/svc?request=/", nil),
			map[string]string{"clusterName": "c1", "namespace": "default", "name": "svc"},
		)
		rec := httptest.NewRecorder()
		RequestHandler(store, false, rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
	})

	t.Run("invalid cluster server returns 404", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:        "c1",
			KubeContext: &api.Context{Cluster: "c1"},
			Cluster:     &api.Cluster{Server: "://bad-url"},
		}))

		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/serviceproxy/default/svc?request=/", nil),
			map[string]string{"clusterName": "c1", "namespace": "default", "name": "svc"},
		)
		req.Header.Set("Authorization", "Bearer tok")

		rec := httptest.NewRecorder()
		RequestHandler(store, false, rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})

	t.Run("resolved untrusted dynamic context returns 403", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:        "c1",
			Source:      kubeconfig.InCluster,
			KubeContext: &api.Context{Cluster: "c1"},
			Cluster:     &api.Cluster{Server: "https://trusted.example"},
		}))

		resolved := &kubeconfig.Context{
			Name:                 "c1\x00kubeconfig-owner",
			Source:               kubeconfig.DynamicCluster,
			SharedDynamicCluster: true,
			Internal:             true,
			Cluster:              &api.Cluster{Server: "https://public.example"},
		}
		req := mux.SetURLVars(
			httptest.NewRequestWithContext(
				context.Background(), http.MethodGet,
				"/serviceproxy/default/svc?request=/", nil),
			map[string]string{"clusterName": "c1", "namespace": "default", "name": "svc"},
		)

		rec := httptest.NewRecorder()
		RequestHandlerWithContext(store, resolved, false, rec, req)
		assert.Equal(t, http.StatusForbidden, rec.Code)
	})
}

// A kubeconfig context with credentials of its own, such as a client
// certificate or an exec plugin, needs no token in the request, as for the
// cluster API proxy.
func TestServiceProxyRequestHandlerUsesKubeconfigCredentials(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("hello"))
	}))
	defer upstream.Close()

	upstreamURL, err := url.Parse(upstream.URL)
	require.NoError(t, err)

	var apiAuthorization string

	// client-go sends bearer tokens only over TLS.
	fakeK8s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiAuthorization = r.Header.Get("Authorization")

		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"kind": "Service", "apiVersion": "v1",
			"metadata": {"name": "svc", "namespace": "default"},
			"spec": {"type": "ExternalName", "externalName": "127.0.0.1",
				"ports": [{"name": "http", "port": %s}]}}`, upstreamURL.Port())
	}))
	defer fakeK8s.Close()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "c1",
		Source:      kubeconfig.KubeConfig,
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: fakeK8s.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{Token: "kubeconfig-token"}, //nolint:gosec // Test fixture token.
	}))

	req := mux.SetURLVars(
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/serviceproxy/default/svc?request=/", nil),
		map[string]string{"clusterName": "c1", "namespace": "default", "name": "svc"},
	)
	rec := httptest.NewRecorder()
	RequestHandler(store, false, rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "hello", rec.Body.String())
	assert.Equal(t, "Bearer kubeconfig-token", apiAuthorization)
}
