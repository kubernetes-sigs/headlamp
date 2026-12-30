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
	"encoding/hex"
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
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// dynamicOwnerReviewServer fakes the trusted cluster's SelfSubjectReview API.
// It accepts the tokens alice-token, bob-token and anonymous and answers 401
// for any other.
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

// dynamicOwnerConfig returns a shared-mode config whose only trusted context,
// "main", validates logins against reviewURL.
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

// dynamicKubeconfig returns a base64 kubeconfig with a context "shared" for an
// attacker-chosen server and an embedded token.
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

// dynamicRequest returns a request for the "shared" cluster authenticated with
// token and claiming claimedUser in X-HEADLAMP-USER-ID.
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

// dynamicKubeconfigWithToken returns dynamicKubeconfig with its embedded token
// replaced, giving a distinct connection per token.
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
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired)
	assert.Empty(t, ownerID)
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

	binding, ok := dynamicConnectionBinding(dynamic, trusted)
	require.True(t, ok)
	assert.Equal(t, caData, binding.Cluster.CertificateAuthorityData)
	assert.Empty(t, binding.Cluster.CertificateAuthority)
	assert.Empty(t, dynamic.Cluster.CertificateAuthorityData, "matching must not modify its input")
}

func TestDynamicConnectionBindingLeavesInputUnchangedOnMismatch(t *testing.T) {
	trusted := &kubeconfig.Context{
		Cluster: &api.Cluster{Server: "https://api.example", InsecureSkipTLSVerify: true},
		OidcConf: &kubeconfig.OidcConfig{APIProxy: &kubeconfig.APIProxySettings{
			URL: "https://proxy.example", SkipTLSVerify: true,
		}},
	}
	dynamic := &kubeconfig.Context{
		Cluster: &api.Cluster{
			Server:                   "https://proxy.example",
			CertificateAuthorityData: []byte("caller-ca"),
		},
	}
	before := dynamic.Cluster.DeepCopy()

	binding, ok := dynamicConnectionBinding(dynamic, trusted)
	require.False(t, ok)
	assert.Nil(t, binding)
	assert.Equal(t, before, dynamic.Cluster)
	assert.Nil(t, dynamic.TrustedDynamicAPIProxy)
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

	binding, ok := dynamicConnectionBinding(dynamic, trusted)
	require.True(t, ok)
	require.NotNil(t, binding.TrustedDynamicAPIProxy)
	assert.Nil(t, dynamic.TrustedDynamicAPIProxy, "matching must not modify its input")

	config, err := binding.RESTConfig()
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
			Name:   "shared",
			Source: kubeconfig.KubeConfig,
			Cluster: &api.Cluster{
				Server:                   "https://trusted.example",
				CertificateAuthorityData: []byte("trusted-ca-a"),
			},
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

		require.True(t, config.mayForwardRequestCredentials("auth-owner", dynamic, "shared"))
		require.Equal(t, []byte("trusted-ca-a"), dynamic.Cluster.CertificateAuthorityData)
		require.NotNil(t, dynamic.CallerDynamicCluster)
		require.Empty(t, dynamic.CallerDynamicCluster.CertificateAuthorityData)

		rotated := trusted.Copy()
		rotated.Cluster.CertificateAuthorityData = []byte("trusted-ca-b")
		replaced, err := store.ReplaceContext("shared", trusted, rotated)
		require.NoError(t, err)
		require.True(t, replaced)

		resolved := config.revalidateDynamicCredentialBinding(dynamic, "shared")
		require.True(t, resolved.ForwardRequestCredentials)
		restConfig, err := resolved.RESTConfig()
		require.NoError(t, err)
		assert.Equal(t, rotated.Cluster.CertificateAuthorityData, restConfig.CAData)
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

	addOwnerSessionCookie(request, establishOwnerSession(t, c, "alice-token"))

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

func TestSharedStatelessRequestRequiresValidatedLogin(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, EnableDynamicClusters: true,
			KubeConfigStore: kubeconfig.NewContextStore(),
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

	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())

	for _, cookie := range response.Result().Cookies() {
		assert.False(t, strings.HasPrefix(cookie.Name, "headlamp-multiplexer-owner-"),
			"no owner capability may be issued without a validated login")
	}

	keys, err := c.KubeConfigStore.GetContextKeys()
	require.NoError(t, err)
	assert.Empty(t, keys, "a rejected request must not register a stateless context")
}

