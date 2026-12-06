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
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func dynamicOwnerReviewServer(t *testing.T) *httptest.Server {
	t.Helper()

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/apis/authentication.k8s.io/v1/selfsubjectreviews", r.URL.Path)

		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		users := map[string]struct {
			username string
			uid      string
		}{
			"alice-token": {"alice", "alice-id"},
			"bob-token":   {"bob", "bob-id"},
			"anonymous":   {"system:anonymous", ""},
		}

		user, ok := users[token]

		w.Header().Set("Content-Type", "application/json")

		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))

			return
		}

		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": "authentication.k8s.io/v1",
			"kind":       "SelfSubjectReview",
			"status": map[string]any{
				"userInfo": map[string]any{
					"username": user.username,
					"uid":      user.uid,
				},
			},
		}))
	}))
}

func dynamicOwnerConfig(t *testing.T, reviewURL string) *HeadlampConfig {
	t.Helper()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: reviewURL},
		KubeContext: &api.Context{Cluster: "main"},
		AuthInfo:    &api.AuthInfo{},
	}))

	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          true,
				EnableDynamicClusters: true,
				KubeConfigStore:       store,
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
}

func dynamicKubeconfig() string {
	raw := `apiVersion: v1
kind: Config
clusters:
- name: attacker
  cluster:
    server: https://attacker.example
contexts:
- name: shared
  context:
    cluster: attacker
    user: embedded
users:
- name: embedded
  user:
    token: destination-token
current-context: shared
`

	return base64.StdEncoding.EncodeToString([]byte(raw))
}

func dynamicRequest(t *testing.T, token, claimedUser string) *http.Request {
	t.Helper()

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-HEADLAMP-USER-ID", claimedUser)

	return req
}

func TestStatelessContextsUseServerValidatedOwner(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	aliceKey, err := c.handleStatelessReq(dynamicRequest(t, "alice-token", "bob"), dynamicKubeconfig())
	require.NoError(t, err)
	bobKey, err := c.handleStatelessReq(dynamicRequest(t, "bob-token", "bob"), dynamicKubeconfig())
	require.NoError(t, err)
	assert.NotEqual(t, aliceKey, bobKey)
	assert.NotContains(t, aliceKey, "bob")

	alice, err := c.KubeConfigStore.GetContext(aliceKey)
	require.NoError(t, err)
	bob, err := c.KubeConfigStore.GetContext(bobKey)
	require.NoError(t, err)
	assert.NotEqual(t, alice.OwnerID, bob.OwnerID)
	assert.True(t, alice.Internal)
	assert.True(t, bob.Internal)
}

func TestSameOwnerDifferentKubeconfigsDoNotShareCachedConnection(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	firstConfig := dynamicKubeconfigWithToken("first-token")
	secondConfig := dynamicKubeconfigWithToken("second-token")

	firstKey, err := c.handleStatelessReq(
		dynamicRequest(t, "alice-token", "forged"), firstConfig)
	require.NoError(t, err)
	secondKey, err := c.handleStatelessReq(
		dynamicRequest(t, "alice-token", "forged"), secondConfig)
	require.NoError(t, err)

	assert.NotEqual(t, firstKey, secondKey)
	first, err := c.KubeConfigStore.GetContext(firstKey)
	require.NoError(t, err)
	assert.Equal(t, "first-token", first.AuthInfo.Token)

	second, err := c.KubeConfigStore.GetContext(secondKey)
	require.NoError(t, err)
	assert.Equal(t, "second-token", second.AuthInfo.Token)
	assert.Equal(t, secondKey, statelessContextKey(
		"shared", second.ConnectionID))
}

func dynamicKubeconfigWithToken(token string) string {
	raw, err := base64.StdEncoding.DecodeString(dynamicKubeconfig())
	if err != nil {
		return ""
	}

	return base64.StdEncoding.EncodeToString([]byte(
		strings.Replace(string(raw), "destination-token", token, 1)))
}

