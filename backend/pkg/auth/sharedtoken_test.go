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

package auth_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	sharedTestCluster = "linked-cluster"
	sharedTestOther   = "other-cluster"
)

// countingStore counts GetContext calls so tests can assert the middleware
// loads a context only when a token or a shared cookie makes it necessary.
type countingStore struct {
	kubeconfig.ContextStore
	calls int
}

func (s *countingStore) GetContext(name string) (*kubeconfig.Context, error) {
	s.calls++
	return s.ContextStore.GetContext(name)
}

// sharedTestKey is the shared cookie key used by the tests in this file.
var sharedTestKey = auth.SharedTokenKey(testIssuerA, testClientFoo)

// sharedCookieName uses a "~" separator: SanitizeClusterName strips it, so no
// cluster name can produce a cookie in the shared namespace.
func sharedCookieName(key string, index int) string {
	return "headlamp-auth~shared-" + key + "." + strconv.Itoa(index)
}

func ownCookieName(cluster string) string {
	return "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0"
}

func outCookieName() string {
	return auth.LogoutMarkerName(sharedTestCluster)
}

func newDynamicOIDCContext(name string) *kubeconfig.Context {
	kCtx := newOIDCContext(name, testIssuerA, testClientFoo)
	kCtx.Source = kubeconfig.DynamicCluster

	return kCtx
}

// sharedTestStore holds the kubeconfig contexts the resolver tests run against:
// two operator-configured clusters on IdP A, one on IdP B, a static-token
// cluster and client-controlled (dynamic, internal) contexts on IdP A.
func sharedTestStore(t *testing.T) kubeconfig.ContextStore {
	t.Helper()

	store := kubeconfig.NewContextStore()
	for _, kCtx := range []*kubeconfig.Context{
		newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo),
		newOIDCContext(sharedTestOther, testIssuerA, testClientFoo),
		newOIDCContext("idp-b", testIssuerB, testClientFoo),
		newNonOIDCContext("static"),
		newDynamicOIDCContext("evil-dynamic"),
		newInternalOIDCContext("evil-internal", testIssuerA, testClientFoo),
		newOIDCContextWithUnreadableCA("unreadable-ca"),
	} {
		require.NoError(t, store.AddContext(kCtx))
	}

	return store
}

// storeResolver resolves keys the way the middleware does, from the loaded
// context of the requested cluster.
func storeResolver(store kubeconfig.ContextStore) auth.SharedTokenKeyResolver {
	return func(cluster string) (string, string, bool) {
		kCtx, err := store.GetContext(cluster)
		if err != nil {
			return "", "", false
		}

		issuer, clientID, ok := auth.SharedTokenIdentity(kCtx)
		if !ok {
			return "", "", false
		}

		return auth.SharedTokenKey(issuer, clientID), auth.LogoutMarkerName(auth.LogoutMarkerID(kCtx)), true
	}
}

// sharedTestToken is opaque on purpose: the shared token is never inspected
// (access tokens may not be JWTs); the API server verifies it.
const sharedTestToken = "opaque-shared-token" //nolint:gosec // test fixture, not a credential

func sharedTestResolver(t *testing.T) auth.SharedTokenKeyResolver {
	t.Helper()

	return storeResolver(sharedTestStore(t))
}

// readShared is ReadClusterToken without the key, for tests that only care
// about the token a cluster ends up with.
func readShared(t *testing.T, r *http.Request, cluster string, resolve auth.SharedTokenKeyResolver) string {
	t.Helper()

	token, _, err := auth.ReadClusterToken(r, cluster, resolve)
	require.NoError(t, err)

	return token
}

func clusterRequest(cluster string) *http.Request {
	return httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/api", nil)
}

func findResponseCookie(t *testing.T, w *httptest.ResponseRecorder, name string) *http.Cookie {
	t.Helper()

	resp := w.Result()
	defer func() { _ = resp.Body.Close() }()

	for _, ck := range resp.Cookies() {
		if ck.Name == name {
			return ck
		}
	}

	return nil
}

func TestSharedTokenKeyIsStableAndCookieSafe(t *testing.T) {
	key := auth.SharedTokenKey(testIssuerA, testClientFoo)

	assert.Equal(t, key, auth.SharedTokenKey(testIssuerA, testClientFoo))
	assert.NotEqual(t, key, auth.SharedTokenKey(testIssuerA, testClientBar))
	assert.NotEqual(t, key, auth.SharedTokenKey(testIssuerB, testClientFoo))
	assert.Regexp(t, `^[a-f0-9]{16}$`, key)
}