func TestWebSocketKubeconfigPreservesResolvedConnectionKey(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("Authorization", "Bearer alice-token")
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())
	request.Header.Set(
		"Sec-WebSocket-Protocol",
		"base64url.headlamp.authorization.k8s.io.stale-routing-id")

	key, err := c.getContextKeyForRequest(request)
	require.NoError(t, err)
	assert.NotEqual(t, "shared", key)
	assert.Contains(t, key, "connection-")
	assert.Empty(t, request.Header.Get("Sec-WebSocket-Protocol"))

	context, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)
	assert.True(t, context.SharedDynamicCluster)
}

func TestWebSocketExplicitConnectionCapabilityPrecedesSharedCookie(t *testing.T) {
	store := kubeconfig.NewContextStore()
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, KubeConfigStore: store,
		},
	}}

	const clusterName = "shared"

	cookieCapability := "connection-" + strings.Repeat("a", 64)
	explicitCapability := "connection-" + strings.Repeat("b", 64)

	for capability, server := range map[string]string{
		cookieCapability:   "https://cookie.example",
		explicitCapability: "https://accepted.example",
	} {
		key := statelessContextKey(clusterName, capability)
		require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{
			Name:                 key,
			Source:               kubeconfig.DynamicCluster,
			SharedDynamicCluster: true,
			Internal:             true,
			Cluster:              &api.Cluster{Server: server},
		}, key, time.Minute))
	}

	cookieRecorder := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(
		cookieRecorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil),
		clusterName, cookieCapability, "", 60)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": clusterName})
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set(
		"Sec-Websocket-Protocol",
		"base64url.headlamp.connection.authorization.k8s.io."+explicitCapability)

	for _, cookie := range cookieRecorder.Result().Cookies() {
		request.AddCookie(cookie)
	}

	key, err := c.getContextKeyForRequest(request)
	require.NoError(t, err)
	require.Equal(t, statelessContextKey(clusterName, explicitCapability), key)
	selected, err := store.GetContext(key)
	require.NoError(t, err)
	assert.Equal(t, "https://accepted.example", selected.Cluster.Server)

	assertWebSocketRejectsLegacyOwnerCookie(t, c, cookieRecorder, clusterName)
}

