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
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestOwnerSessionSignerRejectsTamperedExpiredAndForeignSessions(t *testing.T) {
	signer := newOwnerSessionSigner()
	now := time.Now()
	valid := signer.issue("auth-alice", now.Add(time.Minute))

	ownerID, ok := signer.verify(valid, now)
	require.True(t, ok)
	assert.Equal(t, "auth-alice", ownerID)

	expires := now.Add(time.Minute)
	first := signer.issueWithGeneration("auth-alice", "browser-a", expires)
	second := signer.issueWithGeneration("auth-alice", "browser-b", expires)
	assert.NotEqual(t, first, second, "same-owner sessions are unique per browser")

	_, firstGeneration, firstExpiry, ok := signer.verifySession(first, now)
	require.True(t, ok)
	assert.Equal(t, "browser-a", firstGeneration)
	assert.Equal(t, expires.Unix(), firstExpiry.Unix())

	parts := strings.Split(valid, ".")
	for name, value := range map[string]string{
		"other owner": strings.Join([]string{parts[0], "auth-bob", parts[2], parts[3]}, "."),
		"later expiry": strings.Join([]string{
			parts[0], parts[1], strconv.FormatInt(now.Add(time.Hour).Unix(), 10), parts[3],
		}, "."),
		"bad signature": strings.Join([]string{parts[0], parts[1], parts[2], "AAAA"}, "."),
		"other version": strings.Join([]string{"v2", parts[1], parts[2], parts[3]}, "."),
		"other key":     newOwnerSessionSigner().issue("auth-alice", now.Add(time.Minute)),
		"not an owner":  signer.issue("kubeconfig-abc", now.Add(time.Minute)),
		"owner separator": signer.issue(
			"auth-0.2000000000", now.Add(time.Minute),
		),
		"generation separator": signer.issueWithGeneration(
			"auth-alice", "browser.example", now.Add(time.Minute),
		),
		"expired":   signer.issue("auth-alice", now),
		"empty":     "",
		"malformed": "v1.auth-alice",
	} {
		t.Run(name, func(t *testing.T) {
			_, ok := signer.verify(value, now)
			assert.False(t, ok)
		})
	}
}

// ownerSessionRouter routes the owner session endpoint through c's
// authentication middleware, as the server does.
func ownerSessionRouter(c *HeadlampConfig) *mux.Router {
	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/dynamic-owner-session",
		c.authenticatedHandler(http.HandlerFunc(c.handleDynamicOwnerSession))).Methods(http.MethodPost)

	return router
}

// establishOwnerSession exchanges token for an owner session against the
// "main" trusted cluster and returns the session cookie.
func establishOwnerSession(t *testing.T, c *HeadlampConfig, token string) *http.Cookie {
	t.Helper()

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	request.Header.Set("Authorization", "Bearer "+token)

	generation := newDynamicOwnerGeneration()
	activateDynamicOwnerGeneration(generation, "", 3600)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-dynamic-owner-generation",
		Value:    generation,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	response := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(response, request)
	require.Equal(t, http.StatusNoContent, response.Code, response.Body.String())

	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner" {
			return cookie
		}
	}

	t.Fatal("owner session cookie was not set")

	return nil
}

// addOwnerSessionCookie adds cookie and its signed browser generation.
func addOwnerSessionCookie(r *http.Request, cookie *http.Cookie) {
	r.AddCookie(cookie)

	_, generation, _, ok := dynamicOwnerSessions.verifySession(cookie.Value, time.Now())
	if ok && generation != "" {
		r.AddCookie(&http.Cookie{
			Name:     "headlamp-dynamic-owner-generation",
			Value:    generation,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})
	}
}

func TestOwnerSessionGenerationBindingDoesNotDependOnCacheCapacity(t *testing.T) {
	signer := newOwnerSessionSigner()
	now := time.Now()
	expires := now.Add(time.Minute)

	const sessionCount = 5000

	oldest := signer.issueWithGeneration("auth-alice", "old-browser", expires)
	for i := 1; i < sessionCount; i++ {
		_ = signer.issueWithGeneration("auth-alice", strconv.Itoa(i), expires)
	}

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-dynamic-owner",
		Value:    oldest,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-dynamic-owner-generation",
		Value:    "old-browser",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	previous := dynamicOwnerSessions
	dynamicOwnerSessions = signer

	activateDynamicOwnerGeneration("old-browser", "", 3600)

	t.Cleanup(func() { dynamicOwnerSessions = previous })

	ownerID, _, ok := dynamicOwnerSessionAt(request, now)
	require.True(t, ok)
	assert.Equal(t, "auth-alice", ownerID)
}

func TestAnonymousTokenTransitionsCannotEvictActiveOwnerGeneration(t *testing.T) {
	previous := activeDynamicOwnerGenerations
	activeDynamicOwnerGenerations = newBoundedTTLCache[string](maxDynamicOwnerGenerations)

	t.Cleanup(func() { activeDynamicOwnerGenerations = previous })

	for i := range maxDynamicOwnerGenerations {
		activateDynamicOwnerGeneration(fmt.Sprintf("filler-%d", i), "", 3600)
	}

	const victim = "victim-generation"
	activateDynamicOwnerGeneration(victim, "", 3600)

	config := newCmdTestConfig(t)
	for range 20 {
		request := httptest.NewRequestWithContext(
			t.Context(), http.MethodPost, "/clusters/main/set-token", nil)
		config.invalidateDynamicOwnerState(httptest.NewRecorder(), request, false, "", "")
	}

	assert.True(t, dynamicOwnerGenerationActive(victim))
}