func TestSharedTokenIdentityOverStore(t *testing.T) {
	resolve := sharedTestResolver(t)

	tests := []struct {
		cluster string
		wantKey string
		wantOK  bool
	}{
		{sharedTestCluster, sharedTestKey, true},
		{sharedTestOther, sharedTestKey, true},
		{"idp-b", auth.SharedTokenKey(testIssuerB, testClientFoo), true},
		{"static", "", false},
		{"evil-dynamic", "", false},  // client-controlled: never trusts a shared token
		{"evil-internal", "", false}, // per-user stateless context: never trusts a shared token
		// Eligibility is identity only; the CA file matters for login and refresh,
		// not for reading the shared token.
		{"unreadable-ca", sharedTestKey, true},
		{"missing", "", false},
	}

	for _, tc := range tests {
		t.Run(tc.cluster, func(t *testing.T) {
			key, _, ok := resolve(tc.cluster)
			assert.Equal(t, tc.wantOK, ok)
			assert.Equal(t, tc.wantKey, key)
		})
	}
}

func TestSharedCookieNamespaceCannotCollideWithClusterName(t *testing.T) {
	// A cluster literally named "shared-<key>" must keep its own cookies.
	cluster := "shared-" + sharedTestKey

	assert.NotContains(t, auth.SanitizeClusterName("a~shared-b"), "~",
		"SanitizeClusterName must strip the shared namespace separator")

	req := clusterRequest(cluster)
	req.Header.Set("Cookie", ownCookieName(cluster)+"=own-token; "+sharedCookieName(sharedTestKey, 0)+"=shared-token")

	token, err := auth.GetTokenFromCookie(req, cluster)
	require.NoError(t, err)
	assert.Equal(t, "own-token", token)

	auth.StripSharedTokenCookies(req)
	assert.Equal(t, ownCookieName(cluster)+"=own-token", req.Header.Get("Cookie"))
}

func TestGetTokenFromCookieFallsBackToSharedToken(t *testing.T) {
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), "part-one-")
	addRequestCookie(req, sharedCookieName(sharedTestKey, 1), "part-two")

	token, key, err := auth.ReadClusterToken(req, sharedTestCluster, sharedTestResolver(t))
	require.NoError(t, err)
	assert.Equal(t, "part-one-part-two", token)
	assert.Equal(t, sharedTestKey, key, "the caller learns the token came from the shared cookie")
}

func TestGetTokenFromCookieOwnCookieWinsOverSharedToken(t *testing.T) {
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, ownCookieName(sharedTestCluster), "own-token")
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)

	token, key, err := auth.ReadClusterToken(req, sharedTestCluster, sharedTestResolver(t))
	require.NoError(t, err)
	assert.Equal(t, "own-token", token)
	assert.Empty(t, key, "an own token is not reported as shared")
}

// TestReadClusterTokenNewerSharedLoginSupersedesOwnToken: an own cookie left
// from an earlier login must not hide a newer broadcast login of the same user.
func TestReadClusterTokenNewerSharedLoginSupersedesOwnToken(t *testing.T) {
	jwt := func(iss, sub string, iat int64) string {
		return makeJWTWithPayload(t, map[string]interface{}{"iss": iss, "sub": sub, "iat": iat})
	}

	own := jwt(testIssuerA, "user", 100)

	tests := []struct {
		name       string
		own        string
		shared     string
		loggedOut  bool
		wantShared bool
	}{
		{name: "newer login of the same user", own: own, shared: jwt(testIssuerA, "user", 200), wantShared: true},
		{name: "older shared token", own: own, shared: jwt(testIssuerA, "user", 50)},
		{name: "same age", own: own, shared: jwt(testIssuerA, "user", 100)},
		{name: "another user", own: own, shared: jwt(testIssuerA, "other", 200)},
		{name: "another issuer", own: own, shared: jwt(testIssuerB, "user", 200)},
		{name: "opaque shared token", own: own, shared: sharedTestToken},
		{name: "opaque own token", own: "opaque-own", shared: jwt(testIssuerA, "user", 200)},
		{name: "claims missing", own: jwt("", "", 100), shared: jwt("", "", 200)},
		{name: "logged-out cluster", own: own, shared: jwt(testIssuerA, "user", 200), loggedOut: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := clusterRequest(sharedTestCluster)
			addRequestCookie(req, ownCookieName(sharedTestCluster), tt.own)
			addRequestCookie(req, sharedCookieName(sharedTestKey, 0), tt.shared)

			if tt.loggedOut {
				addRequestCookie(req, outCookieName(), "1")
			}

			wantToken, wantKey := tt.own, ""
			if tt.wantShared {
				wantToken, wantKey = tt.shared, sharedTestKey
			}

			token, key, err := auth.ReadClusterToken(req, sharedTestCluster, sharedTestResolver(t))
			require.NoError(t, err)
			assert.Equal(t, wantToken, token)
			assert.Equal(t, wantKey, key)
		})
	}
}