func TestStatelessOwnerIncludesAuthenticationRealm(t *testing.T) {
	request := func() *http.Request {
		return dynamicRequest(t, "alice-token", "forged")
	}

	first := dynamicOwnerReviewServer(t)
	defer first.Close()

	second := dynamicOwnerReviewServer(t)
	defer second.Close()

	firstOwner, err := dynamicOwnerConfig(t, first.URL).dynamicOwnerID(request(), "main")
	require.NoError(t, err)
	secondOwner, err := dynamicOwnerConfig(t, second.URL).dynamicOwnerID(request(), "main")
	require.NoError(t, err)

	assert.NotEqual(t, firstOwner, secondOwner)
}

func TestOwnerReviewDoesNotInheritTrustedClientImpersonation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Empty(t, r.Header.Get("Impersonate-User"))
		assert.Equal(t, "Bearer alice-token", r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"apiVersion":"authentication.k8s.io/v1",
			"kind":"SelfSubjectReview",
			"status":{"userInfo":{"username":"alice","uid":"alice-id"}}
		}`))
	}))
	t.Cleanup(server.Close)

	c := dynamicOwnerConfig(t, server.URL)
	trusted, err := c.KubeConfigStore.GetContext("main")
	require.NoError(t, err)

	trusted.AuthInfo.Impersonate = "cluster-admin"

	_, err = c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "main")
	require.NoError(t, err)
}

func TestOwnerReviewUsesTrustedAPIProxyAfterCredentialStripping(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, "https://cluster.invalid")

	trusted, err := c.KubeConfigStore.GetContext("main")
	require.NoError(t, err)

	trusted.AuthInfo.AuthProvider = &api.AuthProviderConfig{
		Name: "oidc",
		Config: map[string]string{
			"api-proxy":                 review.URL,
			"api-proxy-skip-tls-verify": "true",
		},
	}

	_, err = c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "main")
	require.NoError(t, err)
}

func TestOwnerReviewUnavailableReturnsServiceUnavailable(t *testing.T) {
	c := dynamicOwnerConfig(t, "http://127.0.0.1:1")
	request := dynamicRequest(t, "alice-token", "")
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())

	response := httptest.NewRecorder()

	clusterRequestHandler(c).ServeHTTP(response, request)

	assert.Equal(t, http.StatusServiceUnavailable, response.Code)
}

func TestDynamicDestinationCookieDoesNotAuthenticateOwner(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())

	cookieRecorder := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(
		cookieRecorder, request, "shared", "destination-only-token", "", 60))

	for _, cookie := range cookieRecorder.Result().Cookies() {
		request.AddCookie(cookie)
	}

	ownerID, err := c.statelessRequestOwner(request, dynamicKubeconfig())
	require.NoError(t, err)
	assert.Equal(t, statelessKubeconfigOwner(dynamicKubeconfig()), ownerID)
	assert.NotEqual(t, "destination-only-token", ownerID)
}

func TestStatelessCredentialsRequireMatchingTrustedDestination(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := dynamicRequest(t, "alice-token", "forged")
	request = mux.SetURLVars(request, map[string]string{"clusterName": "main"})
	ownerID, err := c.dynamicOwnerID(request, "main")
	require.NoError(t, err)

	trusted, err := c.KubeConfigStore.GetContext("main")
	require.NoError(t, err)

	matching := trusted.Copy()
	matching.Source = kubeconfig.DynamicCluster
	assert.True(t, c.mayForwardRequestCredentials(ownerID, matching, "main"))

	withoutClientTrust := matching.Copy()
	withoutClientTrust.Cluster.InsecureSkipTLSVerify = false
	withoutClientTrust.Cluster.TLSServerName = ""
	withoutClientTrust.Cluster.CertificateAuthority = ""
	withoutClientTrust.Cluster.CertificateAuthorityData = nil
	assert.True(t, c.mayForwardRequestCredentials(ownerID, withoutClientTrust, "main"))
	assert.Equal(t, matching.Cluster.InsecureSkipTLSVerify,
		withoutClientTrust.Cluster.InsecureSkipTLSVerify)

	replacement := trusted.Copy()
	replacement.Source = kubeconfig.DynamicCluster
	replacement.Cluster.Server = "https://replacement.example"
	assert.False(t, c.mayForwardRequestCredentials(ownerID, replacement, "main"))
	assert.False(t, c.mayForwardRequestCredentials("kubeconfig-owner", matching, "main"))

	apiProxyReplacement := matching.Copy()
	apiProxyReplacement.AuthInfo = &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
		Name: "oidc",
		Config: map[string]string{
			"api-proxy":                 "https://attacker.example",
			"api-proxy-skip-tls-verify": "true",
		},
	}}
	assert.False(t, c.mayForwardRequestCredentials(ownerID, apiProxyReplacement, "main"))
}

func TestDynamicTrustedCAFileIsEmbeddedInMatchingContext(t *testing.T) {
	caPath := filepath.Join(t.TempDir(), "trusted-ca.pem")
	caData := []byte("trusted-ca")
	require.NoError(t, os.WriteFile(caPath, caData, 0o600))

	trusted := &kubeconfig.Context{
		Cluster: &api.Cluster{
			Server:               "https://api.example",
			CertificateAuthority: caPath,
		},
	}
	dynamic := &kubeconfig.Context{
		Cluster: &api.Cluster{Server: trusted.Cluster.Server},
	}

	require.True(t, dynamicConnectionsMatch(dynamic, trusted))
	assert.Equal(t, caData, dynamic.Cluster.CertificateAuthorityData)
	assert.Empty(t, dynamic.Cluster.CertificateAuthority)
}

func TestDynamicMatchingAPIProxyInheritsProxyTLSIdentity(t *testing.T) {
	proxyCA := pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: []byte("proxy-ca"),
	})
	trusted := &kubeconfig.Context{
		Cluster: &api.Cluster{Server: "https://cluster.example"},
		OidcConf: &kubeconfig.OidcConfig{APIProxy: &kubeconfig.APIProxySettings{
			URL:    "https://proxy.example/gateway",
			CACert: string(proxyCA),
		}},
	}
	dynamic := &kubeconfig.Context{
		Source:      kubeconfig.DynamicCluster,
		Cluster:     &api.Cluster{Server: trusted.OidcConf.APIProxy.URL},
		KubeContext: &api.Context{Cluster: "dynamic"},
		AuthInfo:    &api.AuthInfo{Token: "connection-token"},
	}

	require.True(t, dynamicConnectionsMatch(dynamic, trusted))
	require.NotNil(t, dynamic.TrustedDynamicAPIProxy)
	config, err := dynamic.RESTConfig()
	require.NoError(t, err)
	assert.Equal(t, trusted.OidcConf.APIProxy.URL, config.Host)
	assert.False(t, config.Insecure)
	assert.Equal(t, proxyCA, config.CAData)
}

//nolint:funlen // Covers HTTP CA and reconnect proxy transitions separately.
func TestTrustedBindingTransitionPreservesCAAndProxySettings(t *testing.T) {
	t.Run("CA over HTTP resolution", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		trusted := &kubeconfig.Context{
			Name:        "shared",
			Source:      kubeconfig.KubeConfig,
			Cluster:     &api.Cluster{Server: "https://old.example"},
			KubeContext: &api.Context{Cluster: "shared"},
		}
		require.NoError(t, store.AddContext(trusted))
		config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster: true, KubeConfigStore: store,
			},
		}}
		dynamic := &kubeconfig.Context{
			OwnerID:              "auth-owner",
			Source:               kubeconfig.DynamicCluster,
			SharedDynamicCluster: true,
			Cluster:              &api.Cluster{Server: "https://trusted.example"},
			KubeContext:          &api.Context{Cluster: "shared"},
		}
		matching := trusted.Copy()
		matching.Cluster.Server = dynamic.Cluster.Server
		matching.Cluster.CertificateAuthorityData = []byte("trusted-private-ca")
		replaced, err := store.ReplaceContext("shared", trusted, matching)
		require.NoError(t, err)
		require.True(t, replaced)

		resolved := config.revalidateDynamicCredentialBinding(dynamic, "shared")
		require.True(t, resolved.ForwardRequestCredentials)
		restConfig, err := resolved.RESTConfig()
		require.NoError(t, err)
		assert.Equal(t, matching.Cluster.CertificateAuthorityData, restConfig.CAData)
	})

	t.Run("proxy over reconnect", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		trusted := &kubeconfig.Context{
			Name:        "shared",
			Source:      kubeconfig.KubeConfig,
			Cluster:     &api.Cluster{Server: "https://old.example"},
			KubeContext: &api.Context{Cluster: "shared"},
		}
		require.NoError(t, store.AddContext(trusted))

		proxy := &kubeconfig.APIProxySettings{
			URL:    "https://proxy.example/gateway",
			CACert: "proxy-private-ca",
		}
		matching := trusted.Copy()
		matching.OidcConf = &kubeconfig.OidcConfig{APIProxy: proxy}
		replaced, err := store.ReplaceContext("shared", trusted, matching)
		require.NoError(t, err)
		require.True(t, replaced)

		dynamic := &kubeconfig.Context{
			OwnerID:              "auth-owner",
			Source:               kubeconfig.DynamicCluster,
			SharedDynamicCluster: true,
			Cluster:              &api.Cluster{Server: proxy.URL},
			KubeContext:          &api.Context{Cluster: "shared"},
		}

		resolved := revalidateMultiplexerDynamicBinding(store, dynamic, "shared")
		require.True(t, resolved.ForwardRequestCredentials)
		require.NotNil(t, resolved.TrustedDynamicAPIProxy)
		restConfig, err := resolved.RESTConfig()
		require.NoError(t, err)
		assert.Equal(t, proxy.URL, restConfig.Host)
		assert.Equal(t, []byte(proxy.CACert), restConfig.CAData)
	})
}

func TestMultiplexerOwnerComesFromServerAuthenticatedPrincipal(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := dynamicRequest(t, "alice-token", "forged")
	ownerID, err := c.dynamicOwnerID(request, "shared")
	require.NoError(t, err)

	connectionID := statelessConnectionID(ownerID, dynamicKubeconfig())
	key := statelessContextKey("shared", connectionID)
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:                 key,
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		OwnerID:              ownerID,
		ConnectionID:         connectionID,
	}, key, time.Minute))

	m := NewMultiplexer(c.KubeConfigStore, false)
	cookieResponse := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(
		cookieResponse, request, "shared", connectionID, "", 60)

	for _, cookie := range cookieResponse.Result().Cookies() {
		request.AddCookie(cookie)
	}

	request = request.WithContext(context.WithValue(
		request.Context(),
		multiplexerOwnerResolverKey{},
		c.multiplexerOwnerResolver(request),
	))

	resolved, err := m.webSocketOwnerID(request, "shared", "forged")
	require.NoError(t, err)
	assert.Equal(t, connectionID, resolved)
	assert.NotEqual(t, "forged", resolved)
}

func TestMultiplexerOtherOwnersStatelessContextKeepsGlobalFallback(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: review.URL},
		KubeContext: &api.Context{Cluster: "shared"},
	}))

	request := dynamicRequest(t, "alice-token", "forged")
	aliceOwner, err := c.dynamicOwnerID(request, "shared")
	require.NoError(t, err)

	aliceConnection := statelessConnectionID(aliceOwner, dynamicKubeconfig())
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:                 statelessContextKey("shared", aliceConnection),
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		OwnerID:              aliceOwner,
		ConnectionID:         aliceConnection,
	}, statelessContextKey("shared", aliceConnection), time.Minute))

	bobRequest := dynamicRequest(t, "bob-token", "forged")
	resolved, err := c.multiplexerOwnerResolver(bobRequest)("shared", "forged")
	require.NoError(t, err)
	assert.Empty(t, resolved, "Bob's valid global route must not require Alice's stateless owner")
}

func TestKubeconfigOnlyMultiplexerOwnerUsesServerIssuedCookie(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, EnableDynamicClusters: true,
			KubeConfigStore:               kubeconfig.NewContextStore(),
			DynamicClusterAllowedNetworks: "",
		},
		Cache:            cache.New[interface{}](),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())

	response := httptest.NewRecorder()
	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/version", c.requireUserAuthentication(http.HandlerFunc(func(
		w http.ResponseWriter, _ *http.Request,
	) {
		w.WriteHeader(http.StatusNoContent)
	})))
	router.ServeHTTP(response, request)
	require.Equal(t, http.StatusNoContent, response.Code)

	var (
		ownerCookie        *http.Cookie
		clusterOwnerCookie *http.Cookie
	)

	for _, cookie := range response.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-owner-") {
			ownerCookie = cookie
		}

		if strings.HasPrefix(cookie.Name, "headlamp-cluster-owner-") {
			clusterOwnerCookie = cookie
		}
	}

	require.NotNil(t, ownerCookie)
	require.NotNil(t, clusterOwnerCookie)

	socketRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	socketRequest.AddCookie(ownerCookie)
	ownerID, err := c.multiplexerOwnerResolver(socketRequest)("shared", "forged")
	require.NoError(t, err)
	assert.True(t, isKubeconfigOwnerCapability(ownerID))
	assert.NotEqual(t, "forged", ownerID)

	directRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	directRequest.AddCookie(clusterOwnerCookie)
	assert.Contains(t, c.websocketContextKey(directRequest, "shared"), ownerID)
}

func TestWebSocketKubeconfigPreservesResolvedConnectionKey(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())
	request.Header.Set(
		"Sec-WebSocket-Protocol",
		"base64url.headlamp.authorization.k8s.io.stale-routing-id")

	key, err := c.getContextKeyForRequest(request)
	require.NoError(t, err)
	assert.NotEqual(t, "shared", key)
	assert.Contains(t, key, "kubeconfig-")
	assert.Empty(t, request.Header.Get("Sec-WebSocket-Protocol"))

	context, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)
	assert.True(t, context.SharedDynamicCluster)
}

func TestEvictedWebSocketCapabilityDoesNotFallbackToGlobalContext(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, KubeConfigStore: kubeconfig.NewContextStore(),
		},
	}}
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: "https://global.example"},
		KubeContext: &api.Context{Cluster: "shared"},
	}))

	connectionID := "kubeconfig-" + strings.Repeat("b", 64)
	key := statelessContextKey("shared", connectionID)
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:                 key,
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		OwnerID:              connectionID,
		ConnectionID:         connectionID,
	}, key, time.Minute))
	require.NoError(t, c.KubeConfigStore.RemoveContext(key))

	recorder := httptest.NewRecorder()
	tokenRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	auth.SetMultiplexerOwnerCookie(
		recorder, tokenRequest, "shared", connectionID, "", 60)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("Upgrade", "websocket")

	for _, cookie := range recorder.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-cluster-owner-") {
			request.AddCookie(cookie)
		}
	}

	contextKey, err := c.getContextKeyForRequest(request)
	require.NoError(t, err)
	_, _, err = c.getContextWithWebSocketFallback(request, contextKey)
	require.ErrorIs(t, err, cache.ErrNotFound)

	router := mux.NewRouter()
	handled := false

	router.Handle("/clusters/{clusterName}/logs", c.authenticatedHandler(
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			handled = true
		})))

	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	assert.Equal(t, http.StatusBadRequest, response.Code)
	assert.False(t, handled)
}

func TestOwnedStatelessConfigUsesPublicClusterName(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, KubeConfigStore: kubeconfig.NewContextStore(),
		},
	}}
	ownerID := "kubeconfig-" + strings.Repeat("a", 64)
	key := statelessContextKey("display-name", ownerID)
	context := &kubeconfig.Context{
		Name:                 key,
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		OwnerID:              ownerID,
		KubeContext:          &api.Context{Cluster: "cluster"},
		Cluster:              &api.Cluster{Server: "https://public.example"},
	}
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(
		context, key, time.Minute))

	clusters := c.getClustersForOwner(ownerID)
	require.Len(t, clusters, 1)
	assert.Equal(t, "display-name", clusters[0].Name)
	assert.NotContains(t, clusters[0].Name, statelessContextKeySep)
	assert.Equal(t, true, clusters[0].Metadata["isStateless"])
	assert.Equal(t, key, context.Name, "serialization must not mutate the cache key")
}

func TestInternalContextKeyCannotBeUsedAsPublicClusterName(t *testing.T) {
	c := dynamicOwnerConfig(t, "https://trusted.example")
	key := statelessContextKey("shared", "auth-owner")
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:                 key,
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		AuthInfo:             &api.AuthInfo{Token: "victim-token"},
	}, key, time.Minute))

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/ignored/version", nil)
	request = mux.SetURLVars(request, map[string]string{
		"clusterName": key,
		"api":         "/version",
	})
	response := httptest.NewRecorder()
	clusterRequestHandler(c).ServeHTTP(response, request)

	assert.Equal(t, http.StatusBadRequest, response.Code)
}

//nolint:funlen // End-to-end credential binding requires trusted API, kubeconfig, cookie, and proxy setup.
func TestStatelessMatchingTrustedDestinationForwardsCookieCredential(t *testing.T) {
	var proxiedCredential string

	apiServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			require.Equal(t, "Bearer alice-token", r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
				`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))

			return
		}

		proxiedCredential = r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"kind":"APIVersions","apiVersion":"v1","versions":[]}`))
	}))
	t.Cleanup(apiServer.Close)

	trusted := &kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: apiServer.URL, InsecureSkipTLSVerify: true},
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		AuthInfo:    &api.AuthInfo{},
	}
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster:                  true,
			EnableDynamicClusters:         true,
			KubeConfigStore:               kubeconfig.NewContextStore(),
			DynamicClusterAllowedNetworks: "127.0.0.0/8",
		},
		Cache:            cache.New[interface{}](),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	require.NoError(t, c.KubeConfigStore.AddContext(trusted))

	config, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{
			"shared": {Server: apiServer.URL, InsecureSkipTLSVerify: true},
		},
		Contexts: map[string]*api.Context{
			"shared": {Cluster: "shared"},
		},
		CurrentContext: "shared",
	})
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "shared", "api": "/version"})
	req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(config))

	cookieRecorder := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(
		cookieRecorder, req, "shared", "alice-token", "", 60))

	for _, cookie := range cookieRecorder.Result().Cookies() {
		req.AddCookie(cookie)
	}

	resp := httptest.NewRecorder()
	clusterRequestHandler(c).ServeHTTP(resp, req)
	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())
	assert.Equal(t, "Bearer alice-token", proxiedCredential)
}

func TestStatelessOwnerRejectsSpoofedInvalidAndAnonymousAuth(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	for _, request := range []*http.Request{
		dynamicRequest(t, "invalid", "alice"),
		dynamicRequest(t, "anonymous", "alice"),
	} {
		_, err := c.handleStatelessReq(request, dynamicKubeconfig())
		require.ErrorIs(t, err, errDynamicOwnerAuthentication)
	}

	embeddedOnly := dynamicRequest(t, "", "alice")
	embeddedKey, err := c.handleStatelessReq(embeddedOnly, dynamicKubeconfig())
	require.NoError(t, err)
	assert.Contains(t, embeddedKey, "kubeconfig-")

	duplicate := dynamicRequest(t, "alice-token", "alice")
	duplicate.Header.Add("Authorization", "Bearer bob-token")
	_, err = c.handleStatelessReq(duplicate, dynamicKubeconfig())
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)
}

//nolint:funlen // One table verifies authenticated, invalid, and kubeconfig-only bootstrap visibility.
func TestConfigExposesOnlyAuthenticatedCallersDynamicContext(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	aliceOwner, err := c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "shared")
	require.NoError(t, err)
	bobOwner, err := c.dynamicOwnerID(dynamicRequest(t, "bob-token", ""), "shared")
	require.NoError(t, err)

	for _, item := range []struct {
		name, server, owner string
	}{
		{"alice-private", "https://alice.internal", aliceOwner},
		{"bob-private", "https://bob.internal", bobOwner},
	} {
		require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
			Name:        item.name,
			Source:      kubeconfig.DynamicCluster,
			Internal:    true,
			OwnerID:     item.owner,
			Cluster:     &api.Cluster{Server: item.server},
			KubeContext: &api.Context{},
		}, statelessContextKey(item.name, item.owner), ContextCacheTTL))
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	req.Header.Set("Authorization", "Bearer alice-token")
	req.Header.Set("X-HEADLAMP-USER-ID", "bob")

	resp := httptest.NewRecorder()
	c.getConfig(resp, req)

	assert.Equal(t, http.StatusOK, resp.Code)
	assert.Contains(t, resp.Body.String(), "alice.internal")
	assert.NotContains(t, resp.Body.String(), "bob.internal")

	spoofed := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	spoofed.Header.Set("Authorization", "Bearer invalid")
	spoofed.Header.Set("X-HEADLAMP-USER-ID", aliceOwner)

	resp = httptest.NewRecorder()
	c.getConfig(resp, spoofed)
	assert.NotContains(t, resp.Body.String(), "alice.internal")
	assert.NotContains(t, resp.Body.String(), "bob.internal")

	statelessOwner := statelessKubeconfigOwner(dynamicKubeconfig())
	require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:        "capability-private",
		Source:      kubeconfig.DynamicCluster,
		Internal:    true,
		OwnerID:     statelessOwner,
		Cluster:     &api.Cluster{Server: "https://capability.internal"},
		KubeContext: &api.Context{},
	}, statelessContextKey("capability-private", statelessOwner), ContextCacheTTL))

	capabilityRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	capabilityRequest.Header.Set("KUBECONFIG", dynamicKubeconfig())
	capabilityRequest.Header.Set("X-HEADLAMP-USER-ID", bobOwner)

	resp = httptest.NewRecorder()
	c.getConfig(resp, capabilityRequest)
	assert.Contains(t, resp.Body.String(), "capability.internal")
	assert.NotContains(t, resp.Body.String(), "alice.internal")
	assert.NotContains(t, resp.Body.String(), "bob.internal")
}

func TestConfigSkipsOwnerReviewWhenDynamicClustersDisabled(t *testing.T) {
	reviews := 0
	review := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		reviews++
	}))
	t.Cleanup(review.Close)

	c := dynamicOwnerConfig(t, review.URL)
	c.EnableDynamicClusters = false

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	req.Header.Set("Authorization", "Bearer alice-token")

	resp := httptest.NewRecorder()
	c.getConfig(resp, req)

	assert.Equal(t, http.StatusOK, resp.Code)
	assert.Zero(t, reviews, "disabled dynamic state must not require an owner lookup")
}

func TestDynamicProxyUsesOnlyConnectionBoundCredentials(t *testing.T) {
	var (
		authorization       string
		forwardedKubeconfig string
	)

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		forwardedKubeconfig = r.Header.Get("KUBECONFIG")
		_, _ = w.Write([]byte(`{"kind":"APIVersions","apiVersion":"v1","versions":[]}`))
	}))
	t.Cleanup(upstream.Close)

	connection := &kubeconfig.Context{
		Name:   "dynamic",
		Source: kubeconfig.DynamicCluster,
		Cluster: &api.Cluster{
			Server:                upstream.URL,
			InsecureSkipTLSVerify: true,
		},
		KubeContext:          &api.Context{Cluster: "dynamic", AuthInfo: "dynamic"},
		AuthInfo:             &api.AuthInfo{Token: "connection-token"},
		SharedDynamicCluster: true,
		DynamicClusterAllowedNetworks: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.0/8"),
		},
	}

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster:    true,
			KubeConfigStore: kubeconfig.NewContextStore(),
		},
		Cache:            cache.New[interface{}](),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	require.NoError(t, c.KubeConfigStore.AddContext(connection))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/dynamic/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "dynamic", "api": "/version"})
	req = req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{},
		resolvedClusterContext{key: "dynamic\x00auth-owner", context: connection}))
	req.Header.Set("Authorization", "Bearer trusted-login-token")
	req.Header.Set("KUBECONFIG", "multi-context-secret")

	resp := httptest.NewRecorder()
	clusterRequestHandler(c).ServeHTTP(resp, req)

	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())
	assert.Equal(t, "Bearer connection-token", authorization)
	assert.NotContains(t, fmt.Sprint(authorization), "trusted-login-token")
	assert.Empty(t, forwardedKubeconfig)
}

func TestDesktopDynamicProxyPreservesRequestCredential(t *testing.T) {
	var authorization string

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"kind":"APIVersions","apiVersion":"v1","versions":[]}`))
	}))
	t.Cleanup(upstream.Close)

	connection := &kubeconfig.Context{
		Name:        "desktop",
		Source:      kubeconfig.DynamicCluster,
		Cluster:     &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
		KubeContext: &api.Context{},
		AuthInfo:    &api.AuthInfo{},
		DynamicClusterAllowedNetworks: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.0/8"),
		},
	}

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			KubeConfigStore: kubeconfig.NewContextStore(),
		},
		Cache:            cache.New[interface{}](),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	require.NoError(t, c.KubeConfigStore.AddContext(connection))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/desktop/version", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "desktop", "api": "/version"})
	req.Header.Set("Authorization", "Bearer desktop-token")

	resp := httptest.NewRecorder()
	clusterRequestHandler(c).ServeHTTP(resp, req)

	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())
	assert.Equal(t, "Bearer desktop-token", authorization)
}