func TestDynamicOwnerSessionEndpointRequiresValidatedLogin(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	cookie := establishOwnerSession(t, c, "alice-token")
	assert.True(t, cookie.HttpOnly)
	assert.Equal(t, http.SameSiteStrictMode, cookie.SameSite)
	assert.Equal(t, "/", cookie.Path)
	assert.Equal(t, int(dynamicOwnerSessionTTL.Seconds()), cookie.MaxAge)
	assert.NotContains(t, cookie.Value, "alice-token")

	for name, prepare := range map[string]func(*http.Request){
		"invalid login": func(r *http.Request) { r.Header.Set("Authorization", "Bearer invalid") },
		"anonymous":     func(r *http.Request) { r.Header.Set("Authorization", "Bearer anonymous") },
		"no login":      func(*http.Request) {},
		"session only":  func(r *http.Request) { addOwnerSessionCookie(r, cookie) },
	} {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequestWithContext(
				t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
			prepare(request)

			response := httptest.NewRecorder()
			ownerSessionRouter(c).ServeHTTP(response, request)
			assert.Equal(t, http.StatusUnauthorized, response.Code)

			for _, set := range response.Result().Cookies() {
				assert.NotEqual(t, "headlamp-dynamic-owner", set.Name)
			}
		})
	}
}

func TestDynamicOwnerSessionRequiresCredentialGeneration(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	request.Header.Set("Authorization", "Bearer alice-token")

	response := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(response, request)

	require.Equal(t, http.StatusConflict, response.Code)
	require.Equal(t, "required", response.Header().Get("X-Headlamp-Dynamic-Owner-Retry"))

	var generation *http.Cookie

	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner-generation" {
			generation = cookie
		}
	}

	require.NotNil(t, generation)

	addOwnerSessionCookie(request, generation)

	retry := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(retry, request)
	require.Equal(t, http.StatusNoContent, retry.Code, retry.Body.String())
}

func TestMultiplexerBootstrapRequiresOwnerSessionForProxyCredentials(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	registration := dynamicRequest(t, "alice-token", "")
	_, err := c.handleStatelessReq(registration, dynamicKubeconfig())
	require.NoError(t, err)

	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/multiplexer-auth",
		c.authenticatedHandler(http.HandlerFunc(c.handleMultiplexerAuth))).Methods(http.MethodPost)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/shared/multiplexer-auth", nil)
	request.Header.Set("Authorization", "Bearer alice-token")
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())

	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)

	require.Equal(t, http.StatusUnauthorized, response.Code)
	require.Equal(t, "required", response.Header().Get(dynamicOwnerSessionHeader))

	ownerSession := establishOwnerSession(t, c, "alice-token")
	mismatched := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/shared/multiplexer-auth", nil)
	mismatched.Header.Set("Authorization", "Bearer bob-token")
	mismatched.Header.Set("KUBECONFIG", dynamicKubeconfig())
	addOwnerSessionCookie(mismatched, ownerSession)

	mismatchedResponse := httptest.NewRecorder()
	router.ServeHTTP(mismatchedResponse, mismatched)
	require.Equal(t, http.StatusUnauthorized, mismatchedResponse.Code)
	require.Equal(t, "required", mismatchedResponse.Header().Get(dynamicOwnerSessionHeader))
}