func assertWebSocketRejectsLegacyOwnerCookie(
	t *testing.T,
	c *HeadlampConfig,
	cookieRecorder *httptest.ResponseRecorder,
	clusterName string,
) {
	t.Helper()

	legacyRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	legacyRequest = mux.SetURLVars(legacyRequest, map[string]string{"clusterName": clusterName})
	legacyRequest.Header.Set("Upgrade", "websocket")
	legacyRequest.Header.Set(
		"Sec-Websocket-Protocol",
		"base64url.headlamp.authorization.k8s.io.local-owner")

	for _, cookie := range cookieRecorder.Result().Cookies() {
		legacyRequest.AddCookie(cookie)
	}

	_, err := c.getContextKeyForRequest(legacyRequest)
	require.ErrorIs(t, err, errWebSocketConnectionCapabilityRequired)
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

	connectionID := "connection-" + strings.Repeat("b", 64)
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

func TestClusterRequestOwnerResolutionFailureDoesNotExposeUpstream(t *testing.T) {
	trusted := httptest.NewTLSServer(http.NotFoundHandler())
	reviewURL := trusted.URL
	trusted.Close()

	c := dynamicOwnerConfig(t, reviewURL)
	request := dynamicRequest(t, "alice-token", "alice")
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())
	request = mux.SetURLVars(request, map[string]string{
		"clusterName": "shared",
		"api":         "/version",
	})

	response := httptest.NewRecorder()
	clusterRequestHandler(c).ServeHTTP(response, request)

	assert.Equal(t, http.StatusServiceUnavailable, response.Code)
	assert.Equal(t, "authentication service unavailable\n", response.Body.String())
	assert.NotContains(t, response.Body.String(), reviewURL)
	assert.NotContains(t, response.Body.String(), "connection refused")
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
			DynamicClusterAllowedPorts:    "1-65535",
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
	_, err := c.handleStatelessReq(embeddedOnly, dynamicKubeconfig())
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired,
		"a kubeconfig without a validated login must not own shared state")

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
	assert.NotContains(t, resp.Body.String(), "capability.internal",
		"a kubeconfig without a validated login must not own shared state")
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
		DynamicClusterAllowances: networkpolicy.Allowances{
			Networks: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
			Ports:    []networkpolicy.PortRange{{First: 1, Last: 65535}},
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

func TestDynamicOwnerTokenRejectsAmbiguousCredentials(t *testing.T) {
	const proxyHeader = "X-Forwarded-Id-Token" // #nosec G101 -- header name, not a credential

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:      &headlampconfig.HeadlampCFG{UseInCluster: true},
		ProxyAuthEnabled: true, ProxyAuthTokenHeader: proxyHeader,
	}}

	request := func(set func(http.Header)) *http.Request {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
		set(r.Header)

		return r
	}

	token, err := dynamicOwnerToken(request(func(h http.Header) {
		h.Set(proxyHeader, "Bearer proxied")
	}), nil, c)
	require.NoError(t, err)
	assert.Equal(t, "proxied", token)

	for name, set := range map[string]func(http.Header){
		"two proxy headers": func(h http.Header) {
			h.Add(proxyHeader, "Bearer one")
			h.Add(proxyHeader, "Bearer two")
		},
		"two authorization headers": func(h http.Header) {
			h.Add("Authorization", "Bearer one")
			h.Add("Authorization", "Bearer two")
		},
	} {
		_, err := dynamicOwnerToken(request(set), nil, c)
		require.ErrorIs(t, err, errDynamicOwnerAuthentication, name)
	}

	_, err = dynamicOwnerToken(request(func(http.Header) {}), nil, c)
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired)
}

