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
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newSetTokenConfig(t *testing.T, disableTokenLogin bool, contexts ...*kubeconfig.Context) *HeadlampConfig {
	t.Helper()

	store := kubeconfig.NewContextStore()
	for _, c := range contexts {
		require.NoError(t, store.AddContext(c))
	}

	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:   store,
				DisableTokenLogin: disableTokenLogin,
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
}

const ssoCluster = "sso-cluster"

func oidcContext() *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:     ssoCluster,
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{},
		OidcConf: &kubeconfig.OidcConfig{IdpIssuerURL: "https://idp.example.invalid", ClientID: "test-client"},
	}
}

func postSetToken(t *testing.T, cfg *HeadlampConfig, cluster, token string) *httptest.ResponseRecorder {
	t.Helper()

	req, err := makeJSONReq(http.MethodPost, "/clusters/"+cluster+"/set-token", map[string]string{"token": token})
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	createHeadlampHandler(context.Background(), cfg).ServeHTTP(rr, req)

	return rr
}

func TestSetToken_DisableTokenLogin_AllowsClearingTokenForOIDCCluster(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, true, oidcContext())

	rr := postSetToken(t, cfg, ssoCluster, "")

	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies(), "clearing a session must still expire the auth cookie")
}

func TestSetToken_DisableTokenLogin_AllowsTokenForNonOIDCCluster(t *testing.T) {
	setupTestEnv(t)

	tokenOnly := &kubeconfig.Context{
		Name:     "token-cluster",
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{},
	}
	cfg := newSetTokenConfig(t, true, tokenOnly)

	rr := postSetToken(t, cfg, "token-cluster", "pasted-service-account-token")

	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies(), "a cluster without OIDC must keep accepting tokens")
}

func TestSetToken_TokenLoginEnabledByDefault_AllowsTokenForOIDCCluster(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, false, oidcContext())

	rr := postSetToken(t, cfg, ssoCluster, "pasted-service-account-token")

	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies(), "without the flag, token login must behave as before")
}

// A cluster that is not in the store (for example a stateless cluster built from a
// user supplied kubeconfig) is not an administrator-managed SSO cluster, so it is not blocked.
func TestSetToken_DisableTokenLogin_DoesNotBlockUnknownCluster(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, true, oidcContext())

	rr := postSetToken(t, cfg, "not-in-store", "pasted-service-account-token")

	require.Equal(t, http.StatusOK, rr.Code)
}

// The cookie name drops non [a-zA-Z0-9-_] characters and Go drops invalid bytes (such as ';')
// from the cookie path, so "sso-cluster;" would store a cookie that is sent to "sso-cluster".
func TestSetToken_DisableTokenLogin_RejectsAliasOfOIDCCluster(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, true, oidcContext())

	rr := postSetToken(t, cfg, ssoCluster+"%3B", "pasted-service-account-token")

	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies(), "an alias of an OIDC cluster must not get a token cookie")
}

func TestTokenCookieReachesAny(t *testing.T) {
	tests := []struct {
		cluster string
		want    bool
	}{
		{ssoCluster, true},
		// net/http drops ';' from the cookie path.
		{ssoCluster + ";", true},
		// A path that ends in '/' path-matches the cluster's requests.
		{ssoCluster + "/", true},
		{ssoCluster + "/;", true},
		// The name sanitizes to the same cookie name, but the path is percent-encoded, so the
		// browser never sends the cookie to the OIDC cluster.
		{ssoCluster + " ", false},
		{ssoCluster + "\u00e9", false},
		{"sso.cluster", false},
		// The same path prefix, but not up to a '/'.
		{ssoCluster + "-2", false},
		{"other", false},
	}

	for _, tt := range tests {
		t.Run(tt.cluster, func(t *testing.T) {
			require.Equal(t, tt.want, tokenCookieReachesAny(tt.cluster, []string{ssoCluster}))
		})
	}

	// An OIDC cluster whose own cookie path loses the ';' is still the same cluster.
	require.True(t, tokenCookieReachesAny(ssoCluster+";", []string{ssoCluster + ";"}))
	// "/clusters/sso-cluster" is a prefix of "/clusters/sso-cluster./", but not up to a '/'.
	require.False(t, tokenCookieReachesAny(ssoCluster, []string{ssoCluster + "."}))
	// The cookie of "sso" is sent to "sso/abc", but the backend reads "headlamp-auth-ssoabc" there.
	require.False(t, tokenCookieReachesAny("sso", []string{"sso/abc"}))
}