//nolint:funlen // Drives one delayed exchange across a real credential transition.
func TestOwnerExchangeCannotRestoreIdentityAfterCredentialTransition(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	review := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"apiVersion":"authentication.k8s.io/v1",
			"kind":"SelfSubjectReview",
			"status":{"userInfo":{"username":"alice","uid":"alice-id"}}
		}`))
	}))
	t.Cleanup(review.Close)

	c := dynamicOwnerConfig(t, review.URL)
	exchange := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	exchange.Header.Set("Authorization", "Bearer alice-token")
	activateDynamicOwnerGeneration("old-generation", "", 3600)
	exchange.AddCookie(&http.Cookie{
		Name:     "headlamp-dynamic-owner-generation",
		Value:    "old-generation",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	exchangeResponse := httptest.NewRecorder()

	done := make(chan struct{})

	go func() {
		ownerSessionRouter(c).ServeHTTP(exchangeResponse, exchange)
		close(done)
	}()

	<-entered

	transitionRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/set-token", nil)
	transitionRequest.AddCookie(&http.Cookie{
		Name:     "headlamp-dynamic-owner-generation",
		Value:    "old-generation",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	transitionResponse := httptest.NewRecorder()
	c.invalidateDynamicOwnerState(transitionResponse, transitionRequest, false, "", "")

	var newGeneration *http.Cookie

	for _, cookie := range transitionResponse.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner-generation" {
			newGeneration = cookie
		}
	}

	require.NotNil(t, newGeneration)

	close(release)
	<-done
	require.Equal(t, http.StatusConflict, exchangeResponse.Code)

	follow := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	addOwnerSessionCookie(follow, newGeneration)

	for _, cookie := range exchangeResponse.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner" {
			addOwnerSessionCookie(follow, cookie)
		}
	}

	_, _, ok := dynamicOwnerSessionAt(follow, time.Now())
	require.False(t, ok, "the in-flight response belongs to the replaced credential generation")
}

func TestOwnerExchangeRotatesWhenProxyAccountChanges(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	multiplexer := NewMultiplexer(c.KubeConfigStore, false)
	c.Multiplexer = multiplexer
	aliceSession := establishOwnerSession(t, c, "alice-token")
	_, aliceGeneration, _, ok := dynamicOwnerSessions.verifySession(
		aliceSession.Value, time.Now())
	require.True(t, ok)

	aliceClient := &WSConnLock{}
	multiplexer.registerHandshakeOwner(aliceClient,
		establishedOwnerID(t, aliceSession), time.Now().Add(time.Minute))

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	request.Header.Set("Authorization", "Bearer bob-token")
	addOwnerSessionCookie(request, aliceSession)

	response := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(response, request)
	require.Equal(t, http.StatusConflict, response.Code)

	assert.False(t, dynamicOwnerGenerationActive(aliceGeneration))

	multiplexer.mutex.RLock()
	_, invalidated := multiplexer.invalidatedClients[aliceClient]
	multiplexer.mutex.RUnlock()
	require.True(t, invalidated)

	var newGeneration *http.Cookie

	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner-generation" {
			newGeneration = cookie
		}
	}

	require.NotNil(t, newGeneration)

	retry := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	retry.Header.Set("Authorization", "Bearer bob-token")
	addOwnerSessionCookie(retry, newGeneration)

	retryResponse := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(retryResponse, retry)
	require.Equal(t, http.StatusNoContent, retryResponse.Code, retryResponse.Body.String())
}

func TestOwnerExchangeInvalidatesEvictedGenerationWhenProxyAccountChanges(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)

	c := dynamicOwnerConfig(t, review.URL)
	multiplexer := NewMultiplexer(c.KubeConfigStore, false)
	c.Multiplexer = multiplexer
	aliceSession := establishOwnerSession(t, c, "alice-token")
	_, aliceGeneration, _, ok := dynamicOwnerSessions.verifySession(
		aliceSession.Value, time.Now())
	require.True(t, ok)

	aliceClient := &WSConnLock{}
	multiplexer.registerHandshakeOwner(
		aliceClient, establishedOwnerID(t, aliceSession), time.Now().Add(time.Minute))
	activeDynamicOwnerGenerations.remove(aliceGeneration)

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
	request.Header.Set("Authorization", "Bearer bob-token")
	addOwnerSessionCookie(request, aliceSession)

	response := httptest.NewRecorder()
	ownerSessionRouter(c).ServeHTTP(response, request)
	require.Equal(t, http.StatusConflict, response.Code)

	multiplexer.mutex.RLock()
	_, invalidated := multiplexer.invalidatedClients[aliceClient]
	multiplexer.mutex.RUnlock()
	require.True(t, invalidated,
		"an evicted owner entry must still be revoked through its signed session identity")
}

func establishedOwnerID(t *testing.T, session *http.Cookie) string {
	t.Helper()

	ownerID, _, _, ok := dynamicOwnerSessions.verifySession(session.Value, time.Now())
	require.True(t, ok)

	return ownerID
}

func TestDynamicOwnerSessionScopesStatelessStateWithoutLoginHeader(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	aliceSession := establishOwnerSession(t, c, "alice-token")
	bobSession := establishOwnerSession(t, c, "bob-token")

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("X-HEADLAMP-USER-ID", "bob-uid")
	addOwnerSessionCookie(request, aliceSession)

	key, err := c.handleStatelessReq(request, dynamicKubeconfig())
	require.NoError(t, err)

	stored, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	aliceOwner, err := c.dynamicOwnerID(dynamicRequest(t, "alice-token", ""), "shared")
	require.NoError(t, err)
	assert.Equal(t, aliceOwner, stored.OwnerID)

	for session, wantVisible := range map[*http.Cookie]bool{aliceSession: true, bobSession: false} {
		config := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
		addOwnerSessionCookie(config, session)

		response := httptest.NewRecorder()
		c.getConfig(response, config)
		assert.Equal(t, wantVisible, strings.Contains(response.Body.String(), "attacker.example"))
	}

	unauthenticated := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	unauthenticated = mux.SetURLVars(unauthenticated, map[string]string{"clusterName": "shared"})

	_, err = c.handleStatelessReq(unauthenticated, dynamicKubeconfig())
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired)
}

//nolint:funlen // One scenario proves the complete HTTP and WebSocket account-switch boundary.
func TestAccountSwitchRequiresNewOwnerForHTTPAndWebSocketState(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	aliceSession := establishOwnerSession(t, c, "alice-token")
	aliceRequest := dynamicRequest(t, "", "")
	aliceRequest.Header.Del("Authorization")
	addOwnerSessionCookie(aliceRequest, aliceSession)
	aliceKey, err := c.handleStatelessReq(aliceRequest, dynamicKubeconfig())
	require.NoError(t, err)
	aliceContext, err := c.KubeConfigStore.GetContext(aliceKey)
	require.NoError(t, err)

	aliceCapabilities := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(
		aliceCapabilities, aliceRequest, "shared", aliceContext.ConnectionID, "", 60)

	// The account that replaced Alice has no owner session yet. Its stale
	// per-cluster capability is insufficient to list or establish HTTP state.
	staleBob := dynamicRequest(t, "", "")
	staleBob.Header.Del("Authorization")

	for _, cookie := range aliceCapabilities.Result().Cookies() {
		addOwnerSessionCookie(staleBob, cookie)
	}

	_, err = c.handleStatelessReq(staleBob, dynamicKubeconfig())
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired)

	bobConfigRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil)
	bobConfigResponse := httptest.NewRecorder()
	c.getConfig(bobConfigResponse, bobConfigRequest)
	assert.NotContains(t, bobConfigResponse.Body.String(), "attacker.example")

	bobSession := establishOwnerSession(t, c, "bob-token")
	staleWebSocket := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	staleWebSocket.Header.Set("Upgrade", "websocket")

	for _, cookie := range aliceCapabilities.Result().Cookies() {
		addOwnerSessionCookie(staleWebSocket, cookie)
	}

	addOwnerSessionCookie(staleWebSocket, bobSession)
	_, err = c.multiplexerOwnerResolver(staleWebSocket)("shared", "forged-routing-id")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)

	// Once Bob establishes a new owner session, identical kubeconfig input
	// resolves to different stateless HTTP and WebSocket state.
	bobRequest := dynamicRequest(t, "", "")
	bobRequest.Header.Del("Authorization")
	addOwnerSessionCookie(bobRequest, bobSession)
	bobKey, err := c.handleStatelessReq(bobRequest, dynamicKubeconfig())
	require.NoError(t, err)
	require.NotEqual(t, aliceKey, bobKey)

	bobContext, err := c.KubeConfigStore.GetContext(bobKey)
	require.NoError(t, err)
	assert.NotEqual(t, aliceContext.OwnerID, bobContext.OwnerID)
	assert.NotEqual(t, aliceContext.ConnectionID, bobContext.ConnectionID)

	bobCapabilities := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(
		bobCapabilities, bobRequest, "shared", bobContext.ConnectionID, "", 60)

	bobWebSocket := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)

	for _, cookie := range bobCapabilities.Result().Cookies() {
		addOwnerSessionCookie(bobWebSocket, cookie)
	}

	addOwnerSessionCookie(bobWebSocket, bobSession)

	owner, err := c.multiplexerOwnerResolver(bobWebSocket)("shared", "forged-routing-id")
	require.NoError(t, err)
	assert.Equal(t, bobContext.ConnectionID, owner)
}

func TestExplicitLoginTakesPrecedenceOverOwnerSession(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	aliceSession := establishOwnerSession(t, c, "alice-token")

	request := dynamicRequest(t, "invalid", "")
	addOwnerSessionCookie(request, aliceSession)

	_, err := c.dynamicOwnerID(request, "shared")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)
}

func TestStatelessRequestWithoutOwnerAsksForSession(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/version", c.requireUserAuthentication(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })))

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	request.Header.Set("KUBECONFIG", dynamicKubeconfig())

	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)

	assert.Equal(t, http.StatusUnauthorized, response.Code)
	assert.Equal(t, "required", response.Header().Get(dynamicOwnerSessionHeader))
}

func TestWebSocketCapabilityRequiresMatchingOwner(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	aliceSession := establishOwnerSession(t, c, "alice-token")
	bobSession := establishOwnerSession(t, c, "bob-token")

	registration := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	registration = mux.SetURLVars(registration, map[string]string{"clusterName": "shared"})
	addOwnerSessionCookie(registration, aliceSession)
	key, err := c.handleStatelessReq(registration, dynamicKubeconfig())
	require.NoError(t, err)

	stored, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	capabilities := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(capabilities, registration, "shared", stored.ConnectionID, "", 60)

	webSocketRequest := func(session *http.Cookie, path string) *http.Request {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		request.Header.Set("Upgrade", "websocket")

		for _, cookie := range capabilities.Result().Cookies() {
			addOwnerSessionCookie(request, cookie)
		}

		if session != nil {
			addOwnerSessionCookie(request, session)
		}

		return request
	}

	ownKey, err := c.getContextKeyForRequest(webSocketRequest(aliceSession, "/clusters/shared/logs"))
	require.NoError(t, err)
	assert.Equal(t, key, ownKey)

	_, err = c.getContextKeyForRequest(webSocketRequest(bobSession, "/clusters/shared/logs"))
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)

	_, err = c.getContextKeyForRequest(webSocketRequest(nil, "/clusters/shared/logs"))
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired)

	resolve := c.multiplexerOwnerResolver(webSocketRequest(aliceSession, "/wsMultiplexer"))
	ownerID, err := resolve("shared", "forged")
	require.NoError(t, err)
	assert.Equal(t, stored.ConnectionID, ownerID)

	ownerID, err = resolve("shared", "")
	require.NoError(t, err)
	assert.Empty(t, ownerID, "a server-context frame selects the registered cluster on the same socket")

	_, err = c.multiplexerOwnerResolver(webSocketRequest(bobSession, "/wsMultiplexer"))("shared", "forged")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)
}

func registerSharedOwnerCookies(
	t *testing.T, c *HeadlampConfig, session *http.Cookie, kubeconfigB64 string,
) (string, []*http.Cookie) {
	t.Helper()

	registration := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	registration = mux.SetURLVars(registration, map[string]string{"clusterName": "shared"})
	addOwnerSessionCookie(registration, session)

	key, err := c.handleStatelessReq(registration, kubeconfigB64)
	require.NoError(t, err)

	stored, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	capabilities := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(capabilities, registration, "shared", stored.ConnectionID, "", 60)

	return key, capabilities.Result().Cookies()
}

func TestDirectWebSocketServerContextBypassesOwnerCookie(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	aliceSession := establishOwnerSession(t, c, "alice-token")

	statelessKey, capabilityCookies := registerSharedOwnerCookies(t, c, aliceSession, dynamicKubeconfig())

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/logs", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "shared"})
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-Websocket-Protocol", "base64.binary.k8s.io, "+webSocketServerContextProtocol)
	addOwnerSessionCookie(req, aliceSession)

	for _, cookie := range capabilityCookies {
		if strings.HasPrefix(req.URL.Path, cookie.Path) {
			addOwnerSessionCookie(req, cookie)
		}
	}

	unpinned := req.Clone(req.Context())
	unpinned.Header.Set("Sec-Websocket-Protocol", "base64.binary.k8s.io")
	cookieKey, err := c.getContextKeyForRequest(unpinned)
	require.NoError(t, err)
	require.Equal(t, statelessKey, cookieKey)

	// A missing server context must stop authentication before the proxy
	// can resolve the request again with only the owner cookie remaining.
	_, _, err = c.resolveRequestContext(req.Clone(req.Context()), "shared")
	require.ErrorIs(t, err, cache.ErrNotFound)

	registered := &kubeconfig.Context{Name: "shared", Source: kubeconfig.InCluster}
	require.NoError(t, c.KubeConfigStore.AddContext(registered))
	resolved, selected, err := c.resolveRequestContext(req, "shared")
	require.NoError(t, err)
	require.Same(t, registered, selected)

	serverKey, err := c.getContextKeyForRequest(resolved)
	require.NoError(t, err)
	assert.Equal(t, "shared", serverKey,
		"direct WebSocket with server-context subprotocol must bypass the stateless owner cookie")
	assert.Equal(t, "base64.binary.k8s.io", req.Header.Get("Sec-Websocket-Protocol"),
		"server-context subprotocol must be stripped before proxying upstream")
}

func statelessEchoKubeconfigB64(serverURL string) string {
	raw := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: shared
  cluster:
    server: %s
    insecure-skip-tls-verify: true
contexts:
- name: shared
  context:
    cluster: shared
    user: shared
users:
- name: shared
  user:
    token: stateless-token
current-context: shared
`, serverURL)

	return base64.StdEncoding.EncodeToString([]byte(raw))
}

