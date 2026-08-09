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

package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"math/big"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
	"k8s.io/client-go/tools/clientcmd/api"
)

type testStringer struct{ val string }

func (s testStringer) String() string { return s.val }

func TestRefreshCookieJarRetiresSupersededCurrentToken(t *testing.T) {
	const cluster = "cookie-header-bound"

	largeToken := "eyJhbGciOiJub25lIn0." + strings.Repeat("a", 4_400)
	endpoint, err := url.Parse("https://example.test/clusters/" + cluster)
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	loginRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.String(), nil)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(loginResponse, loginRequest, cluster, largeToken, "", 3600))
	jar.SetCookies(endpoint, loginResponse.Result().Cookies())

	refreshRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.String(), nil)
	for _, cookie := range jar.Cookies(endpoint) {
		refreshRequest.AddCookie(cookie)
	}

	refreshResponse := httptest.NewRecorder()
	refreshVersion := nextRefreshCookieVersion()
	require.NoError(t, setVersionedTokenCookie(
		refreshResponse,
		refreshRequest,
		cluster,
		"refreshed-"+largeToken,
		"",
		3600,
		refreshVersion,
	))
	clearOlderVersionedTokenCookies(
		refreshResponse,
		refreshRequest,
		cluster,
		"",
		refreshVersion,
	)
	jar.SetCookies(endpoint, refreshResponse.Result().Cookies())

	nextRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.String(), nil)
	for _, cookie := range jar.Cookies(endpoint) {
		nextRequest.AddCookie(cookie)
	}

	assert.Less(t, len(nextRequest.Header.Get("Cookie")), 8*1024)
	assert.NotContains(t, nextRequest.Header.Get("Cookie"), "headlamp-auth-"+cluster+".login")
}

func TestDelayedRefreshCleanupCannotDeleteNewerLogin(t *testing.T) {
	const cluster = "delayed-login"

	endpoint, err := url.Parse("https://example.test/clusters/" + cluster)
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callback := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"https://example.test/oidc-callback",
		nil,
	)

	initial := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(initial, callback, cluster, "OLD_LOGIN", "", 3600))
	jar.SetCookies(endpoint, initial.Result().Cookies())

	refreshRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.String(), nil)
	for _, cookie := range jar.Cookies(endpoint) {
		refreshRequest.AddCookie(cookie)
	}

	lateRefresh := httptest.NewRecorder()
	refreshVersion := nextRefreshCookieVersion()
	require.NoError(t, setVersionedTokenCookie(
		lateRefresh, refreshRequest, cluster, "STALE_REFRESH", "", 3600, refreshVersion,
	))
	clearOlderVersionedTokenCookies(lateRefresh, refreshRequest, cluster, "", refreshVersion)

	newLogin := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(newLogin, callback, cluster, "NEW_LOGIN", "", 3600))
	jar.SetCookies(endpoint, newLogin.Result().Cookies())
	jar.SetCookies(endpoint, lateRefresh.Result().Cookies())

	finalRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.String(), nil)
	for _, cookie := range jar.Cookies(endpoint) {
		finalRequest.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(finalRequest, cluster)
	require.NoError(t, err)
	assert.Equal(t, "NEW_LOGIN", token)
}

func TestMultiplexerCookieHistorySurvivesReorderedRefreshes(t *testing.T) {
	const cluster = "reordered-multiplexer"

	clusterURL, err := url.Parse("https://example.test/clusters/" + cluster)
	require.NoError(t, err)
	socketURL, err := url.Parse("https://example.test/wsMultiplexer")
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	requestFor := func() *http.Request {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, clusterURL.String(), nil)
		for _, cookie := range jar.Cookies(clusterURL) {
			request.AddCookie(cookie)
		}

		return request
	}
	stage := func(request *http.Request, version uint64, token string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		setMultiplexerTokenCookieChunks(
			recorder,
			request,
			cluster,
			splitToken(token),
			"",
			3600,
			version,
		)

		return recorder
	}
	deliver := func(recorder *httptest.ResponseRecorder) {
		jar.SetCookies(clusterURL, recorder.Result().Cookies())
		jar.SetCookies(socketURL, recorder.Result().Cookies())
	}

	initialRequest := requestFor()
	lateB := stage(initialRequest, 100, "B-LATE")
	firstB := stage(initialRequest, 100, "B")
	deliver(firstB)

	c := stage(requestFor(), 101, "C")
	deliver(c)
	deliver(lateB)

	socketRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, socketURL.String(), nil)
	for _, cookie := range jar.Cookies(socketURL) {
		socketRequest.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(socketRequest, cluster)
	require.NoError(t, err)
	assert.Equal(t, "C", token)

	deliver(stage(requestFor(), 102, "D"))

	for _, cookie := range jar.Cookies(socketURL) {
		assert.NotContains(t, cookie.Name, "v00000000000000000100.")
		assert.NotContains(t, cookie.Name, "v00000000000000000101.")
	}
}

func TestLoginMigrationClearsHiddenLegacySuffixes(t *testing.T) { //nolint:funlen // Covers three cookie paths.
	const cluster = "legacy-suffix-migration"

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/" + cluster)
	require.NoError(t, err)
	logoutURL, err := url.Parse("https://headlamp.example" + GetOIDCLogoutCookiePath("", cluster))
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	socketURL, err := url.Parse(
		"https://headlamp.example" + getMultiplexerCookiePath(""),
	)
	require.NoError(t, err)

	jar.SetCookies(clusterURL, []*http.Cookie{
		{
			Name: "headlamp-auth-" + cluster + ".0", Value: "OLD0", Path: clusterURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: "headlamp-auth-" + cluster + ".2", Value: "OLD2", Path: clusterURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: "headlamp-auth-" + cluster + ".1", Value: "OLD1", Path: clusterURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: "headlamp-id-token-" + cluster + ".2", Value: "OLDID2", Path: logoutURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
	})
	socketPrefix := "headlamp-multiplexer-auth-" + multiplexerCookieCluster(cluster)
	jar.SetCookies(socketURL, []*http.Cookie{
		{
			Name: socketPrefix + ".0", Value: "OLDSOCKET0", Path: socketURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: socketPrefix + ".1", Value: "OLDSOCKET1", Path: socketURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: socketPrefix + ".2", Value: "OLDSOCKET2", Path: socketURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
	})
	jar.SetCookies(logoutURL, []*http.Cookie{
		{
			Name: "headlamp-id-token-" + cluster + ".0", Value: "OLDID0", Path: logoutURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
		{
			Name: "headlamp-id-token-" + cluster + ".1", Value: "OLDID1", Path: logoutURL.Path,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		},
	})

	callbackRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	authResponse := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(authResponse, callbackRequest, cluster, "NEW", "", 3600))

	idResponse := httptest.NewRecorder()
	require.NoError(t, SetIDTokenCookie(idResponse, callbackRequest, cluster, "NEW-ID", "", 3600))
	jar.SetCookies(callbackURL, authResponse.Result().Cookies())
	jar.SetCookies(callbackURL, idResponse.Result().Cookies())

	clusterRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		clusterURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		clusterRequest.AddCookie(cookie)
	}

	migrationResponse := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		migrationResponse,
		clusterRequest,
		cluster,
		"NEWER",
		"",
		3600,
	))

	for _, cookie := range migrationResponse.Result().Cookies() {
		if cookie.MaxAge > 0 &&
			strings.HasPrefix(cookie.Name, multiplexerResetCookieName(cluster)+".v") {
			assert.GreaterOrEqual(t, cookie.MaxAge, int(loginCutoffRetention/time.Second))
		}
	}

	jar.SetCookies(clusterURL, migrationResponse.Result().Cookies())

	bootstrapRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"https://headlamp.example/clusters/"+cluster+"/multiplexer-auth",
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		bootstrapRequest.AddCookie(cookie)
	}

	setRequestSessionExpiry(bootstrapRequest, time.Now().Add(time.Hour))

	bootstrapResponse := httptest.NewRecorder()
	require.NoError(t, SetMultiplexerTokenCookie(
		bootstrapResponse,
		bootstrapRequest,
		cluster,
		"NEWER",
		"",
		3600,
	))
	jar.SetCookies(socketURL, bootstrapResponse.Result().Cookies())

	logoutRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		logoutURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(logoutURL) {
		logoutRequest.AddCookie(cookie)
	}

	clearResponse := httptest.NewRecorder()
	ClearIDTokenCookie(clearResponse, logoutRequest, cluster, "")
	jar.SetCookies(logoutURL, clearResponse.Result().Cookies())

	for _, cookie := range jar.Cookies(clusterURL) {
		assert.NotRegexp(t, `^headlamp-auth-`+cluster+`\.[0-9]+$`, cookie.Name)
	}

	for _, cookie := range jar.Cookies(logoutURL) {
		assert.NotEqual(t, "headlamp-id-token-"+cluster+".0", cookie.Name)
	}

	resetFound := false

	for _, cookie := range jar.Cookies(socketURL) {
		assert.NotRegexp(t, `^`+socketPrefix+`\.[0-9]+$`, cookie.Name)

		if strings.HasPrefix(cookie.Name, multiplexerResetCookieName(cluster)+".v") {
			resetFound = true
		}
	}

	assert.True(t, resetFound)
}