// "prodeu" and "prod.eu" share the cookie name "headlamp-auth-prodeu" but not its path, so
// the OIDC policy of one must not block the token login of the other.
func TestSetToken_DisableTokenLogin_AllowsTokenForClusterWithSameCookieName(t *testing.T) {
	setupTestEnv(t)

	oidc := oidcContext()
	oidc.Name = "prod.eu"
	tokenOnly := &kubeconfig.Context{
		Name:     "prodeu",
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{},
	}
	cfg := newSetTokenConfig(t, true, oidc, tokenOnly)

	rr := postSetToken(t, cfg, "prodeu", "pasted-service-account-token")
	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies())

	rr = postSetToken(t, cfg, "prod.eu", "pasted-service-account-token")
	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies())

	rr = postSetToken(t, cfg, "prod.eu%3B", "pasted-service-account-token")
	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies())
}

// Posting the token the cookie already holds re-sets the cookie: that must be refused too.
func TestSetToken_DisableTokenLogin_RejectsTokenAlreadyInCookie(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, true, oidcContext())

	req, err := makeJSONReq(http.MethodPost, "/clusters/"+ssoCluster+"/set-token",
		map[string]string{"token": "pasted-service-account-token"})
	require.NoError(t, err)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + ssoCluster + ".0", Value: "pasted-service-account-token",
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})

	rr := httptest.NewRecorder()
	createHeadlampHandler(context.Background(), cfg).ServeHTTP(rr, req)

	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies())
}

func TestSetToken_DisableTokenLogin_RejectsTokenForOIDCCluster(t *testing.T) {
	setupTestEnv(t)

	cfg := newSetTokenConfig(t, true, oidcContext())

	rr := postSetToken(t, cfg, ssoCluster, "pasted-service-account-token")

	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies(), "a rejected token must not be stored in a cookie")
}

// A kubeconfig can name the OIDC provider without Headlamp having read its settings yet.
func TestSetToken_DisableTokenLogin_RejectsTokenForOIDCAuthProvider(t *testing.T) {
	setupTestEnv(t)

	viaProvider := &kubeconfig.Context{
		Name:     "provider-cluster",
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
	}
	cfg := newSetTokenConfig(t, true, viaProvider)

	rr := postSetToken(t, cfg, "provider-cluster", "pasted-service-account-token")

	require.Equal(t, http.StatusForbidden, rr.Code)
	require.Empty(t, rr.Result().Cookies(), "a rejected token must not be stored in a cookie")
}

// AuthType() reports every auth provider as "oidc", but only the OIDC one has a sign-in to
// offer in place of the token. The others would be left with no way to log in.
func TestSetToken_DisableTokenLogin_AllowsTokenForOtherAuthProvider(t *testing.T) {
	setupTestEnv(t)

	gke := &kubeconfig.Context{
		Name:     "gke-cluster",
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "gcp"}},
	}
	require.Equal(t, "oidc", gke.AuthType(), "the cluster must look like OIDC to AuthType()")

	cfg := newSetTokenConfig(t, true, gke)

	rr := postSetToken(t, cfg, "gke-cluster", "pasted-service-account-token")

	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies(), "a cluster without OIDC must keep accepting tokens")
}

// A stateless cluster is private to one user and is stored under its name joined to the
// user ID by a separator that the cookie name drops. It must not block the token of the
// cluster that happens to have the resulting name.
func TestSetToken_DisableTokenLogin_IgnoresStatelessClusterOfAUser(t *testing.T) {
	setupTestEnv(t)

	const publicCluster = "prodalice"

	statelessKey := statelessContextKey("prod", "alice")
	require.Equal(t, publicCluster, auth.SanitizeClusterName(statelessKey), "the two names must collide")

	tokenOnly := &kubeconfig.Context{
		Name:     publicCluster,
		Cluster:  &api.Cluster{Server: "https://example.invalid"},
		AuthInfo: &api.AuthInfo{},
	}
	cfg := newSetTokenConfig(t, true, tokenOnly)
	require.NoError(t, cfg.setKeyInCache(statelessKey, *oidcContext()))

	rr := postSetToken(t, cfg, publicCluster, "pasted-service-account-token")

	require.Equal(t, http.StatusOK, rr.Code)
	require.NotEmpty(t, rr.Result().Cookies(), "a user's own cluster must not block the others")
}