// TestOIDCTokenRefreshMiddlewareHandsOffNewerSharedToken: the handlers get the
// newer shared token in Authorization even though the own cookie is still sent.
func TestOIDCTokenRefreshMiddlewareHandsOffNewerSharedToken(t *testing.T) {
	claims := map[string]interface{}{"iss": testIssuerA, "sub": "user", "iat": 100}
	own := makeJWTWithPayload(t, claims)
	claims["iat"] = 200
	shared := makeJWTWithPayload(t, claims)

	var seen *http.Request

	handler := auth.NewOIDCTokenRefreshMiddleware(auth.OIDCTokenRefreshConfig{
		KubeConfigStore:       sharedTestStore(t),
		TelemetryHandler:      &telemetry.RequestHandler{},
		OidcUseTokenBroadcast: true,
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r
	}))

	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, ownCookieName(sharedTestCluster), own)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), shared)
	handler.ServeHTTP(httptest.NewRecorder(), req)

	require.NotNil(t, seen)
	assert.Equal(t, "Bearer "+shared, seen.Header.Get("Authorization"))
	assert.True(t, auth.IsSharedTokenRequest(seen))
}

func TestGetTokenFromCookieReadsOwnCookieOnly(t *testing.T) {
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)

	token, err := auth.GetTokenFromCookie(req, sharedTestCluster)
	require.NoError(t, err)
	assert.Empty(t, token, "handlers never resolve shared tokens; the middleware does")

	token, _, err = auth.ReadClusterToken(req, sharedTestCluster, nil)
	require.NoError(t, err)
	assert.Empty(t, token)
}

// TestGetTokenFromCookieNeverServesSharedTokenToOtherClusters is the isolation
// guarantee: the shared token is used only for operator-configured clusters
// whose kubeconfig points at the issuer + client-id the key was derived from.
// A client-added (dynamic) or per-user context never gets it, even when its
// kubeconfig claims the same issuer, because that claim is client-controlled.
func TestGetTokenFromCookieNeverServesSharedTokenToOtherClusters(t *testing.T) {
	resolve := sharedTestResolver(t)

	tests := []struct {
		cluster string
		want    string
	}{
		{sharedTestCluster, sharedTestToken},
		{sharedTestOther, sharedTestToken},
		{"idp-b", ""},
		{"static", ""},
		{"evil-dynamic", ""},
		{"evil-internal", ""},
		{"unreadable-ca", sharedTestToken},
		{"unknown", ""},
	}

	for _, tc := range tests {
		t.Run(tc.cluster, func(t *testing.T) {
			req := clusterRequest(tc.cluster)
			addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)

			assert.Equal(t, tc.want, readShared(t, req, tc.cluster, resolve))
		})
	}
}

func TestGetTokenFromCookieHonoursLogoutMarker(t *testing.T) {
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, outCookieName(), "1")
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)

	resolve := sharedTestResolver(t)
	assert.Empty(t, readShared(t, req, sharedTestCluster, resolve), "a logged-out cluster must not read the shared token")

	// The marker only applies to the marked cluster.
	other := clusterRequest(sharedTestOther)
	addRequestCookie(other, outCookieName(), "1")
	addRequestCookie(other, sharedCookieName(sharedTestKey, 0), sharedTestToken)
	assert.Equal(t, sharedTestToken, readShared(t, other, sharedTestOther, resolve))

	// A private token (manual set-token) wins over the marker.
	addRequestCookie(req, ownCookieName(sharedTestCluster), "own-token")
	assert.Equal(t, "own-token", readShared(t, req, sharedTestCluster, resolve))
}

// TestGetTokenFromCookieLogoutMarkerFollowsRenamedCluster: the marker a browser
// got before a rename keeps the cluster logged out under its new name.
func TestGetTokenFromCookieLogoutMarkerFollowsRenamedCluster(t *testing.T) {
	const renamed = "renamed-cluster"

	kCtx := newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo)
	kCtx.KubeConfigPath = "/kube/config"
	kCtx.KubeConfigContextName = sharedTestCluster

	marker := auth.LogoutMarkerName(auth.LogoutMarkerID(kCtx))

	kCtx.Name = renamed

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(kCtx))

	req := clusterRequest(renamed)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)
	require.Equal(t, sharedTestToken, readShared(t, req, renamed, storeResolver(store)),
		"the cluster must read the shared token without a marker, or this proves nothing")

	addRequestCookie(req, marker, "1")
	assert.Empty(t, readShared(t, req, renamed, storeResolver(store)))
}

// TestGetTokenFromCookieNeedsALogoutMarkerName: a resolver that names no marker
// cannot show a logout, so nothing is shared.
func TestGetTokenFromCookieNeedsALogoutMarkerName(t *testing.T) {
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), sharedTestToken)

	resolve := func(string) (string, string, bool) { return sharedTestKey, "", true }
	assert.Empty(t, readShared(t, req, sharedTestCluster, resolve))
}