func TestLoginCookieResponseFitsProxyHeaderBudget(t *testing.T) {
	const cluster = "proxy-header-budget"

	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	response := httptest.NewRecorder()
	token := strings.Repeat("t", 2_000)
	idToken := strings.Repeat("i", 2_000)

	require.NoError(t, SetTokenCookie(response, request, cluster, token, "", 3600))
	require.NoError(t, SetIDTokenCookie(response, request, cluster, idToken, "", 3600))

	firstHeaderSize := 0
	for _, value := range response.Header().Values("Set-Cookie") {
		firstHeaderSize += len("Set-Cookie: ") + len(value) + len("\r\n")
	}

	require.LessOrEqual(t, firstHeaderSize, 8*1024-128)

	jar.SetCookies(callbackURL, response.Result().Cookies())

	secondRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(callbackURL) {
		secondRequest.AddCookie(cookie)
	}

	secondResponse := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(secondResponse, secondRequest, cluster, token, "", 3600))
	require.NoError(t, SetIDTokenCookie(secondResponse, secondRequest, cluster, idToken, "", 3600))

	headerSize := 0
	for _, value := range secondResponse.Header().Values("Set-Cookie") {
		headerSize += len("Set-Cookie: ") + len(value) + len("\r\n")
	}

	assert.LessOrEqual(
		t,
		headerSize,
		8*1024,
		"second OIDC callback headers are %d bytes",
		headerSize,
	)
}

func TestLoginCutoffCleanupScopesRegistryBeforeCap(t *testing.T) {
	const (
		cluster = "scoped-cutoff"
		cutoff  = uint64(41)
	)

	markerName := "headlamp-login-auth-" + EncodeClusterForURL(cluster)
	registryPrefix, ok := loginMarkerRegistryPrefix(markerName)
	require.True(t, ok)

	entries := []loginMarkerRegistryEntry{{
		Name:    markerName,
		Family:  "l",
		Version: cutoff + 1,
		Chunks:  1,
		Cutoff:  cutoff,
	}}
	for index := 1; index <= maxLoginMarkerRegistryEntries; index++ {
		entries = append(entries, loginMarkerRegistryEntry{
			Name:    "headlamp-login-auth-" + EncodeClusterForURL(fmt.Sprintf("other-%d", index)),
			Family:  "l",
			Version: cutoff + uint64(index) + 1,
			Chunks:  1,
			Cutoff:  cutoff + uint64(index),
		})
	}

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/oidc-callback", nil)
	request.AddCookie(&http.Cookie{
		Name:     registryPrefix + "00000000000000000042",
		Value:    encodeLoginMarkerRegistry(entries),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})

	response := httptest.NewRecorder()
	clearSupersededMarkerResetCookies(
		response,
		request,
		markerName,
		refreshResetCookieName(cluster),
		GetCookiePath("", cluster),
		100,
	)

	found := false

	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == fmt.Sprintf("%s.v%020d", refreshResetCookieName(cluster), cutoff) {
			found = true

			break
		}
	}

	assert.True(t, found, "target cutoff was displaced before registry filtering")
}

//nolint:funlen // Exercises the complete staged refresh output.
func TestRefreshCookieResponseFitsProxyHeaderBudget(t *testing.T) {
	const cluster = "refresh-header-budget"

	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse(
		"https://headlamp.example" + GetCookiePath("", cluster) + "/api",
	)
	require.NoError(t, err)
	socketURL, err := url.Parse("https://headlamp.example/wsMultiplexer")
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	loginRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		loginResponse,
		loginRequest,
		cluster,
		strings.Repeat("t", 2_000),
		"",
		3600,
	))
	require.NoError(t, SetIDTokenCookie(
		loginResponse,
		loginRequest,
		cluster,
		strings.Repeat("i", 2_000),
		"",
		3600,
	))
	jar.SetCookies(callbackURL, loginResponse.Result().Cookies())

	refreshRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		clusterURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		refreshRequest.AddCookie(cookie)
	}

	setRequestSessionExpiry(refreshRequest, time.Now().Add(time.Hour))

	version := requestRefreshCookieEpoch(refreshRequest, cluster) + 1
	refreshResponse := httptest.NewRecorder()
	require.NoError(t, SetMultiplexerTokenCookie(
		refreshResponse,
		refreshRequest,
		cluster,
		"BOOTSTRAP",
		"",
		3600,
	))

	delivery := &cookieDelivery{
		cookieRequest:   refreshRequest,
		cookieVersion:   version,
		registryVersion: version,
	}
	params := RefreshAndSetTokenParams{
		OIDCUseAccessToken: true,
		Cluster:            cluster,
		SessionTTL:         3600,
		Request:            refreshRequest,
		Writer:             refreshResponse,
		TelemetryHandler:   &telemetry.RequestHandler{},
	}
	refreshed := (&oauth2.Token{
		AccessToken: strings.Repeat("n", 2_000),
		Expiry:      time.Now().Add(time.Hour),
	}).WithExtra(map[string]any{
		"id_token": strings.Repeat("r", 2_000),
	})

	require.NoError(t, stageRefreshCookies(
		params,
		refreshed,
		refreshed.AccessToken,
		delivery,
	)())

	headerSize := 0
	for _, value := range refreshResponse.Header().Values("Set-Cookie") {
		headerSize += len("Set-Cookie: ") + len(value) + len("\r\n")
	}

	assert.LessOrEqual(
		t,
		headerSize,
		8*1024-128,
		"combined refresh headers are %d bytes",
		headerSize,
	)

	jar.SetCookies(socketURL, refreshResponse.Result().Cookies())
	socketRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		socketURL.String(),
		nil,
	)
	activeFamilies := 0
	resetFamilies := 0
	dataPrefix := "headlamp-multiplexer-auth-" + multiplexerCookieCluster(cluster)

	for _, cookie := range jar.Cookies(socketURL) {
		socketRequest.AddCookie(cookie)

		if strings.HasPrefix(cookie.Name, dataPrefix+".") {
			activeFamilies++
		}

		if strings.HasPrefix(cookie.Name, multiplexerResetCookieName(cluster)+".v") {
			resetFamilies++
		}
	}

	assert.Equal(t, 1, activeFamilies)
	assert.Equal(t, 1, resetFamilies)

	socketToken, err := GetTokenFromCookie(socketRequest, cluster)
	require.NoError(t, err)
	assert.Equal(t, refreshed.AccessToken, socketToken)
}

func TestJMESPathHelpers(t *testing.T) {
	t.Run("compileJMESPaths handles empty, invalid, and valid expressions", func(t *testing.T) {
		assert.Empty(t, compileJMESPaths("   "))

		paths := compileJMESPaths("user.name, , invalid[expr, email")
		assert.Len(t, paths, 2)
	})

	t.Run("stringValueFromJMESPaths handles all value types", func(t *testing.T) {
		paths := compileJMESPaths("missing, str, stringer, flt, i64, obj")

		assert.Equal(t, "alice", stringValueFromJMESPaths(map[string]interface{}{"str": "alice"}, paths))
		assert.Equal(t, "bob", stringValueFromJMESPaths(map[string]interface{}{"stringer": testStringer{"bob"}}, paths))
		assert.Equal(t, "42", stringValueFromJMESPaths(map[string]interface{}{"flt": float64(42)}, paths))
		assert.Equal(t, "7", stringValueFromJMESPaths(map[string]interface{}{"i64": int64(7)}, paths))
		assert.Equal(t, `{"k":"v"}`, stringValueFromJMESPaths(
			map[string]interface{}{"obj": map[string]interface{}{"k": "v"}},
			paths,
		))
		assert.Equal(t, "", stringValueFromJMESPaths(map[string]interface{}{}, paths))
	})

	t.Run("stringSliceFromJMESPaths handles all slice types", func(t *testing.T) {
		paths := compileJMESPaths("missing, iface, strs, single")

		res1 := stringSliceFromJMESPaths(map[string]interface{}{
			"iface": []interface{}{"a", float64(1), int64(2), map[string]string{"x": "y"}},
		}, paths)
		assert.Equal(t, []string{"a", "1", "2", `{"x":"y"}`}, res1)

		res2 := stringSliceFromJMESPaths(map[string]interface{}{"strs": []string{"g1", "g2"}}, paths)
		assert.Equal(t, []string{"g1", "g2"}, res2)

		res3 := stringSliceFromJMESPaths(map[string]interface{}{"single": "solo-group"}, paths)
		assert.Equal(t, []string{"solo-group"}, res3)

		assert.Empty(t, stringSliceFromJMESPaths(map[string]interface{}{}, paths))
	})
}