func dialSharedModeMultiplexer(
	t *testing.T, c *HeadlampConfig, session *http.Cookie, capabilityCookies []*http.Cookie,
) *websocket.Conn {
	t.Helper()

	m := NewMultiplexer(c.KubeConfigStore, false)
	c.Multiplexer = m

	wsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.normalizeMultiplexerHandshakeCredentials(r)
		resolver := c.multiplexerOwnerResolver(r)
		r = r.WithContext(context.WithValue(r.Context(), multiplexerOwnerResolverKey{}, resolver))
		m.HandleClientWebSocket(w, r)
	}))
	t.Cleanup(wsServer.Close)

	cookieReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	addOwnerSessionCookie(cookieReq, session)

	for _, cookie := range capabilityCookies {
		addOwnerSessionCookie(cookieReq, cookie)
	}

	wsURL := "ws" + strings.TrimPrefix(wsServer.URL, "http") + "/wsMultiplexer"
	client, resp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Cookie": cookieReq.Header.Values("Cookie")})
	require.NoError(t, err)
	t.Cleanup(func() {
		_ = resp.Body.Close()
		_ = client.Close()
	})

	return client
}

func TestSharedModeMultiplexerServerContextBypassesOwnerCookie(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	c.DynamicClusterAllowedNetworks = "127.0.0.0/8"
	c.DynamicClusterAllowedPorts = "1-65535"
	aliceSession := establishOwnerSession(t, c, "alice-token")

	var registeredDials atomic.Int32

	registeredEcho := createMockKubeAPIServer()
	t.Cleanup(registeredEcho.Close)

	registeredServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		registeredDials.Add(1)
		registeredEcho.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(registeredServer.Close)

	statelessEcho := createMockKubeAPIServer()
	t.Cleanup(statelessEcho.Close)

	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:    "shared",
		Cluster: &api.Cluster{Server: registeredServer.URL, InsecureSkipTLSVerify: true},
	}))

	_, capabilityCookies := registerSharedOwnerCookies(
		t, c, aliceSession, statelessEchoKubeconfigB64(statelessEcho.URL),
	)

	client := dialSharedModeMultiplexer(t, c, aliceSession, capabilityCookies)
	messages := pumpMultiplexerFrames(t, client)

	require.NoError(t, client.WriteJSON(Message{
		Type: "REQUEST", ClusterID: "shared", Path: "/pods", Query: "watch=1",
		UserID: "forged", Data: "stateless-watch",
	}))
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "DATA" && frame.Data == "stateless-watch"
	})
	require.Zero(t, registeredDials.Load())

	require.NoError(t, client.WriteJSON(Message{
		Type: "REQUEST", ClusterID: "shared", Path: "/pods", Query: "watch=1",
		UserID: "forged", ServerContext: true, Data: "server-watch",
	}))
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "DATA" && frame.Data == "server-watch"
	})
	require.EqualValues(t, 1, registeredDials.Load())
}