func TestLogoutMarkerID(t *testing.T) {
	tests := []struct {
		name string
		kCtx *kubeconfig.Context
		want string
	}{
		{
			name: "the file and the name in it, not the name the cluster was renamed to",
			kCtx: &kubeconfig.Context{Name: "renamed", KubeConfigPath: "/kube/a", KubeConfigContextName: "team/prod"},
			want: "/kube/a\x00team/prod",
		},
		{
			name: "the same name in another file is another cluster",
			kCtx: &kubeconfig.Context{Name: "team--prod", KubeConfigPath: "/kube/b", KubeConfigContextName: "team/prod"},
			want: "/kube/b\x00team/prod",
		},
		{
			name: "the context name when it does not come from a kubeconfig file",
			kCtx: &kubeconfig.Context{Name: "main"},
			want: "main",
		},
		{
			name: "nothing for a name that reads as a context in a file",
			kCtx: &kubeconfig.Context{Name: "/kube/a\x00team/prod"},
			want: "",
		},
		{
			name: "nothing without a context",
			kCtx: nil,
			want: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, auth.LogoutMarkerID(tt.kCtx))
		})
	}

	// ReadClusterToken shares nothing with a cluster whose marker has no name.
	assert.Empty(t, auth.LogoutMarkerName(""))
}

func TestSetSharedTokenCookieChunksUnderSharedPath(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/oidc-callback", nil)
	w := httptest.NewRecorder()
	token := strings.Repeat("a", 3800) + strings.Repeat("b", 1200) // two chunks, opaque

	require.NoError(t, auth.SetSharedTokenCookie(w, req, sharedTestKey, token, "/headlamp", 3600))

	first := findResponseCookie(t, w, sharedCookieName(sharedTestKey, 0))
	require.NotNil(t, first)
	assert.Equal(t, token[:3800], first.Value)
	assert.Equal(t, "/headlamp/clusters/", first.Path)
	assert.Equal(t, 3600, first.MaxAge)
	assert.True(t, first.HttpOnly)
	assert.Equal(t, http.SameSiteStrictMode, first.SameSite)

	second := findResponseCookie(t, w, sharedCookieName(sharedTestKey, 1))
	require.NotNil(t, second)
	assert.Equal(t, token[3800:], second.Value)

	// The chunk after the last one is cleared, as SetTokenCookie does.
	terminal := findResponseCookie(t, w, sharedCookieName(sharedTestKey, 2))
	require.NotNil(t, terminal)
	assert.Equal(t, -1, terminal.MaxAge)

	// Round trip: a cluster on that IdP reads the token back from the shared cookie.
	next := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/headlamp/clusters/x", nil)
	addRequestCookie(next, first.Name, first.Value)
	addRequestCookie(next, second.Name, second.Value)

	assert.Equal(t, token, readShared(t, next, sharedTestCluster, sharedTestResolver(t)),
		"an opaque shared token is promoted as is")
}

func TestSetSharedTokenCookieRejectsOversizedAndSkipsEmptyToken(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/oidc-callback", nil)

	w := httptest.NewRecorder()
	require.Error(t, auth.SetSharedTokenCookie(w, req, sharedTestKey, strings.Repeat("a", 3800*33), "", 3600))

	// Like SetTokenCookie, no token chunk is written and chunk zero is invalidated.
	for _, ck := range w.Result().Cookies() {
		assert.Empty(t, ck.Value)
		assert.Equal(t, -1, ck.MaxAge)
	}

	// An empty token is a no-op, as in SetTokenCookie: nothing stored, no error.
	w = httptest.NewRecorder()
	require.NoError(t, auth.SetSharedTokenCookie(w, req, sharedTestKey, "", "", 3600))
	assert.Empty(t, w.Result().Cookies())
}

// A context rebuilt without its provenance (Source unset) or carrying a source
// this code does not know must not be eligible: only the sources the operator
// configures are.
func TestSharedTokenIdentityRequiresAnOperatorSource(t *testing.T) {
	tests := []struct {
		name   string
		source int
		want   bool
	}{
		{"kubeconfig", kubeconfig.KubeConfig, true},
		{"in-cluster", kubeconfig.InCluster, true},
		{"cluster inventory", kubeconfig.ClusterInventory, true},
		{"dynamic cluster", kubeconfig.DynamicCluster, false},
		{"source not set", 0, false},
		{"unknown source", 1 << 10, false},
		// Sources are never combined; this only pins that a combination fails closed.
		{"combined sources", kubeconfig.KubeConfig | kubeconfig.DynamicCluster, false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			kCtx := newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo)
			kCtx.Source = tt.source

			issuer, clientID, ok := auth.SharedTokenIdentity(kCtx)

			assert.Equal(t, tt.want, ok)

			if tt.want {
				assert.Equal(t, testIssuerA, issuer)
				assert.Equal(t, testClientFoo, clientID)
			} else {
				assert.Empty(t, issuer)
				assert.Empty(t, clientID)
			}
		})
	}
}