func TestRefreshedTokenHelpers(t *testing.T) {
	t.Run("refreshedTokenString extracts access_token or id_token", func(t *testing.T) {
		tok := (&oauth2.Token{AccessToken: "acc-1"}).WithExtra(map[string]interface{}{"id_token": "id-1"})

		gotAcc, err := refreshedTokenString(tok, true)
		require.NoError(t, err)
		assert.Equal(t, "acc-1", gotAcc)

		gotID, err := refreshedTokenString(tok, false)
		require.NoError(t, err)
		assert.Equal(t, "id-1", gotID)

		_, err = refreshedTokenString(&oauth2.Token{}, true)
		require.Error(t, err)

		_, err = refreshedTokenString(&oauth2.Token{}, false)
		require.Error(t, err)
	})

	t.Run("setRefreshedIDTokenCookie sets cookie when id_token present or fallback", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
		rec := httptest.NewRecorder()

		setRefreshedIDTokenCookie(RefreshAndSetTokenParams{
			Writer:     rec,
			Request:    req,
			Cluster:    "c1",
			BaseURL:    "/headlamp",
			SessionTTL: 600,
		}, &oauth2.Token{}, "fallback-id-token", 1, 0)

		cookies := rec.Result().Cookies()
		require.NotEmpty(t, cookies)
	})
}

func TestCookieAndCacheEdgeCases(t *testing.T) {
	t.Run("DecodeClusterFromURL validates base64, non-empty, and utf8", func(t *testing.T) {
		got, err := DecodeClusterFromURL(EncodeClusterForURL("my-cluster"))
		require.NoError(t, err)
		assert.Equal(t, "my-cluster", got)

		_, err = DecodeClusterFromURL("!!!not-base64!!!")
		require.Error(t, err)

		_, err = DecodeClusterFromURL("")
		require.ErrorContains(t, err, "empty")

		badUTF8 := base64.RawURLEncoding.EncodeToString([]byte{0xff, 0xfe})
		_, err = DecodeClusterFromURL(badUTF8)
		require.ErrorContains(t, err, "UTF-8")
	})

	t.Run("CacheIDToken handles empty inputs and valid storage", func(t *testing.T) {
		c := cache.New[interface{}]()
		require.NoError(t, CacheIDToken(context.Background(), c, "", "id", time.Minute))
		require.NoError(t, CacheIDToken(context.Background(), c, "u", "", time.Minute))

		require.NoError(t, CacheIDToken(context.Background(), c, "user-tok", "id-tok", 0))
		got, err := c.Get(context.Background(), oidcIDTokenKeyPrefix+"user-tok")
		require.NoError(t, err)
		assert.Equal(t, "id-tok", got)
	})

	t.Run("SetTokenCookie and SetIDTokenCookie reject oversized tokens", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
		rec := httptest.NewRecorder()
		oversized := strings.Repeat("a", 200000)

		err := SetTokenCookie(rec, req, "c1", oversized, "", 600)
		require.Error(t, err)

		err = SetIDTokenCookie(rec, req, "c1", oversized, "", 600)
		require.Error(t, err)
	})
}

//nolint:funlen // Exercises stale, authoritative, and post-reinstall cookie generations.
func TestVersionedTokenCookiesIgnoreLateOlderResponses(t *testing.T) {
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/test",
		nil,
	)
	olderResponse := httptest.NewRecorder()
	newerResponse := httptest.NewRecorder()

	require.NoError(t, setVersionedTokenCookie(
		olderResponse,
		request,
		"test",
		"OLDER",
		"",
		3600,
		100,
	))
	require.NoError(t, setVersionedTokenCookie(
		newerResponse,
		request,
		"test",
		"NEWER",
		"",
		3600,
		200,
	))

	for _, cookie := range newerResponse.Result().Cookies() {
		request.AddCookie(cookie)
	}

	for _, cookie := range olderResponse.Result().Cookies() {
		request.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(request, "test")
	require.NoError(t, err)
	assert.Equal(t, "NEWER", token)

	authoritative := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		authoritative,
		request,
		"test",
		"AUTHORITATIVE",
		"",
		3600,
	))

	for _, cookie := range authoritative.Result().Cookies() {
		request.AddCookie(cookie)
	}

	token, err = GetTokenFromCookie(request, "test")
	require.NoError(t, err)
	assert.Equal(t, "AUTHORITATIVE", token)

	refreshedAfterInstall := httptest.NewRecorder()
	require.NoError(t, setVersionedTokenCookie(
		refreshedAfterInstall,
		request,
		"test",
		"REFRESHED_AFTER_INSTALL",
		"",
		3600,
		nextRefreshCookieVersion(),
	))

	for _, cookie := range refreshedAfterInstall.Result().Cookies() {
		request.AddCookie(cookie)
	}

	token, err = GetTokenFromCookie(request, "test")
	require.NoError(t, err)
	assert.Equal(t, "REFRESHED_AFTER_INSTALL", token)
}

func TestVersionedIDTokenCookiesIgnoreLateOlderResponses(t *testing.T) {
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		GetOIDCLogoutCookiePath("", "test"),
		nil,
	)
	older := httptest.NewRecorder()
	newer := httptest.NewRecorder()

	require.NoError(t, setVersionedIDTokenCookie(
		older,
		request,
		"test",
		"OLDER",
		"",
		3600,
		100,
	))
	require.NoError(t, setVersionedIDTokenCookie(
		newer,
		request,
		"test",
		"NEWER",
		"",
		3600,
		200,
	))

	for _, cookie := range newer.Result().Cookies() {
		request.AddCookie(cookie)
	}

	for _, cookie := range older.Result().Cookies() {
		request.AddCookie(cookie)
	}

	token, err := GetIDTokenFromCookie(request, "test")
	require.NoError(t, err)
	assert.Equal(t, "NEWER", token)
}

//nolint:funlen // Exercises the full login, refresh, and logout cookie-jar sequence.
func TestLoginRefreshLogoutUsesNewestIDToken(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/test/api")
	require.NoError(t, err)
	logoutURL, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", "test"),
	)
	require.NoError(t, err)

	callbackRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	login := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(login, callbackRequest, "test", "TOKEN", "", 3600))
	require.NoError(t, SetIDTokenCookie(login, callbackRequest, "test", "ID_LOGIN", "", 3600))
	jar.SetCookies(callbackURL, login.Result().Cookies())

	clusterRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		clusterURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		clusterRequest.AddCookie(cookie)
	}

	authEpoch := max(
		tokenResetVersion(clusterRequest, "test"),
		idTokenResetVersion(clusterRequest, "test"),
	)
	refresh := httptest.NewRecorder()
	require.NoError(t, setVersionedIDTokenCookie(
		refresh,
		clusterRequest,
		"test",
		"ID_REFRESHED",
		"",
		3600,
		authEpoch+10,
	))
	jar.SetCookies(clusterURL, refresh.Result().Cookies())

	logoutRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		logoutURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(logoutURL) {
		logoutRequest.AddCookie(cookie)
	}

	idToken, err := GetIDTokenFromCookie(logoutRequest, "test")
	require.NoError(t, err)
	assert.Equal(t, "ID_REFRESHED", idToken)
}