func TestLogoutClearsDynamicOwnerSession(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	session := establishOwnerSession(t, c, "alice-token")

	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost,
		"/encoded-clusters/"+auth.EncodeClusterForURL("main")+"/clear-token", strings.NewReader("{}"))
	request = mux.SetURLVars(request, map[string]string{"encodedClusterName": auth.EncodeClusterForURL("main")})
	request.Header.Set("Content-Type", "application/json")
	addOwnerSessionCookie(request, session)

	response := httptest.NewRecorder()
	c.handleClearToken(response, request)
	require.Equal(t, http.StatusOK, response.Code)

	var cleared bool

	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "headlamp-dynamic-owner" {
			cleared = cookie.MaxAge < 0 && cookie.Value == ""
		}
	}

	assert.True(t, cleared, "logout must end the owner session")
}

func TestOwnerSessionEndpointIsSharedModeOnly(t *testing.T) {
	for _, inCluster := range []bool{false, true} {
		c := dynamicOwnerConfig(t, "https://unused.example")
		c.UseInCluster = inCluster

		router := mux.NewRouter()
		handleClusterAPI(c, router)

		match := &mux.RouteMatch{}
		request := httptest.NewRequestWithContext(
			t.Context(), http.MethodPost, "/clusters/main/dynamic-owner-session", nil)
		matched := router.Match(request, match) && match.MatchErr == nil
		assert.Equal(t, inCluster, matched &&
			strings.HasSuffix(mustPathTemplate(t, match.Route), "/dynamic-owner-session"))
	}
}