func TestSharedTokenIdentity(t *testing.T) {
	issuer, clientID, ok := auth.SharedTokenIdentity(newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo))
	assert.True(t, ok)
	assert.Equal(t, testIssuerA, issuer)
	assert.Equal(t, testClientFoo, clientID)

	_, _, ok = auth.SharedTokenIdentity(nil)
	assert.False(t, ok)

	_, _, ok = auth.SharedTokenIdentity(newDynamicOIDCContext(sharedTestCluster))
	assert.False(t, ok)

	_, _, ok = auth.SharedTokenIdentity(newInternalOIDCContext(sharedTestCluster, testIssuerB, testClientBar))
	assert.False(t, ok)

	_, _, ok = auth.SharedTokenIdentity(newNonOIDCContext("static"))
	assert.False(t, ok)
}

func TestOIDCTokenRefreshMiddlewareHandsOffWithoutSharedCookies(t *testing.T) {
	for _, baseURL := range []string{"", "/headlamp"} {
		t.Run("base="+baseURL, func(t *testing.T) {
			store := &countingStore{ContextStore: sharedTestStore(t)}

			var seenAuth, seenCookie string

			handler := auth.NewOIDCTokenRefreshMiddleware(auth.OIDCTokenRefreshConfig{
				KubeConfigStore:       store,
				TelemetryHandler:      &telemetry.RequestHandler{},
				BaseURL:               baseURL,
				OidcUseTokenBroadcast: true,
			})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seenAuth = r.Header.Get("Authorization")
				seenCookie = r.Header.Get("Cookie")
			}))

			serve := func(path, cookie string) {
				seenAuth, seenCookie = "", ""
				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, baseURL+path, nil)
				req.Header.Set("Cookie", cookie)
				handler.ServeHTTP(httptest.NewRecorder(), req)
			}

			// No token and no shared cookie: the context is never loaded.
			serve("/clusters/unknown/api", "other=keep")
			assert.Equal(t, 0, store.calls)
			assert.Empty(t, seenAuth)
			assert.Equal(t, "other=keep", seenCookie)

			// Own cookie: not about to expire, so no context is needed, and the cookie
			// stays where the handlers read it: nothing is promoted.
			serve("/clusters/"+sharedTestCluster+"/api", ownCookieName(sharedTestCluster)+"=own")
			assert.Equal(t, 0, store.calls)
			assert.Empty(t, seenAuth)
			assert.Equal(t, ownCookieName(sharedTestCluster)+"=own", seenCookie)

			// Shared cookie: the resolver loads the context once, the token is
			// promoted and the shared cookie stripped.
			serve("/clusters/"+sharedTestCluster+"/api", "other=keep; "+sharedCookieName(sharedTestKey, 0)+"="+sharedTestToken)
			assert.Equal(t, 1, store.calls)
			assert.Equal(t, "Bearer "+sharedTestToken, seenAuth)
			assert.Equal(t, "other=keep", seenCookie)

			// Logged-out cluster: nothing promoted, shared cookie still stripped.
			serve("/clusters/"+sharedTestCluster+"/api", outCookieName()+"=1; "+sharedCookieName(sharedTestKey, 0)+"=s")
			assert.Empty(t, seenAuth)
			assert.Equal(t, outCookieName()+"=1", seenCookie)
		})
	}
}

// TestOIDCTokenRefreshMiddlewareWithoutBroadcastOnlyStrips: with the flag off
// no shared cookie is read, nothing is promoted and no cookie is set, as
// before token broadcast. The one exception is the strip: shared cookies a
// browser still holds from when the flag was on are removed before any
// handler, every other cookie is forwarded verbatim.
func TestOIDCTokenRefreshMiddlewareWithoutBroadcastOnlyStrips(t *testing.T) {
	for _, baseURL := range []string{"", "/headlamp"} {
		t.Run("base="+baseURL, func(t *testing.T) {
			store := &countingStore{ContextStore: sharedTestStore(t)}

			var seenAuth, seenCookie string

			handler := auth.NewOIDCTokenRefreshMiddleware(auth.OIDCTokenRefreshConfig{
				KubeConfigStore:  store,
				TelemetryHandler: &telemetry.RequestHandler{},
				BaseURL:          baseURL,
			})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seenAuth = r.Header.Get("Authorization")
				seenCookie = r.Header.Get("Cookie")
			}))

			cookie := "other=keep; " + sharedCookieName(sharedTestKey, 0) + "=" + sharedTestToken +
				"; " + outCookieName() + "=1"
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
				baseURL+"/clusters/"+sharedTestCluster+"/api", nil)
			req.Header.Set("Cookie", cookie)

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			assert.Empty(t, seenAuth, "no promotion without the flag")
			assert.Equal(t, "other=keep; "+outCookieName()+"=1", seenCookie,
				"residual shared cookies are stripped, everything else is forwarded untouched")
			assert.Empty(t, rr.Result().Cookies())
			assert.Equal(t, 0, store.calls, "no token means no context load, as before")
		})
	}
}