//nolint:funlen // Exercises 32 refresh generations, cleanup bounds, and login retention.
func TestIDTokenRefreshGenerationsStayBounded(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	target, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", "test"),
	)
	require.NoError(t, err)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target.String(), nil)
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	initial := httptest.NewRecorder()
	require.NoError(t, SetIDTokenCookie(initial, request, "test", "ID_LOGIN", "", 3600))
	jar.SetCookies(target, initial.Result().Cookies())

	for version := uint64(1); version <= 32; version++ {
		idToken := "ID_TOKEN"
		if version == 1 {
			idToken = strings.Repeat("A", 9*chunkSize)
		}

		token := (&oauth2.Token{AccessToken: "ACCESS"}).
			WithExtra(map[string]interface{}{"id_token": idToken})
		result := &tokenRefreshResult{
			token:      token,
			chainID:    "id-token-bounded-chain",
			generation: version,
		}
		delivery := &cookieDelivery{
			result:        result,
			destination:   "test\x00",
			cookieEpoch:   100,
			cookieVersion: 100 + version,
		}
		recorder := httptest.NewRecorder()
		params := RefreshAndSetTokenParams{
			Writer:             recorder,
			Request:            request,
			Cache:              tokenCache,
			Cluster:            "test",
			TelemetryHandler:   &telemetry.RequestHandler{},
			OIDCUseAccessToken: true,
			SessionTTL:         3600,
		}
		require.NoError(t, stageRefreshCookies(params, token, "ACCESS", delivery)())

		deletions := 0

		currentPrefix := fmt.Sprintf("headlamp-id-token-test.v%020d.", 100+version)
		for _, cookie := range recorder.Result().Cookies() {
			if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.v") &&
				cookie.MaxAge < 0 &&
				!strings.HasPrefix(cookie.Name, currentPrefix) {
				deletions++
			}
		}

		assert.LessOrEqual(t, deletions, maxIDCleanupHeaders)

		if version == 2 {
			assert.GreaterOrEqual(t, deletions, 9)
		}

		jar.SetCookies(target, recorder.Result().Cookies())
	}

	stored := 0
	currentStored := false

	for _, cookie := range jar.Cookies(target) {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.v") {
			stored++
		}

		if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.login") {
			currentStored = true
		}
	}

	assert.Equal(t, 1, stored)
	assert.True(t, currentStored)
}

//nolint:funlen // Coordinates both cleanup passes and cookie assertions.
func TestIDCookieHistoryResumesPartialSixteenChunkCleanup(
	t *testing.T,
) {
	const oldVersion = uint64(100)

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	delivery := &cookieDelivery{
		result: &tokenRefreshResult{
			chainID: "sixteen-chunk-cleanup-chain",
		},
		destination:   "test\x00",
		cookieEpoch:   10,
		cookieVersion: oldVersion + 1,
	}
	params := RefreshAndSetTokenParams{
		Cache:      tokenCache,
		Cluster:    "test",
		Request:    httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil),
		SessionTTL: 3600,
	}
	key := idCookieHistoryKey(params, delivery)
	history := &idCookieHistory{entries: []idCookieHistoryEntry{{
		version:    oldVersion,
		chunkCount: maxIDTokenChunks,
	}}}
	require.NoError(t, tokenCache.Set(t.Context(), key, history))

	first := httptest.NewRecorder()
	for index := 0; index < maxRegistryCleanupHeaders/2; index++ {
		http.SetCookie(first, &http.Cookie{ //nolint:gosec // Synthetic cleanup metadata.
			Name:   fmt.Sprintf("earlier-cleanup-%d", index),
			MaxAge: -1,
		})
	}

	remaining := clearIDCookieHistory(first, params, delivery)
	require.Len(t, remaining, 1)
	assert.Equal(t, maxIDTokenChunks/2, remaining[0].clearedChunks)
	assert.False(t, remaining[0].cleared)

	deleted := 0

	for _, cookie := range first.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.v") &&
			cookie.MaxAge < 0 {
			deleted++
		}
	}

	assert.Equal(t, maxIDTokenChunks/2, deleted)

	history.entries = remaining
	require.NoError(t, tokenCache.Set(t.Context(), key, history))

	second := httptest.NewRecorder()
	remaining = clearIDCookieHistory(second, params, delivery)
	require.Len(t, remaining, 1)
	assert.Equal(t, maxIDTokenChunks, remaining[0].clearedChunks)
	assert.True(t, remaining[0].cleared)

	deleted = 0

	for _, cookie := range second.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.v") &&
			cookie.MaxAge < 0 {
			deleted++
		}
	}

	assert.Equal(t, maxIDTokenChunks/2, deleted)
}

//nolint:funlen // Reorders two old ID-token responses through a later refresh cycle.
func TestDelayedIDTokenResponseCannotOverwriteLatest(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	target, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", "test"),
	)
	require.NoError(t, err)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target.String(), nil)
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	makeResponse := func(version uint64, idToken string) *httptest.ResponseRecorder {
		token := (&oauth2.Token{AccessToken: "ACCESS"}).
			WithExtra(map[string]interface{}{"id_token": idToken})
		delivery := &cookieDelivery{
			result: &tokenRefreshResult{
				token:      token,
				chainID:    "delayed-id-response-chain",
				generation: version,
			},
			destination:   "test\x00",
			cookieEpoch:   100,
			cookieVersion: 100 + version,
		}
		recorder := httptest.NewRecorder()
		params := RefreshAndSetTokenParams{
			Writer:             recorder,
			Request:            request,
			Cache:              tokenCache,
			Cluster:            "test",
			TelemetryHandler:   &telemetry.RequestHandler{},
			OIDCUseAccessToken: true,
			SessionTTL:         3600,
		}
		require.NoError(t, stageRefreshCookies(params, token, "ACCESS", delivery)())

		return recorder
	}

	older := makeResponse(1, "ID_OLDER")
	newer := makeResponse(2, "ID_NEWER")
	jar.SetCookies(target, newer.Result().Cookies())
	jar.SetCookies(target, older.Result().Cookies())

	latest := makeResponse(3, "ID_LATEST")
	jar.SetCookies(target, latest.Result().Cookies())

	logoutRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target.String(), nil)
	for _, cookie := range jar.Cookies(target) {
		logoutRequest.AddCookie(cookie)
	}

	token, err := GetIDTokenFromCookie(logoutRequest, "test")
	require.NoError(t, err)
	assert.Equal(t, "ID_LATEST", token)

	versioned := 0

	for _, cookie := range jar.Cookies(target) {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-test.v") {
			versioned++
		}
	}

	assert.Equal(t, 1, versioned)
}

func TestSameGenerationIDTokenFollowersPreserveHint(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	target, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", "test"),
	)
	require.NoError(t, err)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target.String(), nil)
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	historyKey := ""

	for range 2 {
		token := (&oauth2.Token{AccessToken: "ACCESS"}).
			WithExtra(map[string]interface{}{"id_token": "ID_SHARED"})
		delivery := &cookieDelivery{
			result: &tokenRefreshResult{
				token:      token,
				chainID:    "same-id-generation-chain",
				generation: 1,
			},
			destination:   "test\x00",
			cookieEpoch:   100,
			cookieVersion: 102,
		}
		recorder := httptest.NewRecorder()
		params := RefreshAndSetTokenParams{
			Writer:             recorder,
			Request:            request,
			Cache:              tokenCache,
			Cluster:            "test",
			TelemetryHandler:   &telemetry.RequestHandler{},
			OIDCUseAccessToken: true,
			SessionTTL:         3600,
		}
		require.NoError(t, stageRefreshCookies(params, token, "ACCESS", delivery)())
		historyKey = idCookieHistoryKey(params, delivery)

		jar.SetCookies(target, recorder.Result().Cookies())
	}

	cached, err := tokenCache.Get(t.Context(), historyKey)
	require.NoError(t, err)

	history, ok := cached.(*idCookieHistory)
	require.True(t, ok)
	require.Len(t, history.entries, 1)

	logoutRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target.String(), nil)
	for _, cookie := range jar.Cookies(target) {
		logoutRequest.AddCookie(cookie)
	}

	idToken, err := GetIDTokenFromCookie(logoutRequest, "test")
	require.NoError(t, err)
	assert.Equal(t, "ID_SHARED", idToken)
}

func TestIDTokenResetCookiesAreCollisionFree(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	origin, err := url.Parse("https://headlamp.example/")
	require.NoError(t, err)

	for _, cluster := range []string{"a.b", "ab"} {
		request := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodGet,
			origin.String()+"oidc-callback",
			nil,
		)
		recorder := httptest.NewRecorder()
		require.NoError(t, SetIDTokenCookie(
			recorder,
			request,
			cluster,
			"ID_"+cluster,
			"",
			3600,
		))
		jar.SetCookies(origin, recorder.Result().Cookies())
	}

	for _, cluster := range []string{"a.b", "ab"} {
		logoutURL, err := url.Parse(
			origin.String() + strings.TrimPrefix(GetOIDCLogoutCookiePath("", cluster), "/"),
		)
		require.NoError(t, err)

		request := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodGet,
			logoutURL.String(),
			nil,
		)
		for _, cookie := range jar.Cookies(logoutURL) {
			request.AddCookie(cookie)
		}

		token, err := GetIDTokenFromCookie(request, cluster)
		require.NoError(t, err)
		assert.Equal(t, "ID_"+cluster, token)
	}
}

