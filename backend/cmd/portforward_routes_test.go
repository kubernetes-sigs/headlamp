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
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd/api"
	clientportforward "k8s.io/client-go/tools/portforward"
	"k8s.io/streaming/pkg/httpstream"
	httpstreamspdy "k8s.io/streaming/pkg/httpstream/spdy"
)

func TestPortForwardRoutesRejectForgedCredentials(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	var authenticationCalls atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/apis/authentication.k8s.io/v1/selfsubjectreviews", r.URL.Path)
		require.Equal(t, "Bearer forged", r.Header.Get("Authorization"))
		authenticationCalls.Add(1)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	t.Cleanup(upstream.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "shared", Cluster: &api.Cluster{Server: upstream.URL},
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "oidc"}, AuthInfo: &api.AuthInfo{},
	}))

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	handler := createHeadlampHandler(t.Context(), &HeadlampConfig{
		//nolint:gosec // ProxyAuthTokenHeader names an HTTP header, not a credential.
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster: true, KubeConfigStore: store,
				KubeConfigPath: filepath.Join(t.TempDir(), "missing-kubeconfig"),
			},
			Cache:                sessions,
			ProxyAuthEnabled:     true,
			ProxyAuthTokenHeader: "X-Forwarded-Token",
		},
	})

	for _, test := range []struct{ method, path, body string }{
		{http.MethodGet, "/clusters/shared/portforward/list", ""},
		{http.MethodGet, "/clusters/shared/portforward?id=victim", ""},
		{http.MethodDelete, "/clusters/shared/portforward", `{"id":"victim","stopOrDelete":false}`},
		{http.MethodPost, "/clusters/shared/portforward", `{"pod":"p","namespace":"default","targetPort":"80"}`},
	} {
		for _, header := range []string{"Authorization", "X-Forwarded-Token"} {
			request := httptest.NewRequestWithContext(t.Context(), test.method, test.path, strings.NewReader(test.body))
			if header == "Authorization" {
				request.Header.Set(header, "Bearer forged")
			} else {
				request.Header.Set(header, "forged")
			}

			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			require.Equal(t, http.StatusUnauthorized, response.Code, test.path)
		}
	}

	require.EqualValues(t, 8, authenticationCalls.Load())
}

func newMockPortForwardClusterServer(t *testing.T, username string) *httptest.Server {
	t.Helper()

	spdyUpgrader := httpstreamspdy.NewResponseUpgrader()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(authenticationv1.SelfSubjectReview{
				TypeMeta: metav1.TypeMeta{APIVersion: "authentication.k8s.io/v1", Kind: "SelfSubjectReview"},
				Status: authenticationv1.SelfSubjectReviewStatus{
					UserInfo: authenticationv1.UserInfo{Username: username},
				},
			})
		case "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(authorizationv1.SelfSubjectAccessReview{
				TypeMeta: metav1.TypeMeta{APIVersion: "authorization.k8s.io/v1", Kind: "SelfSubjectAccessReview"},
				Status:   authorizationv1.SubjectAccessReviewStatus{Allowed: true},
			})
		case "/api/v1/namespaces/default/pods/test-pod/portforward":
			if _, err := httpstream.Handshake(
				r, w, []string{clientportforward.PortForwardProtocolV1Name},
			); err != nil {
				return
			}

			conn := spdyUpgrader.UpgradeResponse(w, r, func(stream httpstream.Stream, _ <-chan struct{}) error {
				_ = stream.Close()
				return nil
			})
			if conn != nil {
				t.Cleanup(func() { _ = conn.Close() })
				<-conn.CloseChan()
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	return server
}

func startMockPortForward(
	t *testing.T,
	handler http.Handler,
	clusterName, id, kubeconfigHeader string,
) string {
	t.Helper()

	body := `{"id":"` + id + `","pod":"test-pod","namespace":"default","targetPort":"80"}`
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/"+clusterName+"/portforward",
		bytes.NewBufferString(body),
	)
	req.Header.Set("Authorization", "Bearer test-token")

	if kubeconfigHeader != "" {
		req.Header.Set("KUBECONFIG", kubeconfigHeader)
	}

	resp := httptest.NewRecorder()
	handler.ServeHTTP(resp, req)
	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())

	var payload struct {
		ID   string `json:"id"`
		Port string `json:"port"`
	}
	require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &payload))
	require.Equal(t, id, payload.ID)
	require.NotEmpty(t, payload.Port)

	return payload.Port
}

func listMockPortForwards(
	t *testing.T,
	handler http.Handler,
	clusterName, kubeconfigHeader string,
) []map[string]interface{} {
	t.Helper()

	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/"+clusterName+"/portforward/list",
		nil,
	)
	req.Header.Set("Authorization", "Bearer test-token")

	if kubeconfigHeader != "" {
		req.Header.Set("KUBECONFIG", kubeconfigHeader)
	}

	resp := httptest.NewRecorder()
	handler.ServeHTTP(resp, req)
	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())

	var list []map[string]interface{}
	require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &list))

	return list
}

func requirePortAcceptsTCP(t *testing.T, port string) {
	t.Helper()

	var dialer net.Dialer

	conn, err := dialer.DialContext(t.Context(), "tcp", "127.0.0.1:"+port)
	require.NoError(t, err, "expected port %s to accept TCP connections", port)

	_ = conn.Close()
}