func TestRefreshAndSetToken_SharedClusterUpdatesSharedCookie(t *testing.T) {
	const oldToken = "OLD"

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		require.NoError(t, r.ParseForm())

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), oldToken)

	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret", IdpIssuerURL: srv.URL},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          sharedTestCluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		SessionTTL:       600,
		SharedTokenKey:   sharedTestKey,
	})

	shared := findResponseCookie(t, rr, sharedCookieName(sharedTestKey, 0))
	require.NotNil(t, shared, "refresh on a shared cluster must update the shared cookie")
	assert.Equal(t, "NEW", shared.Value)
	assert.Nil(t, findResponseCookie(t, rr, ownCookieName(sharedTestCluster)))
	assert.Equal(t, "Bearer NEW", req.Header.Get("Authorization"))
	assert.Equal(t, "all", rr.Header().Get("X-Headlamp-Auth-Changed"),
		"every cluster reading the shared token must re-bootstrap its WebSocket credential")

	// The session expiry slides with the shared token, as it does for an own token.
	expiry := findResponseCookie(t, rr, "headlamp-auth~shared-"+sharedTestKey+".expiry")
	require.NotNil(t, expiry)
	assert.Equal(t, shared.Path, expiry.Path)
	assert.Equal(t, 600, expiry.MaxAge)

	seconds, err := strconv.ParseInt(expiry.Value, 10, 64)
	require.NoError(t, err)
	assert.InDelta(t, time.Now().Add(600*time.Second).Unix(), seconds, 5)
}

// TestOIDCTokenRefreshMiddlewareKeepsWebSocketBearerOverExpiringSharedToken: a
// WebSocket request that brings its own bearer token in the subprotocol is
// served with it, even when the shared cookie holds a token about to expire:
// that token is neither refreshed nor put in the Authorization header, which
// would win over the subprotocol further on. The shared cookie is still
// stripped.
func TestOIDCTokenRefreshMiddlewareKeepsWebSocketBearerOverExpiringSharedToken(t *testing.T) {
	const clientID = "cid"

	refreshes := 0
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		refreshes++

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(newOIDCContext(sharedTestCluster, srv.URL, clientID)))

	expiring := makeJWTWithPayload(t, map[string]interface{}{"exp": time.Now().Add(5 * time.Second).Unix()})
	require.True(t, auth.IsTokenAboutToExpire(expiring))

	key := auth.SharedTokenKey(srv.URL, clientID)
	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + expiring: "REFRESH_OLD"}}
	seedRefreshOwner(fc, expiring, clientID, srv.URL)

	var seenAuth, seenCookie string

	handler := auth.NewOIDCTokenRefreshMiddleware(auth.OIDCTokenRefreshConfig{
		KubeConfigStore:       store,
		Cache:                 fc,
		TelemetryHandler:      &telemetry.RequestHandler{},
		OidcUseTokenBroadcast: true,
		SessionTTL:            600,
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		seenCookie = r.Header.Get("Cookie")
	}))

	serve := func(protocols string) *httptest.ResponseRecorder {
		seenAuth, seenCookie = "", ""
		req := clusterRequest(sharedTestCluster)
		req.Header.Set("Cookie", "other=keep; "+sharedCookieName(key, 0)+"="+expiring)
		req.Header.Set("Upgrade", "websocket")

		if protocols != "" {
			req.Header.Set("Sec-WebSocket-Protocol", protocols)
		}

		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, req)

		return rr
	}

	// Without a bearer of its own, the WebSocket uses the shared token, which
	// is refreshed: the setup does reach a refresh.
	serve("")
	require.Equal(t, 1, refreshes, "the setup must refresh the shared token, or this case proves nothing")
	require.Equal(t, "Bearer NEW", seenAuth)

	rr := serve("base64url.bearer.authorization.k8s.io.d3MtdG9rZW4, headlamp.multiplexer.k8s.io")

	assert.Equal(t, 1, refreshes, "the shared token must not be refreshed for a request with its own bearer")
	assert.Empty(t, seenAuth, "the subprotocol bearer must stay the request's credential")
	assert.Equal(t, "other=keep", seenCookie, "the shared cookie is still stripped")
	assert.Empty(t, rr.Result().Cookies())
}