func TestFirstRefreshVersionExceedsInstalledToken(t *testing.T) { //nolint:funlen // Covers two generations.
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/test",
		nil,
	)
	installed := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		installed,
		request,
		"test",
		"EXPIRED_LOGIN",
		"",
		3600,
	))

	for _, cookie := range installed.Result().Cookies() {
		request.AddCookie(cookie)
	}

	epoch := tokenResetVersion(request, "test")
	refreshed := httptest.NewRecorder()
	require.NoError(t, setVersionedTokenCookie(
		refreshed,
		request,
		"test",
		"REFRESHED",
		"",
		3600,
		epoch+2,
	))

	for _, cookie := range refreshed.Result().Cookies() {
		request.AddCookie(cookie)
	}

	refreshMarker := httptest.NewRecorder()
	setLoginFamilyMarker(
		refreshMarker,
		request,
		"headlamp-login-auth-"+EncodeClusterForURL("test"),
		"",
		epoch+2,
		1,
		3600,
		"v",
	)

	for _, cookie := range refreshMarker.Result().Cookies() {
		request.AddCookie(cookie)
	}

	secondEpoch := tokenResetVersion(request, "test")
	assert.GreaterOrEqual(t, secondEpoch, epoch+1)

	secondRefresh := httptest.NewRecorder()
	secondVersion := refreshedCookieVersion(secondEpoch, 1)
	require.NoError(t, setVersionedTokenCookie(
		secondRefresh,
		request,
		"test",
		"REFRESHED_AGAIN",
		"",
		3600,
		secondVersion,
	))

	for _, cookie := range secondRefresh.Result().Cookies() {
		request.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(request, "test")
	require.NoError(t, err)
	assert.Equal(t, "REFRESHED_AGAIN", token)
}

func TestTokenResetVersionMatchesOnlyRequestedCluster(t *testing.T) {
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/team",
		nil,
	)
	request.AddCookie(&http.Cookie{ //nolint:gosec // Synthetic marker metadata used only in this test.
		Name: "headlamp-login-auth-" +
			EncodeClusterForURL("team") +
			".v00000000000000000100",
		Value: "v:00000000000000000100:1:9999999999",
	})
	request.AddCookie(&http.Cookie{ //nolint:gosec // Synthetic marker metadata used only in this test.
		Name: "headlamp-login-auth-" +
			EncodeClusterForURL("team/child") +
			".login00000000000000000999",
		Value: "l:00000000000000000999:1:9999999999",
	})

	assert.Equal(t, uint64(99), tokenResetVersion(request, "team"))
}

func TestRepeatedCallbackLoginsKeepBoundedAuthGenerations(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/test/api")
	require.NoError(t, err)
	socketURL, err := url.Parse(
		"https://headlamp.example" + getMultiplexerCookiePath(""),
	)
	require.NoError(t, err)

	for login := 0; login < 32; login++ {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil)
		for _, cookie := range jar.Cookies(callbackURL) {
			request.AddCookie(cookie)
		}

		recorder := httptest.NewRecorder()
		require.NoError(t, SetTokenCookie(
			recorder,
			request,
			"test",
			fmt.Sprintf("TOKEN_%d", login),
			"",
			3600,
		))
		jar.SetCookies(callbackURL, recorder.Result().Cookies())
	}

	stored := 0

	for _, cookie := range jar.Cookies(clusterURL) {
		if strings.HasPrefix(cookie.Name, "headlamp-auth-test.login") {
			stored++
		}
	}

	assert.Equal(t, 1, stored)

	socketStored := 0

	for _, cookie := range jar.Cookies(socketURL) {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") &&
			strings.Contains(cookie.Name, ".v") {
			socketStored++
		}
	}

	assert.Equal(t, 1, socketStored)

	token, err := GetTokenFromCookie(&http.Request{
		Header: http.Header{"Cookie": cookieHeader(jar.Cookies(clusterURL))},
	}, "test")
	require.NoError(t, err)
	assert.Equal(t, "TOKEN_31", token)
}

//nolint:funlen // Exercises many concurrent cluster sessions.
func TestLoginMarkerRegistryBoundsMultiClusterHeaders(
	t *testing.T,
) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)

	for i := 0; i < 32; i++ {
		request := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodGet,
			callbackURL.String(),
			nil,
		)
		for _, cookie := range jar.Cookies(callbackURL) {
			request.AddCookie(cookie)
		}

		response := httptest.NewRecorder()
		require.NoError(t, SetTokenCookie(
			response,
			request,
			fmt.Sprintf("cluster-%02d", i),
			fmt.Sprintf("TOKEN_%02d", i),
			"",
			3600,
		))
		jar.SetCookies(callbackURL, response.Result().Cookies())
	}

	cookies := jar.Cookies(callbackURL)
	registryCount := 0
	headerSize := 0

	for _, cookie := range cookies {
		headerSize += len(cookie.Name) + len(cookie.Value) + 1
		if strings.HasPrefix(cookie.Name, loginMarkerRegistryCookiePrefix) {
			registryCount++
		}

		assert.False(t, strings.HasPrefix(cookie.Name, "headlamp-login-auth-"))
		assert.False(t, strings.HasPrefix(cookie.Name, "headlamp-login-id-token-"))
		assert.False(t, strings.HasPrefix(cookie.Name, "headlamp-login-multiplexer-"))
	}

	assert.Equal(t, 32, registryCount)
	assert.LessOrEqual(t, headerSize, 4096)

	entries := 0
	firstExpiry := false

	for _, cookie := range cookies {
		for _, entry := range parseLoginMarkerRegistryValue(cookie.Value) {
			entries++

			if entry.Name == "headlamp-login-auth-"+EncodeClusterForURL("cluster-00") &&
				entry.ExpiryUnix > 0 {
				firstExpiry = true
			}
		}
	}

	assert.Equal(t, 64, entries)
	assert.True(t, firstExpiry, "bounded registry discarded a live session")
}

func TestConcurrentRegistryInstallsPreserveBothClusters(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)

	requestA := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	requestB := requestA.Clone(requestA.Context())
	responseA := httptest.NewRecorder()
	responseB := httptest.NewRecorder()

	require.NoError(t, SetTokenCookie(responseA, requestA, "cluster-a", "A", "", 3600))
	require.NoError(t, SetTokenCookie(responseB, requestB, "cluster-b", "B", "", 7200))

	jar.SetCookies(callbackURL, responseB.Result().Cookies())
	jar.SetCookies(callbackURL, responseA.Result().Cookies())

	for cluster, want := range map[string]time.Duration{
		"cluster-a": time.Hour,
		"cluster-b": 2 * time.Hour,
	} {
		clusterURL, err := url.Parse(
			"https://headlamp.example" + GetCookiePath("", cluster),
		)
		require.NoError(t, err)

		request := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodGet,
			clusterURL.String(),
			nil,
		)
		for _, cookie := range jar.Cookies(clusterURL) {
			request.AddCookie(cookie)
		}

		expiry, ok := authTokenExpiryFromRequest(request, cluster)
		require.True(t, ok, "cluster %s lost registry metadata", cluster)
		assert.WithinDuration(t, time.Now().Add(want), expiry, 3*time.Second)
	}
}

func TestReorderedRegistryResponsesUseNewestAuthenticationExpiry(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/expiry/api")
	require.NoError(t, err)

	older := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		older,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		"expiry",
		"OLDER",
		"",
		3600,
	))

	newer := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		newer,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		"expiry",
		"NEWER",
		"",
		60,
	))

	for _, cookie := range newer.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, loginMarkerRegistryCookiePrefix) {
			assert.GreaterOrEqual(t, cookie.MaxAge, 59)
		}
	}

	jar.SetCookies(callbackURL, newer.Result().Cookies())
	jar.SetCookies(callbackURL, older.Result().Cookies())

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		clusterURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		request.AddCookie(cookie)
	}

	expiry, ok := authTokenExpiryFromRequest(request, "expiry")
	require.True(t, ok)
	assert.WithinDuration(t, time.Now().Add(time.Minute), expiry, 3*time.Second)
}