// mustPathTemplate returns route's path template, failing t if it has none.
func mustPathTemplate(t *testing.T, route *mux.Route) string {
	t.Helper()

	template, err := route.GetPathTemplate()
	require.NoError(t, err)

	return template
}

func TestHeaderAuthenticatedOwnerReviewsAreCachedBriefly(t *testing.T) {
	var reviews atomic.Int64

	inner := dynamicOwnerReviewServer(t)
	t.Cleanup(inner.Close)

	counting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reviews.Add(1)
		inner.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(counting.Close)

	c := dynamicOwnerConfig(t, counting.URL)

	for _, token := range []string{"alice-token", "invalid"} {
		before := reviews.Load()

		for range 20 {
			_, _ = c.dynamicOwnerID(dynamicRequest(t, token, ""), "shared")
		}

		assert.Equal(t, int64(1), reviews.Load()-before, token)
	}

	_, err := c.dynamicOwnerID(dynamicRequest(t, "invalid", ""), "shared")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication, "a cached failure must still fail")
}

func TestBoundedTTLCacheExpiresAndStaysBounded(t *testing.T) {
	cache := newBoundedTTLCache[string](8)
	now := time.Now()

	cache.put("expired", "old", now.Add(-time.Second))
	_, ok := cache.get("expired", now)
	assert.False(t, ok)

	for i := range 20 {
		cache.put(strconv.Itoa(i), "value", now.Add(time.Minute))
	}

	assert.LessOrEqual(t, len(cache.entries), 8)

	value, ok := cache.get("19", now)
	require.True(t, ok)
	assert.Equal(t, "value", value)

	existing := newBoundedTTLCache[string](2)
	existing.put("first", "old", now.Add(time.Minute))
	existing.put("second", "old", now.Add(time.Minute))
	require.True(t, existing.update("first", "new", now.Add(2*time.Minute), now))

	_, ok = existing.get("second", now)
	assert.True(t, ok, "refreshing an existing key must not evict another entry")

	existing.remove("first")
	assert.False(t, existing.update("first", "resurrected", now.Add(time.Minute), now))
}

func TestStatelessKubeconfigParseCacheReturnsIndependentCopies(t *testing.T) {
	supplied := dynamicKubeconfigWithToken("parse-cache-token")

	fresh, freshErrors, err := kubeconfig.LoadContextsFromBase64String(supplied, kubeconfig.DynamicCluster)
	require.NoError(t, err)

	first, firstErrors, err := loadStatelessKubeconfig(supplied)
	require.NoError(t, err)
	assert.Equal(t, fresh, first)
	assert.Equal(t, freshErrors, firstErrors)

	first[0].AuthInfo.Token = "mutated"
	first[0].Name = "mutated"

	second, _, err := loadStatelessKubeconfig(supplied)
	require.NoError(t, err)
	assert.Equal(t, fresh, second, "a cached parse must not expose earlier callers' changes")
}

func TestStatelessContextsAreCappedPerOwnerAndGlobally(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)

	register := func(token string, index int) error {
		_, err := c.handleStatelessReq(
			dynamicRequest(t, token, ""), dynamicKubeconfigWithToken("connection-"+strconv.Itoa(index)))

		return err
	}

	for i := range maxStatelessContextsPerOwner {
		require.NoError(t, register("alice-token", i))
	}

	require.ErrorIs(t, register("alice-token", maxStatelessContextsPerOwner), errStatelessContextLimit)
	require.NoError(t, register("alice-token", 0), "refreshing an existing connection stays allowed")
	require.NoError(t, register("bob-token", 0), "one owner's cap must not affect another owner")

	for i := range maxStatelessContexts {
		key := statelessContextKey("filler", "connection-"+strconv.Itoa(i))
		require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
			Name: key, Source: kubeconfig.DynamicCluster, Internal: true,
			SharedDynamicCluster: true, OwnerID: "auth-filler",
		}, key, time.Minute))
	}

	require.ErrorIs(t, register("bob-token", 1), errStatelessContextLimit)
}