// TestRefreshAndSetToken_SharedClusterLeavesLogoutMarkersAlone: a refresh
// whose request still carries a sibling's logout marker (it started while the
// sibling was logged out) must not set that marker again when it finishes: the
// sibling may have logged in meanwhile, which lifted it.
func TestRefreshAndSetToken_SharedClusterLeavesLogoutMarkersAlone(t *testing.T) {
	const oldToken = "OLD"

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		require.NoError(t, r.ParseForm())

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	otherOut := auth.LogoutMarkerName(sharedTestOther)

	// The request started while the sibling was logged out.
	req := clusterRequest(sharedTestCluster)
	addRequestCookie(req, sharedCookieName(sharedTestKey, 0), oldToken)
	addRequestCookie(req, otherOut, "1")

	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret", IdpIssuerURL: srv.URL},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          sharedTestCluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		SessionTTL:       600,
		SharedTokenKey:   sharedTestKey,
	})

	shared := findResponseCookie(t, rr, sharedCookieName(sharedTestKey, 0))
	require.NotNil(t, shared, "the refresh must have run, or this case proves nothing")
	assert.Equal(t, "NEW", shared.Value)

	// The sibling logs in before the refresh response reaches the browser: its
	// marker is gone, and the refresh response must not bring it back.
	for _, cookie := range rr.Result().Cookies() {
		assert.False(t, strings.HasPrefix(cookie.Name, "headlamp-auth~out-"),
			"a refresh must not set logout markers, got %s", cookie.Name)
	}
}

// TestLogoutMarkerNamesDoNotCollide: markers share one path, so clusters whose
// names sanitize to the same cookie name must still get their own marker.
func TestLogoutMarkerNamesDoNotCollide(t *testing.T) {
	long := strings.Repeat("a", 60)
	resolve := func(cluster string) (string, string, bool) {
		return sharedTestKey, auth.LogoutMarkerName(cluster), true
	}

	tests := []struct {
		name      string
		loggedOut string
		sibling   string
	}{
		{name: "dots are stripped by sanitizing", loggedOut: "prod.eu", sibling: "prodeu"},
		{name: "names cut at the sanitized length limit", loggedOut: long + "1", sibling: long + "2"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			require.Equal(t, auth.SanitizeClusterName(tt.loggedOut), auth.SanitizeClusterName(tt.sibling),
				"the names must collide once sanitized, or this case proves nothing")

			rr := httptest.NewRecorder()
			auth.MarkLoggedOut(rr, clusterRequest(tt.loggedOut), tt.loggedOut, "/headlamp")

			cookies := rr.Result().Cookies()
			require.Len(t, cookies, 1)

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/headlamp/clusters/x/api", nil)
			req.Header.Set("Cookie", cookies[0].Name+"="+cookies[0].Value+"; headlamp-auth~shared-"+sharedTestKey+".0=shared")

			token, _, err := auth.ReadClusterToken(req, tt.loggedOut, resolve)
			require.NoError(t, err)
			assert.Empty(t, token, "the logged-out cluster must not read the shared token")

			token, _, err = auth.ReadClusterToken(req, tt.sibling, resolve)
			require.NoError(t, err)
			assert.Equal(t, "shared", token, "logging out of one cluster must not log its look-alike out")
		})
	}
}

// TestMarkLoggedOutUsesSharedPathAndOutlivesTheSession: the marker is set where
// every cluster request sends it, for 400 days rather than the session TTL, as
// the shared cookie it guards slides with every refresh, and lifted from there.
func TestMarkLoggedOutUsesSharedPathAndOutlivesTheSession(t *testing.T) {
	req := clusterRequest(sharedTestCluster)

	rr := httptest.NewRecorder()
	auth.MarkLoggedOut(rr, req, sharedTestCluster, "/headlamp")

	marker := findResponseCookie(t, rr, outCookieName())
	require.NotNil(t, marker)
	assert.Equal(t, "1", marker.Value)
	assert.Equal(t, 400*24*60*60, marker.MaxAge)
	assert.Equal(t, "/headlamp/clusters/", marker.Path)

	rr = httptest.NewRecorder()
	auth.ClearLogoutMarker(rr, req, sharedTestCluster, "/headlamp")

	cleared := findResponseCookie(t, rr, outCookieName())
	require.NotNil(t, cleared)
	assert.Equal(t, -1, cleared.MaxAge)
	assert.Equal(t, "/headlamp/clusters/", cleared.Path, "lifted from the path it was set on")
}