//nolint:funlen // Coordinates two cluster registries and logout cleanup.
func TestLogoutRemovesOnlyItsClusterRegistry(t *testing.T) {
	const (
		removed  = "removed-cluster"
		retained = "retained-cluster"
	)

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)

	for _, cluster := range []string{removed, retained} {
		response := httptest.NewRecorder()
		require.NoError(t, SetTokenCookie(
			response,
			httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
			cluster,
			strings.ToUpper(cluster),
			"",
			3600,
		))
		jar.SetCookies(callbackURL, response.Result().Cookies())
	}

	removedURL, err := url.Parse(
		"https://headlamp.example" + GetCookiePath("", removed),
	)
	require.NoError(t, err)

	logoutRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		removedURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(removedURL) {
		logoutRequest.AddCookie(cookie)
	}

	logoutResponse := httptest.NewRecorder()
	ClearTokenCookie(logoutResponse, logoutRequest, removed, "")
	jar.SetCookies(callbackURL, logoutResponse.Result().Cookies())
	jar.SetCookies(removedURL, logoutResponse.Result().Cookies())

	registryRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		callbackURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(callbackURL) {
		registryRequest.AddCookie(cookie)
	}

	registryEntries := allLoginMarkerRegistryEntries(registryRequest)
	foundRetained := false

	for _, entry := range registryEntries {
		assert.NotContains(t, entry.Name, EncodeClusterForURL(removed))

		if strings.Contains(entry.Name, EncodeClusterForURL(retained)) {
			foundRetained = true
		}
	}

	assert.True(t, foundRetained)
}

func TestRegistryCleanupBoundsExpandedDeletionHeaders(t *testing.T) {
	const cluster = "bounded-registry-cleanup"

	markerName := "headlamp-login-auth-" + EncodeClusterForURL(cluster)
	registryPrefix, ok := loginMarkerRegistryPrefix(markerName)
	require.True(t, ok)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)
	for version := uint64(1); version <= 40; version++ {
		request.AddCookie(&http.Cookie{
			Name: fmt.Sprintf("%s%020d", registryPrefix, version),
			Value: encodeLoginMarkerRegistry([]loginMarkerRegistryEntry{{
				Name:    markerName,
				Family:  "v",
				Version: version,
				Chunks:  maxAuthTokenChunks,
			}}),
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}

	response := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		response,
		request,
		cluster,
		"NEW",
		"",
		3600,
	))

	assert.LessOrEqual(t, registryCleanupHeaders(response), maxRegistryCleanupHeaders)
}

func TestRefreshMarkerPreservesLoginCutoff(t *testing.T) {
	const cluster = "refresh-cutoff"

	loginVersion := nextRefreshCookieVersion()
	refreshVersion := nextRefreshCookieVersion()
	markerName := "headlamp-login-auth-" + EncodeClusterForURL(cluster)
	registryPrefix, ok := loginMarkerRegistryPrefix(markerName)
	require.True(t, ok)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)
	request.AddCookie(&http.Cookie{
		Name:     fmt.Sprintf("%s%020d", registryPrefix, loginVersion),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
		Value: encodeLoginMarkerRegistry([]loginMarkerRegistryEntry{{
			Name:    markerName,
			Family:  "l",
			Version: loginVersion,
			Chunks:  1,
			Cutoff:  loginVersion - 1,
		}}),
	})

	response := httptest.NewRecorder()
	setLoginFamilyMarker(
		response,
		request,
		markerName,
		"",
		refreshVersion,
		1,
		3600,
		"v",
		refreshVersion,
	)

	entries := responseLoginMarkerRegistry(response, request, registryPrefix)
	require.Len(t, entries, 1)
	assert.Equal(t, refreshVersion, entries[0].Version)
	assert.Equal(t, loginVersion-1, entries[0].Cutoff)
}

//nolint:funlen // Coordinates reordered auth and socket cookie expiry.
func TestExpiredNewLoginDoesNotReviveOlderLogin(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/expired-login/api")
	require.NoError(t, err)
	socketURL, err := url.Parse("https://headlamp.example/wsMultiplexer")
	require.NoError(t, err)

	older := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		older,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		"expired-login",
		"OLDER",
		"",
		3600,
	))

	newer := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		newer,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		"expired-login",
		"NEWER",
		"",
		60,
	))

	jar.SetCookies(callbackURL, newer.Result().Cookies())
	jar.SetCookies(callbackURL, older.Result().Cookies())

	deletions := make([]*http.Cookie, 0)

	for _, cookie := range newer.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-auth-expired-login.login") ||
			strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") ||
			strings.HasPrefix(cookie.Name, loginMarkerRegistryCookiePrefix) {
			deletions = append(deletions, &http.Cookie{
				Name:     cookie.Name,
				Path:     cookie.Path,
				MaxAge:   -1,
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})
		}
	}

	jar.SetCookies(clusterURL, deletions)
	jar.SetCookies(socketURL, deletions)

	clusterRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		clusterURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		clusterRequest.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(clusterRequest, "expired-login")
	require.NoError(t, err)
	assert.Empty(t, token)

	socketRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		socketURL.String(),
		nil,
	)
	for _, cookie := range jar.Cookies(socketURL) {
		socketRequest.AddCookie(cookie)
	}

	token, err = GetTokenFromCookie(socketRequest, "expired-login")
	require.NoError(t, err)
	assert.Empty(t, token)
}

func TestExpiredNewLoginDoesNotReviveOlderIDToken(t *testing.T) {
	const cluster = "expired-id-login"

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)
	logoutURL, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", cluster),
	)
	require.NoError(t, err)

	older := httptest.NewRecorder()
	require.NoError(t, SetIDTokenCookie(
		older,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		cluster,
		"OLDER-ID",
		"",
		3600,
	))

	newer := httptest.NewRecorder()
	require.NoError(t, SetIDTokenCookie(
		newer,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		cluster,
		"NEWER-ID",
		"",
		60,
	))

	jar.SetCookies(callbackURL, newer.Result().Cookies())
	jar.SetCookies(callbackURL, older.Result().Cookies())

	var deletions []*http.Cookie

	for _, cookie := range newer.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-"+cluster+".login") ||
			strings.HasPrefix(cookie.Name, loginMarkerRegistryCookiePrefix) {
			deletions = append(deletions, &http.Cookie{
				Name:     cookie.Name,
				Path:     cookie.Path,
				MaxAge:   -1,
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})
		}
	}

	jar.SetCookies(logoutURL, deletions)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, logoutURL.String(), nil)
	for _, cookie := range jar.Cookies(logoutURL) {
		request.AddCookie(cookie)
	}

	_, err = GetIDTokenFromCookie(request, cluster)
	assert.ErrorIs(t, err, http.ErrNoCookie)
}

//nolint:funlen // Exercises the complete legacy bootstrap and refresh cookie migration.
func TestBootstrapRefreshesMonotonicallyReplaceMultiplexerCookies(t *testing.T) {
	const cluster = "legacy-bootstrap-refresh"

	clusterURL, err := url.Parse("https://example.test/clusters/" + cluster)
	require.NoError(t, err)
	socketURL, err := url.Parse("https://example.test/wsMultiplexer")
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	bootstrapRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"https://example.test/clusters/"+cluster+"/multiplexer-auth",
		nil,
	)
	setRequestSessionExpiry(bootstrapRequest, time.Now().Add(time.Hour))

	bootstrap := httptest.NewRecorder()
	require.NoError(t, SetMultiplexerTokenCookie(
		bootstrap,
		bootstrapRequest,
		cluster,
		"LEGACY",
		"",
		3600,
	))
	jar.SetCookies(clusterURL, bootstrap.Result().Cookies())
	jar.SetCookies(socketURL, bootstrap.Result().Cookies())

	for generation := uint64(1); generation <= 3; generation++ {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, clusterURL.String(), nil)
		for _, cookie := range jar.Cookies(clusterURL) {
			request.AddCookie(cookie)
		}

		epoch := requestRefreshCookieEpoch(request, cluster)
		require.NotZero(t, epoch)

		version := refreshedCookieVersion(epoch, generation)
		response := httptest.NewRecorder()
		setMultiplexerTokenCookieChunks(
			response,
			request,
			cluster,
			[]string{fmt.Sprintf("REFRESH-%d", generation)},
			"",
			3600,
			version,
		)
		jar.SetCookies(clusterURL, response.Result().Cookies())
		jar.SetCookies(socketURL, response.Result().Cookies())
	}

	socketCookies := jar.Cookies(socketURL)
	activeMultiplexerCookies := 0

	socketRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, socketURL.String(), nil)
	for _, cookie := range socketCookies {
		socketRequest.AddCookie(cookie)

		if strings.HasPrefix(
			cookie.Name,
			"headlamp-multiplexer-auth-"+multiplexerCookieCluster(cluster)+".",
		) {
			activeMultiplexerCookies++
		}
	}

	assert.Equal(t, 1, activeMultiplexerCookies)

	token, err := GetTokenFromCookie(socketRequest, cluster)
	require.NoError(t, err)
	assert.Equal(t, "REFRESH-3", token)
}