func TestOwnerReviewForbiddenCredentialIsAuthenticationFailure(t *testing.T) {
	review := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`))
	}))
	t.Cleanup(review.Close)

	_, err := dynamicOwnerConfig(t, review.URL).dynamicOwnerID(dynamicRequest(t, "restricted", ""), "shared")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)
	require.ErrorContains(t, err, "not allowed to authenticate")
}

func TestConnectionTLSIdentityTrustsOnlyOperatorCAFiles(t *testing.T) {
	caPath := filepath.Join(t.TempDir(), "ca.pem")
	require.NoError(t, os.WriteFile(caPath, []byte("operator-ca"), 0o600))

	withFile := &kubeconfig.Context{Cluster: &api.Cluster{Server: "https://api.example", CertificateAuthority: caPath}}

	_, err := connectionTLSIdentity(withFile, false)
	require.ErrorContains(t, err, "caller-supplied CA file is not trusted")

	identity, err := connectionTLSIdentity(withFile, true)
	require.NoError(t, err)
	assert.Contains(t, identity, hex.EncodeToString([]byte("operator-ca")))

	proxied := &kubeconfig.Context{
		Cluster: &api.Cluster{Server: "https://api.example"},
		OidcConf: &kubeconfig.OidcConfig{APIProxy: &kubeconfig.APIProxySettings{
			URL: "https://proxy.example", CACert: "proxy-ca",
		}},
	}
	identity, err = connectionTLSIdentity(proxied, false)
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(identity, "proxy\x00"))

	_, err = connectionTLSIdentity(nil, true)
	require.Error(t, err)

	_, err = connectionTLSIdentity(&kubeconfig.Context{}, true)
	require.Error(t, err)
}

func TestReadTrustedCARejectsMissingAndOversizedFiles(t *testing.T) {
	_, err := readTrustedCA(filepath.Join(t.TempDir(), "missing.pem"))
	require.Error(t, err)

	oversized := filepath.Join(t.TempDir(), "oversized.pem")
	require.NoError(t, os.WriteFile(oversized, make([]byte, (1<<20)+1), 0o600))

	_, err = readTrustedCA(oversized)
	require.ErrorContains(t, err, "exceeds")
}

func TestBindDynamicConnectionRejectsMismatchedTrust(t *testing.T) {
	trusted := &kubeconfig.Context{Cluster: &api.Cluster{
		Server: "https://api.example", CertificateAuthorityData: []byte("trusted-ca"),
	}}

	for name, cluster := range map[string]*api.Cluster{
		"different server":     {Server: "https://other.example"},
		"insecure transport":   {Server: "https://api.example", InsecureSkipTLSVerify: true},
		"different CA":         {Server: "https://api.example", CertificateAuthorityData: []byte("caller-ca")},
		"different TLS server": {Server: "https://api.example", TLSServerName: "spoofed.example"},
	} {
		_, ok := dynamicConnectionBinding(&kubeconfig.Context{Cluster: cluster}, trusted)
		assert.False(t, ok, name)
	}

	binding, ok := dynamicConnectionBinding(&kubeconfig.Context{Cluster: &api.Cluster{
		Server: "https://api.example", CertificateAuthorityData: []byte("trusted-ca"),
	}}, trusted)
	require.True(t, ok, "an identical explicit trust binds")
	assert.Equal(t, []byte("trusted-ca"), binding.Cluster.CertificateAuthorityData)

	_, ok = dynamicConnectionBinding(nil, trusted)
	assert.False(t, ok)
}

func TestSameTrustedBindingComparesTLSAndProxyIdentity(t *testing.T) {
	proxy := &kubeconfig.APIProxySettings{URL: "https://proxy.example", CACert: "ca"}
	base := func() *kubeconfig.Context {
		return &kubeconfig.Context{
			Cluster:                &api.Cluster{CertificateAuthorityData: []byte("ca")},
			TrustedDynamicAPIProxy: proxy.Copy(),
		}
	}

	assert.True(t, sameTrustedBinding(base(), base()))
	assert.False(t, sameTrustedBinding(nil, base()))

	for name, change := range map[string]func(*kubeconfig.Context){
		"CA":            func(c *kubeconfig.Context) { c.Cluster.CertificateAuthorityData = []byte("other") },
		"insecure":      func(c *kubeconfig.Context) { c.Cluster.InsecureSkipTLSVerify = true },
		"server name":   func(c *kubeconfig.Context) { c.Cluster.TLSServerName = "other" },
		"proxy removed": func(c *kubeconfig.Context) { c.TrustedDynamicAPIProxy = nil },
		"proxy URL":     func(c *kubeconfig.Context) { c.TrustedDynamicAPIProxy.URL = "https://other.example" },
		"proxy CA":      func(c *kubeconfig.Context) { c.TrustedDynamicAPIProxy.CACert = "other" },
	} {
		candidate := base()
		change(candidate)
		assert.False(t, sameTrustedBinding(base(), candidate), name)
	}
}

func TestBindDynamicConnectionReadsOnlyOperatorCAFiles(t *testing.T) {
	caPath := filepath.Join(t.TempDir(), "ca.pem")
	require.NoError(t, os.WriteFile(caPath, []byte("operator-ca"), 0o600))

	trusted := &kubeconfig.Context{Cluster: &api.Cluster{Server: "https://api.example", CertificateAuthority: caPath}}

	binding, ok := dynamicConnectionBinding(
		&kubeconfig.Context{Cluster: &api.Cluster{Server: "https://api.example"}}, trusted)
	require.True(t, ok)
	assert.Equal(t, []byte("operator-ca"), binding.Cluster.CertificateAuthorityData,
		"the trusted CA file is inlined into the binding")
	assert.Empty(t, binding.Cluster.CertificateAuthority)

	_, ok = dynamicConnectionBinding(&kubeconfig.Context{Cluster: &api.Cluster{
		Server: "https://api.example", CertificateAuthority: caPath,
	}}, trusted)
	assert.False(t, ok, "a caller-named CA file must not be read, even when it matches")

	missing := &kubeconfig.Context{Cluster: &api.Cluster{
		Server: "https://api.example", CertificateAuthority: filepath.Join(t.TempDir(), "missing.pem"),
	}}
	_, ok = dynamicConnectionBinding(
		&kubeconfig.Context{Cluster: &api.Cluster{Server: "https://api.example"}}, missing)
	assert.False(t, ok, "an unreadable operator CA fails closed")

	_, ok = dynamicConnectionBinding(&kubeconfig.Context{}, trusted)
	assert.False(t, ok, "a context without a cluster never binds")
}

func TestWebsocketConnectionCapabilityRequiresExactProtocol(t *testing.T) {
	const prefix = "base64url.headlamp.connection.authorization.k8s.io."

	const valid = "connection-" + "a234567890123456789012345678901234567890123456789012345678901234"

	for _, testCase := range []struct {
		name      string
		protocols string
		malformed bool
	}{
		{"valid", "v4.channel.k8s.io, " + prefix + valid, false},
		{"suffix", prefix + valid + "junk", true},
		{"short", prefix + "connection-" + strings.Repeat("a", 63), true},
		{"multiple malformed", prefix + valid + ", " + prefix + "connection-short", true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
			request.Header.Set("Sec-Websocket-Protocol", testCase.protocols)

			capability, malformed := websocketConnectionCapability(request)

			assert.Equal(t, testCase.malformed, malformed)

			if testCase.malformed {
				assert.NotEqual(t, valid, capability)
			} else {
				assert.Equal(t, valid, capability)
			}
		})
	}
}

func TestDesktopMultiplexerIgnoresBackendConnectionSentinel(t *testing.T) {
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	resolver := (&HeadlampConfig{}).multiplexerOwnerResolver(request)

	owner, err := resolver("cluster-a", "headlamp.backend.connection.k8s.io")

	require.NoError(t, err)
	assert.Empty(t, owner)
}

func TestWebSocketUpgradeHeaderCaseInsensitiveCapabilityConsumption(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	// Register a cached stateless connection owned by Alice.
	registerReq := dynamicRequest(t, "alice-token", "")
	key, err := c.handleStatelessReq(registerReq, dynamicKubeconfig())
	require.NoError(t, err)

	stored, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	t.Run("without-kubeconfig", func(t *testing.T) {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
		req.Header.Set("Upgrade", "WebSocket")
		req.Header.Set("Authorization", "Bearer alice-token")
		req.Header.Set(
			"Sec-WebSocket-Protocol",
			"base64url.headlamp.authorization.k8s.io."+stored.ConnectionID,
		)

		gotKey, err := c.getContextKeyForRequest(req)
		require.NoError(t, err)
		assert.Equal(t, key, gotKey)
		assert.Empty(t, req.Header.Get("Sec-WebSocket-Protocol"))
	})

	t.Run("with-kubeconfig", func(t *testing.T) {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
		req.Header.Set("Upgrade", "WebSocket")
		req.Header.Set("Authorization", "Bearer alice-token")
		req.Header.Set("KUBECONFIG", dynamicKubeconfig())
		req.Header.Set(
			"Sec-WebSocket-Protocol",
			"base64url.headlamp.authorization.k8s.io."+stored.ConnectionID,
		)

		gotKey, err := c.getContextKeyForRequest(req)
		require.NoError(t, err)
		assert.Equal(t, key, gotKey)
		assert.Empty(t, req.Header.Get("Sec-WebSocket-Protocol"))
	})
}

// ownerReviewSTSServer fakes an STS that exchanges alice-token for
// exchangedToken when asked for audience, and rejects any other request as
// invalid_grant. It records the audiences it was asked for.
func ownerReviewSTSServer(t *testing.T, audience, exchangedToken string) (*httptest.Server, *[]string) {
	t.Helper()

	var audiences []string

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		require.NoError(t, r.ParseForm())
		audiences = append(audiences, r.Form.Get("audience"))

		if r.Form.Get("subject_token") != "alice-token" || r.Form.Get("audience") != audience {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error": "invalid_grant"}`)

			return
		}

		_, _ = fmt.Fprintf(w, `{"access_token": %q}`, exchangedToken)
	}))
	t.Cleanup(sts.Close)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	return sts, &audiences
}