func TestStripSharedTokenCookies(t *testing.T) {
	tests := []struct {
		name   string
		cookie string
		want   string
	}{
		{
			name: "removes shared cookies and keeps the rest",
			cookie: "headlamp-auth-main.0=own; headlamp-auth~shared-" + sharedTestKey + ".0=s0; " +
				"headlamp-auth~shared-" + sharedTestKey + ".1=s1; other=keep; " + auth.LogoutMarkerName("main") + "=1",
			want: "headlamp-auth-main.0=own; other=keep; " + auth.LogoutMarkerName("main") + "=1",
		},
		{
			name:   "drops the header when only shared cookies were sent",
			cookie: "headlamp-auth~shared-" + sharedTestKey + ".0=s0",
			want:   "",
		},
		{
			name:   "leaves the header untouched without shared cookies",
			cookie: "headlamp-auth-main.0=own;  other=keep",
			want:   "headlamp-auth-main.0=own;  other=keep",
		},
		{
			name:   "keeps quoted values and bare pairs verbatim",
			cookie: `q="b c"; bare; headlamp-auth~shared-` + sharedTestKey + `.0=s0; weird=a=b; headlamp-auth-shared-prod.0=own`,
			want:   `q="b c"; bare; weird=a=b; headlamp-auth-shared-prod.0=own`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := clusterRequest("main")
			req.Header.Set("Cookie", tc.cookie)

			auth.StripSharedTokenCookies(req)

			assert.Equal(t, tc.want, req.Header.Get("Cookie"))
		})
	}
}

// TestRefreshAndSetTokenNotifiesPrivateAndSharedScopes: a private-cookie and a
// shared-cookie request holding the same token share one refresh. Each scope
// still gets its own notification, so the private one going first does not
// keep the shared response from re-bootstrapping every sibling cluster.
//
//nolint:funlen // Drives two concurrent refreshes that join one exchange.
func TestRefreshAndSetTokenNotifiesPrivateAndSharedScopes(t *testing.T) {
	const oldToken = "OLD-MIXED"

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	var exchanges atomic.Int32

	exchangeStarted := make(chan struct{})
	releaseExchange := make(chan struct{})
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		if exchanges.Add(1) == 1 {
			close(exchangeStarted)
		}

		<-releaseExchange
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	params := auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret", IdpIssuerURL: srv.URL},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          sharedTestCluster,
		TelemetryHandler: &telemetry.RequestHandler{},
		SessionTTL:       600,
	}

	privateRR, sharedRR := httptest.NewRecorder(), httptest.NewRecorder()

	var wg sync.WaitGroup

	wg.Add(2)

	go func() {
		defer wg.Done()

		private := params
		private.Writer, private.Request = privateRR, clusterRequest(sharedTestCluster)
		auth.RefreshAndSetToken(private)
	}()

	// The private request owns the exchange before the shared one joins it.
	<-exchangeStarted

	go func() {
		defer wg.Done()

		shared := params
		shared.Writer, shared.Request = sharedRR, clusterRequest(sharedTestCluster)
		shared.SharedTokenKey = sharedTestKey
		auth.RefreshAndSetToken(shared)
	}()

	time.Sleep(25 * time.Millisecond)
	close(releaseExchange)
	wg.Wait()

	require.EqualValues(t, 1, exchanges.Load())
	assert.Equal(t, "1", privateRR.Header().Get("X-Headlamp-Auth-Changed"))
	assert.Equal(t, "all", sharedRR.Header().Get("X-Headlamp-Auth-Changed"))
}

// TestSharedTokenAllowedForOnlyTheAuthorizedIdentity: the handlers resolve the
// cluster again after the middleware. If the context is replaced in between
// (for example by a dynamic cluster upload during a refresh), the shared token
// must not follow it.
func TestSharedTokenAllowedForOnlyTheAuthorizedIdentity(t *testing.T) {
	var handed *http.Request

	handler := auth.NewOIDCTokenRefreshMiddleware(auth.OIDCTokenRefreshConfig{
		KubeConfigStore:       sharedTestStore(t),
		TelemetryHandler:      &telemetry.RequestHandler{},
		OidcUseTokenBroadcast: true,
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handed = r
	}))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/"+sharedTestCluster+"/api", nil)
	req.Header.Set("Cookie", sharedCookieName(sharedTestKey, 0)+"="+sharedTestToken)
	handler.ServeHTTP(httptest.NewRecorder(), req)

	require.NotNil(t, handed)
	require.True(t, auth.IsSharedTokenRequest(handed))

	assert.True(t, auth.SharedTokenAllowedFor(handed, newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo)))
	assert.False(t, auth.SharedTokenAllowedFor(handed,
		newDynamicOIDCContext(sharedTestCluster)), "replaced by an upload")
	assert.False(t, auth.SharedTokenAllowedFor(handed,
		newOIDCContext(sharedTestCluster, testIssuerB, testClientFoo)), "another identity")
	assert.False(t, auth.SharedTokenAllowedFor(handed, nil))

	plain := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	assert.False(t, auth.SharedTokenAllowedFor(plain, newOIDCContext(sharedTestCluster, testIssuerA, testClientFoo)))
}