//nolint:funlen // Exercises normalized legacy requests and cookie-header removal.
func TestRepeatedNormalizedLegacyBootstrapReusesCookieGeneration(t *testing.T) {
	const cluster = "normalized-legacy-bootstrap"

	clusterURL, err := url.Parse("https://example.test/clusters/" + cluster)
	require.NoError(t, err)
	socketURL, err := url.Parse("https://example.test/wsMultiplexer")
	require.NoError(t, err)
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	token := "header." + base64.RawURLEncoding.EncodeToString(
		[]byte(`{"exp":`+fmt.Sprint(time.Now().Add(time.Hour).Unix())+`}`),
	) + ".signature"
	jar.SetCookies(clusterURL, []*http.Cookie{{
		Name:     "headlamp-auth-" + cluster + ".0",
		Value:    token,
		Path:     clusterURL.Path,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}})

	for range 2 {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, clusterURL.String(), nil)
		for _, cookie := range jar.Cookies(clusterURL) {
			request.AddCookie(cookie)
		}

		require.True(t, PreserveSessionExpiry(request, cluster))
		request.Header.Del("Cookie")

		response := httptest.NewRecorder()
		require.NoError(t, SetMultiplexerTokenCookie(
			response,
			request,
			cluster,
			token,
			"",
			3600,
		))
		jar.SetCookies(clusterURL, response.Result().Cookies())
		jar.SetCookies(socketURL, response.Result().Cookies())
	}

	dataPrefix := "headlamp-multiplexer-auth-" + multiplexerCookieCluster(cluster)
	registryPrefix, ok := loginMarkerRegistryPrefix(
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	)
	require.True(t, ok)

	dataCookies := 0
	registryCookies := 0

	for _, cookie := range jar.Cookies(socketURL) {
		if strings.HasPrefix(cookie.Name, dataPrefix+".") {
			dataCookies++
		}

		if strings.HasPrefix(cookie.Name, registryPrefix) {
			registryCookies++
		}
	}

	assert.Equal(t, 1, dataCookies)
	assert.Equal(t, 1, registryCookies)
}

//nolint:funlen // Coordinates repeated login and WebSocket bootstrap cookie cleanup.
func TestRepeatedLoginBoundsMultiplexerResetCookie(t *testing.T) {
	const cluster = "bounded-login-cutoffs"

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://example.test/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://example.test" + GetCookiePath("", cluster))
	require.NoError(t, err)
	logoutURL, err := url.Parse(
		"https://example.test" + GetOIDCLogoutCookiePath("", cluster),
	)
	require.NoError(t, err)
	socketURL, err := url.Parse("https://example.test/wsMultiplexer")
	require.NoError(t, err)

	for login := 0; login < 4; login++ {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil)
		for _, cookie := range jar.Cookies(callbackURL) {
			request.AddCookie(cookie)
		}

		response := httptest.NewRecorder()
		require.NoError(t, SetTokenCookie(
			response,
			request,
			cluster,
			fmt.Sprintf("LOGIN-%d", login),
			"",
			3600,
		))
		require.NoError(t, SetIDTokenCookie(
			response,
			request,
			cluster,
			"ID-"+fmt.Sprintf("%d", login),
			"",
			3600,
		))
		jar.SetCookies(callbackURL, response.Result().Cookies())
		jar.SetCookies(logoutURL, response.Result().Cookies())
		jar.SetCookies(socketURL, response.Result().Cookies())

		bootstrapRequest := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodPost,
			clusterURL.String()+"/multiplexer-auth",
			nil,
		)
		for _, cookie := range jar.Cookies(clusterURL) {
			bootstrapRequest.AddCookie(cookie)
		}

		setRequestSessionExpiry(bootstrapRequest, time.Now().Add(time.Hour))

		bootstrapResponse := httptest.NewRecorder()
		require.NoError(t, SetMultiplexerTokenCookie(
			bootstrapResponse,
			bootstrapRequest,
			cluster,
			fmt.Sprintf("LOGIN-%d", login),
			"",
			3600,
		))
		jar.SetCookies(clusterURL, bootstrapResponse.Result().Cookies())
		jar.SetCookies(socketURL, bootstrapResponse.Result().Cookies())
	}

	resetCookies := 0

	for _, cookie := range jar.Cookies(socketURL) {
		if strings.HasPrefix(cookie.Name, multiplexerResetCookieName(cluster)+".v") {
			resetCookies++
		}
	}

	assert.Equal(t, 1, resetCookies)

	authResetCookies := 0

	for _, cookie := range jar.Cookies(clusterURL) {
		if strings.HasPrefix(cookie.Name, refreshResetCookieName(SanitizeClusterName(cluster))+".v") {
			authResetCookies++
		}
	}

	assert.Equal(t, 1, authResetCookies)

	idResetCookies := 0

	for _, cookie := range jar.Cookies(logoutURL) {
		if strings.HasPrefix(cookie.Name, idTokenResetCookieName(cluster)+".v") {
			idResetCookies++
		}
	}

	assert.Equal(t, 1, idResetCookies)
}

//nolint:funlen // Exercises several callbacks and their deferred bootstrap cleanup.
func TestDeferredLoginCleanupRetainsSeveralCutoffsUntilBootstrap(t *testing.T) {
	const cluster = "deferred-login-cutoffs"

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://example.test/oidc-callback")
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://example.test" + GetCookiePath("", cluster))
	require.NoError(t, err)
	logoutURL, err := url.Parse("https://example.test" + GetOIDCLogoutCookiePath("", cluster))
	require.NoError(t, err)
	socketURL, err := url.Parse("https://example.test/wsMultiplexer")
	require.NoError(t, err)

	for login := 0; login < 4; login++ {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil)
		for _, cookie := range jar.Cookies(callbackURL) {
			request.AddCookie(cookie)
		}

		response := httptest.NewRecorder()
		require.NoError(t, SetTokenCookie(
			response,
			request,
			cluster,
			fmt.Sprintf("LOGIN-%d", login),
			"",
			3600,
		))
		require.NoError(t, SetIDTokenCookie(
			response,
			request,
			cluster,
			fmt.Sprintf("ID-%d", login),
			"",
			3600,
		))
		jar.SetCookies(callbackURL, response.Result().Cookies())
		jar.SetCookies(clusterURL, response.Result().Cookies())
		jar.SetCookies(logoutURL, response.Result().Cookies())
		jar.SetCookies(socketURL, response.Result().Cookies())
	}

	bootstrapRequest := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		clusterURL.String()+"/multiplexer-auth",
		nil,
	)
	for _, cookie := range jar.Cookies(clusterURL) {
		bootstrapRequest.AddCookie(cookie)
	}

	require.True(t, PreserveSessionExpiry(bootstrapRequest, cluster))
	bootstrapRequest.Header.Del("Cookie")

	bootstrapResponse := httptest.NewRecorder()
	require.NoError(t, SetMultiplexerTokenCookie(
		bootstrapResponse,
		bootstrapRequest,
		cluster,
		"LOGIN-3",
		"",
		3600,
	))
	jar.SetCookies(callbackURL, bootstrapResponse.Result().Cookies())
	jar.SetCookies(clusterURL, bootstrapResponse.Result().Cookies())
	jar.SetCookies(logoutURL, bootstrapResponse.Result().Cookies())
	jar.SetCookies(socketURL, bootstrapResponse.Result().Cookies())

	for _, candidate := range []struct {
		url    *url.URL
		prefix string
	}{
		{clusterURL, refreshResetCookieName(SanitizeClusterName(cluster)) + ".v"},
		{socketURL, multiplexerResetCookieName(cluster) + ".v"},
		{logoutURL, idTokenResetCookieName(cluster) + ".v"},
	} {
		count := 0

		for _, cookie := range jar.Cookies(candidate.url) {
			if strings.HasPrefix(cookie.Name, candidate.prefix) {
				count++
			}
		}

		assert.Equal(t, 1, count, "obsolete cutoff cookies remain for %s", candidate.prefix)
	}

	registryRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil)
	for _, cookie := range jar.Cookies(callbackURL) {
		registryRequest.AddCookie(cookie)
	}

	for _, markerName := range []string{
		"headlamp-login-auth-" + EncodeClusterForURL(cluster),
		"headlamp-login-id-token-" + EncodeClusterForURL(cluster),
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	} {
		entries := loginMarkerRegistryEntries(registryRequest, markerName)
		require.NotEmpty(t, entries)
		assert.Empty(t, entries[len(entries)-1].CleanupCutoffs)
		assert.Zero(t, entries[len(entries)-1].PreviousCutoff)
	}
}