func requirePortForwardRemoved(t *testing.T, sessions cache.Cache[interface{}], port, id string) {
	t.Helper()

	var dialer net.Dialer

	require.Eventually(t, func() bool {
		conn, dialErr := dialer.DialContext(t.Context(), "tcp", "127.0.0.1:"+port)
		if dialErr == nil {
			_ = conn.Close()
			return false
		}

		items, cacheErr := sessions.GetAll(t.Context(), func(key string) bool {
			return strings.Contains(key, id) || strings.HasPrefix(key, "PORT_FORWARD_")
		})
		if cacheErr != nil {
			return false
		}

		for _, item := range items {
			raw, marshalErr := json.Marshal(item)
			if marshalErr == nil && strings.Contains(string(raw), id) {
				return false
			}
		}

		return true
	}, 3*time.Second, 25*time.Millisecond, "removed context port-forward %s must be cleaned up", id)
}

func setupMockPortForwardWatcherTest(t *testing.T) (
	kubeconfig.ContextStore,
	cache.Cache[interface{}],
	http.Handler,
	*httptest.Server,
	func(string) *kubeconfig.Context,
) {
	t.Helper()

	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	apiServer := newMockPortForwardClusterServer(t, "alice")
	store := kubeconfig.NewContextStore()
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	authCache := k8cache.NewClientsetCache()
	setupKubeConfigStoreWatcher(store, authCache, sessions)

	makeContext := func(name string) *kubeconfig.Context {
		return &kubeconfig.Context{
			Name:        name,
			Source:      kubeconfig.KubeConfig,
			Cluster:     &api.Cluster{Server: apiServer.URL},
			KubeContext: &api.Context{Cluster: name, AuthInfo: "user"},
			AuthInfo:    &api.AuthInfo{Token: "test-token"},
		}
	}

	handler := createHeadlampHandler(t.Context(), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:       store,
				KubeConfigPath:        filepath.Join(t.TempDir(), "missing-kubeconfig"),
				EnableDynamicClusters: true,
			},
			Cache: sessions,
		},
	})

	return store, sessions, handler, apiServer, makeContext
}

func statelessKubeconfigHeader(serverURL string) string {
	yaml := "apiVersion: v1\nkind: Config\nclusters:\n- name: stateless-cluster\n  cluster:\n    server: " +
		serverURL +
		"\ncontexts:\n- name: stateless-cluster\n  context:\n    cluster: stateless-cluster\n    user: alice\n" +
		"current-context: stateless-cluster\nusers:\n- name: alice\n  user:\n    token: test-token\n"

	return base64.StdEncoding.EncodeToString([]byte(yaml))
}

func TestSetupKubeConfigStoreWatcherPortForwardCleanup(t *testing.T) {
	store, sessions, handler, apiServer, makeContext := setupMockPortForwardWatcherTest(t)
	tempCtx, keptCtx, renameCtx := makeContext("temp-cluster"), makeContext("kept-cluster"), makeContext("old-name")

	require.NoError(t, store.AddContext(tempCtx))
	require.NoError(t, store.AddContext(keptCtx))
	require.NoError(t, store.AddContext(renameCtx))

	tempPort := startMockPortForward(t, handler, "temp-cluster", "pf-temp", "")
	keptPort := startMockPortForward(t, handler, "kept-cluster", "pf-kept", "")
	renamePort := startMockPortForward(t, handler, "old-name", "pf-rename", "")
	statelessHeader := statelessKubeconfigHeader(apiServer.URL)
	statelessPort := startMockPortForward(t, handler, "stateless-cluster", "pf-stateless", statelessHeader)

	t.Cleanup(func() {
		cleanupPortForwards(t, handler, [][3]string{
			{"kept-cluster", "pf-kept", ""},
			{"stateless-cluster", "pf-stateless", statelessHeader},
		})
	})

	for _, p := range []string{tempPort, keptPort, renamePort, statelessPort} {
		requirePortAcceptsTCP(t, p)
	}

	reloadedKept := makeContext("kept-cluster")
	replaced, err := store.ReplaceContext("kept-cluster", keptCtx, reloadedKept)
	require.NoError(t, err)
	require.True(t, replaced)

	updatedKept := makeContext("kept-cluster")
	replaced, err = store.ReplaceContext("kept-cluster", reloadedKept, updatedKept)
	require.NoError(t, err)
	require.True(t, replaced)

	time.Sleep(700 * time.Millisecond)
	requirePortAcceptsTCP(t, keptPort)
	require.Len(t, listMockPortForwards(t, handler, "kept-cluster", ""), 1)

	require.NoError(t, store.RemoveContext("temp-cluster"))
	requirePortForwardRemoved(t, sessions, tempPort, "pf-temp")
	require.NoError(t, store.MoveContextIfCurrent("old-name", renameCtx, makeContext("new-name")))
	requirePortForwardRemoved(t, sessions, renamePort, "pf-rename")
	requirePortAcceptsTCP(t, keptPort)
	requirePortAcceptsTCP(t, statelessPort)
	require.Len(t, listMockPortForwards(t, handler, "kept-cluster", ""), 1)
	require.Len(t, listMockPortForwards(t, handler, "stateless-cluster", statelessHeader), 1)
}

func cleanupPortForwards(t *testing.T, handler http.Handler, items [][3]string) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	for _, item := range items {
		req := httptest.NewRequestWithContext(
			ctx, http.MethodDelete, "/clusters/"+item[0]+"/portforward",
			bytes.NewBufferString(`{"id":"`+item[1]+`","stopOrDelete":false}`),
		)
		req.Header.Set("Authorization", "Bearer test-token")

		if item[2] != "" {
			req.Header.Set("KUBECONFIG", item[2])
		}

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code)
	}
}