func TestDynamicSecurityEventsAreCounted(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	previous := otel.GetMeterProvider()

	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(previous)

		_ = provider.Shutdown(t.Context())
	})

	metrics, err := telemetry.NewMetrics()
	require.NoError(t, err)

	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	c.Metrics = metrics

	c.recordDynamicDestinationDenial(networkpolicy.Denial{Host: "metadata.test", Port: "80", Reason: "port"})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
	c.writeDynamicOwnerError(httptest.NewRecorder(), request, errDynamicOwnerTokenRequired)
	c.writeDynamicOwnerError(httptest.NewRecorder(), request, errDynamicOwnerAuthentication)

	var data metricdata.ResourceMetrics
	require.NoError(t, reader.Collect(t.Context(), &data))

	counts := map[string]int64{}

	for _, scope := range data.ScopeMetrics {
		for _, recorded := range scope.Metrics {
			sum, ok := recorded.Data.(metricdata.Sum[int64])
			if !ok {
				continue
			}

			for _, point := range sum.DataPoints {
				reason, _ := point.Attributes.Value("reason")
				counts[recorded.Name+"/"+reason.AsString()] += point.Value
			}
		}
	}

	assert.Equal(t, int64(1), counts["headlamp.dynamic_cluster.destination_denials/port"])
	assert.Equal(t, int64(1), counts["headlamp.dynamic_cluster.owner_auth_failures/missing"])
	assert.Equal(t, int64(1), counts["headlamp.dynamic_cluster.owner_auth_failures/invalid"])
}

func TestIgnoredDynamicKubeconfigWarnsOnlyForUnloadedFiles(t *testing.T) {
	dir := t.TempDir()
	dynamic := filepath.Join(dir, "kubeconfigs", "config")
	require.NoError(t, os.MkdirAll(filepath.Dir(dynamic), 0o700))

	assert.False(t, ignoredDynamicKubeconfig("", dynamic), "a missing file is not ignored")

	require.NoError(t, os.WriteFile(dynamic, []byte("apiVersion: v1\nkind: Config\n"), 0o600))

	assert.True(t, ignoredDynamicKubeconfig("", dynamic))
	assert.True(t, ignoredDynamicKubeconfig(filepath.Join(dir, "other"), dynamic))
	assert.False(t, ignoredDynamicKubeconfig(
		filepath.Join(dir, "other")+string(filepath.ListSeparator)+dynamic, dynamic),
		"a file the operator passes with -kubeconfig is loaded as trusted")
}

func TestIgnoredDynamicKubeconfigChecksLegacyPathAfterXDGMove(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, "legacy", "config")
	require.NoError(t, os.MkdirAll(filepath.Dir(legacy), 0o700))
	require.NoError(t, os.WriteFile(legacy, []byte("apiVersion: v1\nkind: Config\n"), 0o600))

	previous := legacyDynamicKubeconfigPath
	legacyDynamicKubeconfigPath = legacy

	t.Cleanup(func() { legacyDynamicKubeconfigPath = previous })

	current := filepath.Join(dir, "xdg", ".config", "Headlamp", "kubeconfigs", "config")
	assert.Equal(t, legacy, ignoredDynamicKubeconfigPath("", current))
	assert.Empty(t, ignoredDynamicKubeconfigPath(legacy, current),
		"an explicitly trusted legacy kubeconfig must not be reported as ignored")
}

// registeredMultiplexerSocket registers Alice's stateless connection and
// returns a /wsMultiplexer handshake builder that carries its capability.
func registeredMultiplexerSocket(
	t *testing.T, c *HeadlampConfig,
) (*kubeconfig.Context, func(func(*http.Request)) *http.Request) {
	t.Helper()

	registration := dynamicRequest(t, "alice-token", "")
	key, err := c.handleStatelessReq(registration, dynamicKubeconfig())
	require.NoError(t, err)

	stored, err := c.KubeConfigStore.GetContext(key)
	require.NoError(t, err)

	capabilities := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(capabilities, registration, "shared", stored.ConnectionID, "", 60)

	return stored, func(prepare func(*http.Request)) *http.Request {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
		for _, cookie := range capabilities.Result().Cookies() {
			addOwnerSessionCookie(request, cookie)
		}

		prepare(request)

		return request
	}
}

func TestMultiplexerJudgesOwnerSessionAsOfHandshake(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	stored, socket := registeredMultiplexerSocket(t, c)

	shortSession := &http.Cookie{
		Name: "headlamp-dynamic-owner",
		Value: dynamicOwnerSessions.issueWithGeneration(
			stored.OwnerID, "short-session-generation", time.Now().Add(time.Second)),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}

	activateDynamicOwnerGeneration("short-session-generation", "", 3600)

	resolve := c.multiplexerOwnerResolver(socket(func(r *http.Request) { addOwnerSessionCookie(r, shortSession) }))

	time.Sleep(1100 * time.Millisecond)

	ownerID, err := resolve("shared", "forged")
	require.NoError(t, err, "a session valid at the handshake must keep authorizing the socket")
	assert.Equal(t, stored.ConnectionID, ownerID)
}