func TestDelayedLogoutResetCannotRestoreOlderLogin(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/reset-order/api")
	require.NoError(t, err)
	callbackURL, err := url.Parse("https://headlamp.example/oidc-callback")
	require.NoError(t, err)

	login := httptest.NewRecorder()
	require.NoError(t, SetTokenCookie(
		login,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, callbackURL.String(), nil),
		"reset-order",
		"LOGIN_B",
		"",
		3600,
	))

	firstLogout := httptest.NewRecorder()
	ClearTokenCookie(
		firstLogout,
		httptest.NewRequestWithContext(t.Context(), http.MethodPost, callbackURL.String(), nil),
		"reset-order",
		"",
	)

	secondLogout := httptest.NewRecorder()
	ClearTokenCookie(
		secondLogout,
		httptest.NewRequestWithContext(t.Context(), http.MethodPost, callbackURL.String(), nil),
		"reset-order",
		"",
	)

	jar.SetCookies(clusterURL, login.Result().Cookies())
	jar.SetCookies(clusterURL, secondLogout.Result().Cookies())
	jar.SetCookies(clusterURL, firstLogout.Result().Cookies())

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, clusterURL.String(), nil)
	for _, cookie := range jar.Cookies(clusterURL) {
		request.AddCookie(cookie)
	}

	token, err := GetTokenFromCookie(request, "reset-order")
	require.NoError(t, err)
	assert.Empty(t, token)
}

func TestRepeatedLogoutBoundsVersionedResetCookies(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	clusterURL, err := url.Parse("https://headlamp.example/clusters/reset-bound/api")
	require.NoError(t, err)
	socketURL, err := url.Parse("https://headlamp.example/wsMultiplexer")
	require.NoError(t, err)
	cleanupURL, err := url.Parse(
		"https://headlamp.example" + GetOIDCLogoutCookiePath("", "reset-bound"),
	)
	require.NoError(t, err)

	for range 10 {
		request := httptest.NewRequestWithContext(
			t.Context(),
			http.MethodPost,
			cleanupURL.String(),
			nil,
		)
		for _, cookie := range jar.Cookies(cleanupURL) {
			request.AddCookie(cookie)
		}

		response := httptest.NewRecorder()
		ClearTokenCookie(response, request, "reset-bound", "")
		jar.SetCookies(cleanupURL, response.Result().Cookies())
		jar.SetCookies(clusterURL, response.Result().Cookies())
		jar.SetCookies(socketURL, response.Result().Cookies())
	}

	authVersioned := 0

	for _, cookie := range jar.Cookies(clusterURL) {
		if strings.HasPrefix(cookie.Name, refreshResetCookieName("reset-bound")+".v") {
			authVersioned++
		}
	}

	muxVersioned := 0

	for _, cookie := range jar.Cookies(socketURL) {
		if strings.HasPrefix(cookie.Name, multiplexerResetCookieName("reset-bound")+".v") {
			muxVersioned++
		}
	}

	assert.Equal(t, 1, authVersioned)
	assert.Equal(t, 1, muxVersioned)
}

func cookieHeader(cookies []*http.Cookie) []string {
	values := make([]string, 0, len(cookies))
	for _, cookie := range cookies {
		values = append(values, cookie.Name+"="+cookie.Value)
	}

	return values
}

func TestConfigureTLSContext(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "test-ca"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IsCA:         true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)

	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))

	skipTrue := true
	skipFalse := false
	emptyStr := ""

	ctx := ConfigureTLSContext(context.Background(), &skipFalse, &caPEM)
	assert.NotNil(t, ctx)

	ctxSkip := ConfigureTLSContext(context.Background(), &skipTrue, &emptyStr)
	assert.NotNil(t, ctxSkip)

	badPEM := "not-a-pem"
	ctxBad := ConfigureTLSContext(context.Background(), nil, &badPEM)
	assert.NotNil(t, ctxBad)
	_ = fmt.Sprintf("%v", ctxBad)
}

func TestOIDCTokenRefreshMiddlewareEdgeCases(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "incluster-ctx",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "incluster-ctx"},
		Cluster:     &api.Cluster{Server: "https://10.0.0.1"},
		AuthInfo:    &api.AuthInfo{TokenFile: "/tmp/sa-token"}, //nolint:gosec // Test fixture path, not a credential.
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "oidc-ctx",
		KubeContext: &api.Context{Cluster: "oidc-ctx", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://example.com"},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name:   "oidc",
				Config: map[string]string{"idp-issuer-url": "https://idp.example.com", "client-id": "cid"},
			},
		},
	}))

	cfg := OIDCTokenRefreshConfig{
		KubeConfigStore:              store,
		Cache:                        cache.New[interface{}](),
		UseInCluster:                 true,
		UnsafeUseServiceAccountToken: true,
	}

	mw := NewOIDCTokenRefreshMiddleware(cfg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	t.Run("invalid Authorization header returns 401", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/oidc-ctx/api/v1/pods", nil)
		req.Header.Set("Authorization", "Bearer ")

		rec := httptest.NewRecorder()
		mw.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
	})

	t.Run("unsafe service account token skips refresh", func(t *testing.T) {
		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			"/clusters/incluster-ctx/api/v1/pods",
			nil,
		)
		req.Header.Set("Authorization", "Bearer some.jwt.token")

		rec := httptest.NewRecorder()
		mw.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})
}

func TestOIDCTokenRefreshMiddlewareNonExpiring(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "oidc-ctx",
		KubeContext: &api.Context{Cluster: "oidc-ctx", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://example.com"},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name:   "oidc",
				Config: map[string]string{"idp-issuer-url": "https://idp.example.com", "client-id": "cid"},
			},
		},
	}))

	mw := NewOIDCTokenRefreshMiddleware(OIDCTokenRefreshConfig{
		KubeConfigStore: store,
		Cache:           cache.New[interface{}](),
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	jwtTok := "hdr." + base64.RawURLEncoding.EncodeToString(
		[]byte(fmt.Sprintf(`{"exp":%d}`, time.Now().Add(time.Hour).Unix())),
	) + ".sig"
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/oidc-ctx/api/v1/pods", nil)
	req.Header.Set("Authorization", "Bearer "+jwtTok)

	rec := httptest.NewRecorder()
	mw.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
}

func TestHandleMeErrorPaths(t *testing.T) {
	h := HandleMe(MeHandlerOptions{})

	t.Run("missing clusterName returns 400", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/me", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusBadRequest, rec.Code)
	})

	t.Run("cluster mismatch returns 400", func(t *testing.T) {
		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/other/pods", nil),
			map[string]string{"clusterName": "c1"},
		)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusBadRequest, rec.Code)
	})

	t.Run("missing token returns 401", func(t *testing.T) {
		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/me", nil),
			map[string]string{"clusterName": "c1"},
		)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
	})

	t.Run("invalid and expired tokens return 401", func(t *testing.T) {
		req := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/me", nil),
			map[string]string{"clusterName": "c1"},
		)
		req.Header.Set("Authorization", "Bearer not-a-jwt")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)

		expiredClaims := fmt.Sprintf(`{"exp":%d}`, time.Now().Add(-time.Hour).Unix())
		expiredJWT := "hdr." + base64.RawURLEncoding.EncodeToString([]byte(expiredClaims)) + ".sig"
		req2 := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/me", nil),
			map[string]string{"clusterName": "c1"},
		)
		req2.Header.Set("Authorization", "Bearer "+expiredJWT)

		rec2 := httptest.NewRecorder()
		h.ServeHTTP(rec2, req2)
		assert.Equal(t, http.StatusUnauthorized, rec2.Code)
	})
}

func TestHandleMeValidJWT(t *testing.T) {
	h := HandleMe(MeHandlerOptions{})
	claims := fmt.Sprintf(
		`{"exp":%d,"preferred_username":"alice","email":"alice@example.com","groups":["devs"]}`,
		time.Now().Add(time.Hour).Unix(),
	)
	jwtTok := "hdr." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + ".sig"
	req := mux.SetURLVars(
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/me", nil),
		map[string]string{"clusterName": "c1"},
	)
	req.Header.Set("Authorization", "Bearer "+jwtTok)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), "alice")
}