// enableOwnerReviewSTS turns on STS in c with sts as its issuer and audienceMap
// as its audience map.
func enableOwnerReviewSTS(c *HeadlampConfig, sts *httptest.Server, audienceMap string) {
	c.OidcStsEnabled = true
	c.OidcStsIssuerURL = sts.URL
	c.OidcStsClientID = "sts-client"
	c.OidcStsClientSecret = "sts-secret"
	c.OidcStsAudienceMap = audienceMap
}

// useFreshOwnerReviews gives the test an empty ownerReviews cache, so each of
// its reviews reaches the trusted cluster.
func useFreshOwnerReviews(t *testing.T) {
	t.Helper()

	previousReviews := ownerReviews
	ownerReviews = newBoundedTTLCache[ownerReviewResult](ownerReviewCacheMaxEntries)

	t.Cleanup(func() { ownerReviews = previousReviews })
}

// TestOwnerReviewExchangesTokenForTrustedContext checks that with STS, the
// SelfSubjectReview that identifies the owner of shared dynamic state sends
// the login exchanged for the trusted context's audience, as that cluster
// rejects the login itself, for owner sessions, stateless requests and
// multiplexer handshakes alike.
//
//nolint:funlen // One fake cluster and STS shared by every owner check.
func TestOwnerReviewExchangesTokenForTrustedContext(t *testing.T) {
	var reviewed []string

	review := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reviewed = append(reviewed, r.Header.Get("Authorization"))

		w.Header().Set("Content-Type", "application/json")

		if r.Header.Get("Authorization") != "Bearer alice-main-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))

			return
		}

		_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
			`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))
	}))
	t.Cleanup(review.Close)

	sts, audiences := ownerReviewSTSServer(t, "main-audience", "alice-main-token")
	c := dynamicOwnerConfig(t, review.URL)
	enableOwnerReviewSTS(c, sts, "main=main-audience")

	// The requests name a dynamic cluster, so main validates their owner.
	for name, check := range map[string]func(t *testing.T){
		"owner": func(t *testing.T) {
			ownerID, err := c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "shared")
			require.NoError(t, err)
			assert.True(t, strings.HasPrefix(ownerID, "auth-"))
		},
		"stateless request": func(t *testing.T) {
			_, err := c.handleStatelessReq(dynamicRequest(t, "alice-token", ""), dynamicKubeconfig())
			require.NoError(t, err)
		},
		"owner session": func(t *testing.T) {
			establishOwnerSession(t, c, "alice-token")
		},
		"multiplexer handshake": func(t *testing.T) {
			_, err := c.multiplexerHandshakeOwner(dynamicRequest(t, "alice-token", ""), "shared", "auth-owner", true)
			require.ErrorContains(t, err, "identify different users")
		},
	} {
		t.Run(name, func(t *testing.T) {
			useFreshOwnerReviews(t)
			auth.ResetSTSCache()

			reviewed, *audiences = nil, nil

			check(t)
			assert.Equal(t, []string{"Bearer alice-main-token"}, reviewed, "the review didn't get the exchanged login")
			assert.Equal(t, []string{"main-audience"}, *audiences)
		})
	}

	t.Run("rejected by the STS", func(t *testing.T) {
		// The STS rejecting the login is an authentication failure, as the
		// cluster rejecting it would be.
		useFreshOwnerReviews(t)

		reviewed = nil

		_, err := c.dynamicOwnerID(dynamicRequest(t, "mallory-token", ""), "shared")
		require.ErrorIs(t, err, errDynamicOwnerAuthentication)
		assert.Empty(t, reviewed, "a login the STS rejected was reviewed")
	})

	t.Run("not exchangeable", func(t *testing.T) {
		// A login that can't be exchanged, here for a cluster with no audience,
		// couldn't be checked, so it isn't an authentication failure.
		useFreshOwnerReviews(t)

		reviewed = nil
		unmapped := dynamicOwnerConfig(t, review.URL)
		enableOwnerReviewSTS(unmapped, sts, "other=other-audience")

		_, err := unmapped.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "shared")
		require.ErrorIs(t, err, errDynamicOwnerUnavailable)
		assert.Empty(t, reviewed, "a login that wasn't exchanged was reviewed")
	})
}

// TestOwnerReviewExchangesForTrustedContextsStoreName checks that the login is
// exchanged for the audience of the name the trusted context is stored, and
// routed, under, not for its kubeconfig context name, which can name another
// cluster.
func TestOwnerReviewExchangesForTrustedContextsStoreName(t *testing.T) {
	var reviewed []string

	review := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reviewed = append(reviewed, r.Header.Get("Authorization"))

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
			`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))
	}))
	t.Cleanup(review.Close)

	sts, audiences := ownerReviewSTSServer(t, "custom-audience", "alice-custom-token")
	c := dynamicOwnerConfig(t, review.URL)
	enableOwnerReviewSTS(c, sts, "main=main-audience,custom=custom-audience")

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: review.URL},
		KubeContext: &api.Context{Cluster: "main"},
		AuthInfo:    &api.AuthInfo{},
	}, "custom", 0))
	c.KubeConfigStore = store

	for _, clusterName := range []string{"custom", "shared"} {
		_, err := c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), clusterName)
		require.NoError(t, err, clusterName)
	}

	assert.Equal(t, []string{"custom-audience"}, *audiences, "the cached exchange should be reused")
	assert.Equal(t, []string{"Bearer alice-custom-token"}, reviewed, "the cached review should be reused")
}