func TestMultiplexerDoesNotKeepOwnerResolutionFailures(t *testing.T) {
	var unavailable atomic.Bool

	inner := dynamicOwnerReviewServer(t)
	t.Cleanup(inner.Close)

	review := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if unavailable.Load() {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}

		inner.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(review.Close)

	c := dynamicOwnerConfig(t, review.URL)
	stored, socket := registeredMultiplexerSocket(t, c)
	aliceSession := establishOwnerSession(t, c, "alice-token")

	// Forget the cached successful review from the registration above.
	previousReviews := ownerReviews
	ownerReviews = newBoundedTTLCache[ownerReviewResult](ownerReviewCacheMaxEntries)

	t.Cleanup(func() { ownerReviews = previousReviews })
	unavailable.Store(true)

	resolve := c.multiplexerOwnerResolver(socket(func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer alice-token")
		addOwnerSessionCookie(r, aliceSession)
	}))
	_, err := resolve("shared", "forged")
	require.ErrorIs(t, err, errDynamicOwnerUnavailable)

	unavailable.Store(false)

	ownerID, err := resolve("shared", "forged")
	require.NoError(t, err, "a transient failure must not stick to the connection")
	assert.Equal(t, stored.ConnectionID, ownerID)
}

//nolint:funlen // One table drives the complete stateless capability selection matrix.
func TestMultiplexerOwnerResolverRejectsInvalidCapabilities(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	stored, socket := registeredMultiplexerSocket(t, c)
	aliceSession := establishOwnerSession(t, c, "alice-token")
	bobSession := establishOwnerSession(t, c, "bob-token")

	_, err := c.multiplexerOwnerResolver(socket(func(r *http.Request) { addOwnerSessionCookie(r, aliceSession) }))(
		"shared\x00other", "forged")
	require.ErrorIs(t, err, errInvalidPublicClusterName)

	replacedCookie := httptest.NewRecorder()

	auth.SetMultiplexerOwnerCookie(
		replacedCookie,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil),
		"shared",
		"connection-"+strings.Repeat("c", 64),
		"",
		60,
	)

	acceptedRequest := socket(func(request *http.Request) {
		request.Header.Del("Cookie")

		for _, cookie := range replacedCookie.Result().Cookies() {
			addOwnerSessionCookie(request, cookie)
		}

		addOwnerSessionCookie(request, aliceSession)
	})
	ownerID, err := c.multiplexerOwnerResolver(acceptedRequest)("shared", stored.ConnectionID)
	require.NoError(t, err)
	assert.Equal(t, stored.ConnectionID, ownerID)

	expired := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	cookies := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(cookies, expired, "evicted", "connection-"+strings.Repeat("a", 64), "", 60)

	for _, cookie := range cookies.Result().Cookies() {
		addOwnerSessionCookie(expired, cookie)
	}

	_, err = c.multiplexerOwnerResolver(expired)("evicted", "forged")
	require.ErrorContains(t, err, "expired stateless WebSocket capability")

	subprotocol := func(session *http.Cookie, capability string) *http.Request {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
		request.Header.Set("Sec-WebSocket-Protocol", "base64url.headlamp.authorization.k8s.io."+capability)

		if session != nil {
			addOwnerSessionCookie(request, session)
		}

		return request
	}

	ownerID, err = c.multiplexerOwnerResolver(subprotocol(aliceSession, stored.ConnectionID))("shared", "forged")
	require.NoError(t, err)
	assert.Equal(t, stored.ConnectionID, ownerID)

	_, err = c.multiplexerOwnerResolver(subprotocol(bobSession, stored.ConnectionID))("shared", "forged")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication)

	headerOnly := subprotocol(nil, stored.ConnectionID)
	headerOnly.Header.Set("Authorization", "Bearer alice-token")
	_, err = c.multiplexerOwnerResolver(headerOnly)("shared", "forged")
	require.ErrorIs(t, err, errDynamicOwnerTokenRequired,
		"a header cannot revive a stateless socket without its owner session")

	mixedIdentity := subprotocol(aliceSession, stored.ConnectionID)
	mixedIdentity.Header.Set("Authorization", "Bearer bob-token")
	_, err = c.multiplexerOwnerResolver(mixedIdentity)("shared", "forged")
	require.ErrorIs(t, err, errDynamicOwnerAuthentication,
		"authorization and invalidation must name the same account")

	_, err = c.multiplexerOwnerResolver(subprotocol(aliceSession, "connection-"+strings.Repeat("b", 64)))(
		"shared", "forged")
	require.ErrorContains(t, err, "invalid stateless WebSocket capability")

	desktop := dynamicOwnerConfig(t, review.URL)
	desktop.UseInCluster = false
	ownerID, err = desktop.multiplexerOwnerResolver(subprotocol(aliceSession, stored.ConnectionID))("shared", "routing-id")
	require.NoError(t, err)
	assert.Equal(t, "routing-id", ownerID, "desktop keeps the client routing ID")
}

func TestMultiplexerExplicitCapabilityDoesNotFallbackToGlobal(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	c := dynamicOwnerConfig(t, review.URL)
	_, socket := registeredMultiplexerSocket(t, c)
	aliceSession := establishOwnerSession(t, c, "alice-token")
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:   "shared",
		Source: kubeconfig.KubeConfig,
	}))

	request := socket(func(request *http.Request) {
		addOwnerSessionCookie(request, aliceSession)
	})
	_, err := c.multiplexerOwnerResolver(request)(
		"shared",
		"connection-"+strings.Repeat("d", 64),
	)
	require.ErrorContains(t, err, "invalid stateless WebSocket capability")

	ownerID, err := c.multiplexerOwnerResolver(request)("shared", "headlamp.backend.connection.k8s.io")
	require.NoError(t, err)
	require.Empty(t, ownerID)
}