// TestStatelessOwnerReviewExchangesButDestinationDoesNot checks that with STS,
// a shared-mode request to a dynamic cluster has its owner validated with the
// login exchanged for the trusted context, while the dynamic destination,
// which matches the trusted server, still gets the login unexchanged, as it
// would without STS.
//
//nolint:funlen // End-to-end owner review, STS and destination proxying.
func TestStatelessOwnerReviewExchangesButDestinationDoesNot(t *testing.T) {
	var reviewed, proxied []string

	apiServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			reviewed = append(reviewed, r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
				`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))

			return
		}

		proxied = append(proxied, r.Header.Get("Authorization"))
		_, _ = w.Write([]byte(`{"kind":"APIVersions","apiVersion":"v1","versions":[]}`))
	}))
	t.Cleanup(apiServer.Close)

	sts, audiences := ownerReviewSTSServer(t, "shared-audience", "alice-shared-token")

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster:                  true,
			EnableDynamicClusters:         true,
			KubeConfigStore:               kubeconfig.NewContextStore(),
			DynamicClusterAllowedNetworks: "127.0.0.0/8",
			DynamicClusterAllowedPorts:    "1-65535",
		},
		Cache:            cache.New[interface{}](),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	enableOwnerReviewSTS(c, sts, "shared=shared-audience")
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: apiServer.URL, InsecureSkipTLSVerify: true},
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		AuthInfo:    &api.AuthInfo{},
	}))

	config, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{
			"shared": {Server: apiServer.URL, InsecureSkipTLSVerify: true},
		},
		Contexts:       map[string]*api.Context{"shared": {Cluster: "shared"}},
		CurrentContext: "shared",
	})
	require.NoError(t, err)

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(config))
	req.Header.Set("Authorization", "Bearer alice-token")

	resp := httptest.NewRecorder()
	router.ServeHTTP(resp, req)
	require.Equal(t, http.StatusOK, resp.Code, resp.Body.String())

	assert.Equal(t, []string{"Bearer alice-shared-token"}, reviewed, "the owner review didn't get the exchanged login")
	assert.Equal(t, []string{"shared-audience"}, *audiences)
	assert.Equal(t, []string{"Bearer alice-token"}, proxied, "the dynamic destination didn't get the login unexchanged")
}
