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

//nolint:testpackage // Tests private cached session state through the production HTTP handler.
package portforward

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/tools/clientcmd/api"
)

type portForwardTestAPI struct {
	server *httptest.Server
	calls  atomic.Int32
}

func newPortForwardTestAPI(t *testing.T) *portForwardTestAPI {
	t.Helper()

	apiServer := &portForwardTestAPI{}
	apiServer.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiServer.calls.Add(1)
		w.Header().Set("Content-Type", "application/json")

		if r.URL.Path != "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			// Start-path tests deliberately stop before allocating a real forward.
			http.Error(w, "permission denied", http.StatusForbidden)
			return
		}

		user := authenticationv1.UserInfo{Username: "alice", UID: "alice-id"}

		switch r.Header.Get("Authorization") {
		case "Bearer alice", "Bearer alice-refreshed":
		case "Bearer bob":
			user = authenticationv1.UserInfo{Username: "bob", UID: "bob-id"}
		case "Bearer recreated-alice":
			user.UID = "new-alice-id"
		case "Bearer anonymous":
			user.Username = "system:anonymous"
		case "Bearer unavailable":
			http.Error(w, "authentication unavailable", http.StatusServiceUnavailable)
			return
		default:
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		review := authenticationv1.SelfSubjectReview{}
		review.APIVersion = "authentication.k8s.io/v1"
		review.Kind = "SelfSubjectReview"
		review.Status.UserInfo = user
		require.NoError(t, json.NewEncoder(w).Encode(review))
	}))
	t.Cleanup(apiServer.server.Close)

	return apiServer
}

func portForwardTestStore(t *testing.T, upstream string) kubeconfig.ContextStore {
	t.Helper()

	store := kubeconfig.NewContextStore()
	for _, name := range []string{"shared", "shared-extra", "shared\x00stateless-user"} {
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name: name, Source: kubeconfig.KubeConfig,
			Cluster:     &api.Cluster{Server: upstream, InsecureSkipTLSVerify: true},
			KubeContext: &api.Context{Cluster: name, AuthInfo: name}, AuthInfo: &api.AuthInfo{},
		}))
	}

	return store
}

func TestPortForwardUnknownProvenanceRequiresDesktopTrust(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	kContext, err := store.GetContext("shared")
	require.NoError(t, err)

	kContext.Source = 0
	kContext.AuthInfo.TokenFile = filepath.Join(t.TempDir(), "local-token")
	require.NoError(t, os.WriteFile(kContext.AuthInfo.TokenFile, []byte("alice"), 0o600))

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	for _, allowLocalCredentials := range []bool{false, true} {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		response := httptest.NewRecorder()
		before := upstream.calls.Load()

		RequestHandler(store, sessions, false, allowLocalCredentials, "shared", response, request)

		if allowLocalCredentials {
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())
			require.Equal(t, before+1, upstream.calls.Load())
		} else {
			require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
			require.Equal(t, before, upstream.calls.Load())
		}
	}
}

func portForwardTestRequest(t *testing.T, server, method, path, token, body string) (int, string) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), method, server+path, strings.NewReader(body))
	require.NoError(t, err)

	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}

	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)

	defer func() { _ = response.Body.Close() }()

	data, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	return response.StatusCode, string(data)
}

func testPortForwardOwnerKey(t *testing.T, store kubeconfig.ContextStore,
	contextKey string, user authenticationv1.UserInfo,
) string {
	t.Helper()

	kContext, err := store.GetContext(contextKey)
	require.NoError(t, err)

	return portForwardOwnerKey(contextKey, kContext.Cluster, user)
}

// TestPortForwardExchangesRequestToken checks that with a token exchange, as
// for STS, the SelfSubjectReview, and so the session owner, use the exchanged
// token, and that a started forward gets a token source that exchanges the
// original token again, as the exchanged one can expire while it runs.
func TestPortForwardExchangesRequestToken(t *testing.T) { //nolint:funlen // Exchange, start and renewal.
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var exchanged []string

	exchange := TokenExchange(func(_ context.Context, token string) (string, error) {
		exchanged = append(exchanged, token)
		if token != "subject" {
			return "", errors.New("rejected")
		}

		return "alice", nil
	})

	serve := func(token string) *httptest.ResponseRecorder {
		request := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request.Header.Set("Authorization", "Bearer "+token)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		response := httptest.NewRecorder()

		RequestHandler(store, sessions, false, false, "shared", response, request)

		return response
	}

	// The cluster only accepts alice's exchanged token.
	response := serve("subject")
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	require.Equal(t, []string{"subject"}, exchanged)

	response = serve("rejected")
	require.NotEqual(t, http.StatusOK, response.Code)
	require.Contains(t, response.Body.String(), "STS token exchange failed")

	// A forward's cluster requests exchange the original token again, as they
	// can outlive the exchanged one. The test cluster stops this one before it
	// allocates a real forward.
	exchanged = nil
	start := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodPost,
		"/clusters/shared/portforward", strings.NewReader(`{"namespace":"default","pod":"web","targetPort":"80"}`))
	start.Header.Set("Authorization", "Bearer subject")
	start = mux.SetURLVars(start, map[string]string{"clusterName": "shared"})
	RequestHandler(store, sessions, false, false, "shared", httptest.NewRecorder(), start)
	require.Greater(t, len(exchanged), 1, "the forward should get a token source")

	request := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodPost,
		"/clusters/shared/portforward", nil)
	request.Header.Set("Cookie", "headlamp-auth-shared.0=subject")

	exchangedRequest, token, err := exchangeRequestToken(request, "subject")
	require.NoError(t, err)
	require.Equal(t, "alice", token)
	require.Equal(t, "Bearer alice", exchangedRequest.Header.Get("Authorization"))
	require.Empty(t, exchangedRequest.Header.Get("Cookie"))
	require.NotEmpty(t, request.Header.Get("Cookie"), "the original request should be unchanged")

	tokenSource := requestTokenSource(exchangedRequest.Context())
	require.NotNil(t, tokenSource)

	exchanged = nil
	token, err = tokenSource(t.Context())
	require.NoError(t, err)
	require.Equal(t, "alice", token)
	require.Equal(t, []string{"subject"}, exchanged)
}

// TestPortForwardStartKeepsExchangeErrorStatus checks that an exchange the STS
// rejects while the forward starts, after the request's own exchange worked,
// gets the exchange's status and a generic message rather than a 500.
func TestPortForwardStartKeepsExchangeErrorStatus(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var exchanges int

	exchange := TokenExchange(func(_ context.Context, _ string) (string, error) {
		exchanges++
		if exchanges == 1 {
			return "alice", nil
		}

		return "", &auth.STSError{StatusCode: http.StatusUnauthorized, Message: "STS token exchange failed"}
	})

	start := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodPost,
		"/clusters/shared/portforward", strings.NewReader(`{"namespace":"default","pod":"web","targetPort":"80"}`))
	start.Header.Set("Authorization", "Bearer subject")
	start = mux.SetURLVars(start, map[string]string{"clusterName": "shared"})
	response := httptest.NewRecorder()

	RequestHandler(store, sessions, false, false, "shared", response, start)

	require.Greater(t, exchanges, 1, "the forward's start should exchange the token again")
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	require.Equal(t, "STS token exchange failed\n", response.Body.String())
}

// TestPortForwardDialKeepsExchangeErrorStatus checks that an exchange the STS
// rejects when the forward dials, after the request's own exchange and the
// permission review worked, gets the exchange's status rather than a 500, though
// client-go reports the failed dial as text.
func TestPortForwardDialKeepsExchangeErrorStatus(t *testing.T) {
	var reviewed atomic.Bool

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		switch r.URL.Path {
		case "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			review := authenticationv1.SelfSubjectReview{}
			review.APIVersion, review.Kind = "authentication.k8s.io/v1", "SelfSubjectReview"
			review.Status.UserInfo = authenticationv1.UserInfo{Username: "alice", UID: "alice-id"}
			assert.NoError(t, json.NewEncoder(w).Encode(review))
		case "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews":
			review := authorizationv1.SelfSubjectAccessReview{}
			review.APIVersion, review.Kind = "authorization.k8s.io/v1", "SelfSubjectAccessReview"
			review.Status.Allowed = true

			reviewed.Store(true)
			assert.NoError(t, json.NewEncoder(w).Encode(review))
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	t.Cleanup(upstream.Close)

	store := portForwardTestStore(t, upstream.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	// The STS turns the token down once the permission review is done, so for the dial.
	exchange := TokenExchange(func(context.Context, string) (string, error) {
		if reviewed.Load() {
			return "", &auth.STSError{StatusCode: http.StatusForbidden, Message: "STS token exchange failed"}
		}

		return "alice", nil
	})

	start := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodPost,
		"/clusters/shared/portforward", strings.NewReader(`{"namespace":"default","pod":"web","targetPort":"80"}`))
	start.Header.Set("Authorization", "Bearer subject")
	start = mux.SetURLVars(start, map[string]string{"clusterName": "shared"})
	response := httptest.NewRecorder()

	RequestHandler(store, sessions, false, false, "shared", response, start)

	require.True(t, reviewed.Load(), "the forward should get past the permission review")
	require.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
	require.Equal(t, "STS token exchange failed\n", response.Body.String())
}

// TestRecordSTSErrorsKeepsTheLatestOutcome checks that the recorder holds the STS
// error of the token source's latest call only, so a later success clears it.
func TestRecordSTSErrorsKeepsTheLatestOutcome(t *testing.T) {
	stsErr := &auth.STSError{StatusCode: http.StatusUnauthorized, Message: "STS token exchange failed"}

	var (
		next error
		last atomic.Pointer[auth.STSError]
	)

	tokenSource := recordSTSErrors(func(context.Context) (string, error) {
		return "token", next
	}, &last)

	next = fmt.Errorf("getting token: %w", stsErr)
	_, err := tokenSource(t.Context())
	require.Error(t, err)
	require.Same(t, stsErr, last.Load())

	next = errors.New("connection refused")
	_, err = tokenSource(t.Context())
	require.Error(t, err)
	require.Nil(t, last.Load(), "a later failure of another kind should clear the STS error")

	next = fmt.Errorf("getting token: %w", stsErr)
	_, _ = tokenSource(t.Context())
	next = nil
	_, err = tokenSource(t.Context())
	require.NoError(t, err)
	require.Nil(t, last.Load(), "a later success should clear the STS error")
}

// TestPortForwardDoesNotExchangeOtherAuthorizationSchemes checks that the
// credentials of a non-Bearer scheme aren't sent to the STS, while a bare token,
// as an auth proxy header can hold, still is.
func TestPortForwardDoesNotExchangeOtherAuthorizationSchemes(t *testing.T) {
	var exchanged []string

	exchange := TokenExchange(func(_ context.Context, token string) (string, error) {
		exchanged = append(exchanged, token)

		return "exchanged", nil
	})

	exchangeAuthorization := func(authorization string) error {
		request := httptest.NewRequestWithContext(WithTokenExchange(t.Context(), exchange), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request.Header.Set("Authorization", authorization)

		_, _, err := exchangeRequestToken(request, auth.BearerTokenValue(authorization))

		return err
	}

	err := exchangeAuthorization("Basic dXNlcjpwYXNz")
	require.Error(t, err)
	require.Equal(t, http.StatusUnauthorized, auth.GetSTSErrorStatusCode(err))
	require.Empty(t, exchanged)

	require.NoError(t, exchangeAuthorization("bare-token"))
	require.NoError(t, exchangeAuthorization("Bearer bearer-token"))
	require.Equal(t, []string{"bare-token", "bearer-token"}, exchanged)
}

//nolint:funlen // Exercises real HTTP requests, upstream authentication, and session-control isolation together.
func TestPortForwardAuthenticatedOwnershipEndToEnd(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	ownerKey := testPortForwardOwnerKey(t, store, "shared", authenticationv1.UserInfo{Username: "alice", UID: "alice-id"})
	closed := make(chan struct{})
	victim := portForward{
		ID: "victim", Cluster: "shared", cacheKey: ownerKey, Pod: "private-pod",
		Namespace: "private", Status: RUNNING, closeChan: closed,
	}
	portforwardstore(sessions, victim)
	legacy := victim
	legacy.ID, legacy.cacheKey = "unowned-legacy", "shared"
	portforwardstore(sessions, legacy)

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/portforward").Handler(
		auth.NewBackendTokenMiddleware(true)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			RequestHandler(store, sessions, false, false, mux.Vars(r)["clusterName"], w, r)
		})))
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	for _, token := range []string{"", "forged", "expired", "anonymous", "bob", "recreated-alice"} {
		t.Run("unrelated-"+token, func(t *testing.T) {
			status, body := portForwardTestRequest(t, server.URL, http.MethodGet,
				"/clusters/shared/portforward/list", token, "")
			if token == "bob" || token == "recreated-alice" {
				require.Equal(t, http.StatusOK, status)
				require.JSONEq(t, "[]", body)
			} else {
				require.Equal(t, http.StatusUnauthorized, status)
			}

			require.NotContains(t, body, "private-pod")

			status, _ = portForwardTestRequest(t, server.URL, http.MethodGet,
				"/clusters/shared/portforward?id=victim", token, "")
			require.NotEqual(t, http.StatusOK, status)

			for _, stop := range []string{"true", "false"} {
				status, _ = portForwardTestRequest(t, server.URL, http.MethodDelete,
					"/clusters/shared/portforward", token, `{"id":"victim","stopOrDelete":`+stop+`}`)
				require.NotEqual(t, http.StatusOK, status)
			}

			select {
			case <-closed:
				t.Fatal("unrelated caller stopped victim's session")
			default:
			}

			got, err := getPortForwardByID(sessions, ownerKey, victim.ID)
			require.NoError(t, err)
			require.Equal(t, RUNNING, got.Status)
		})
	}

	for _, cluster := range []string{"shared-extra", "shared%00stateless-user"} {
		status, body := portForwardTestRequest(t, server.URL, http.MethodGet,
			"/clusters/"+cluster+"/portforward/list", "alice", "")
		require.Equal(t, http.StatusOK, status)
		require.JSONEq(t, "[]", body)
	}

	status, body := portForwardTestRequest(t, server.URL, http.MethodGet,
		"/clusters/shared/portforward/list", "alice-refreshed", "")
	require.Equal(t, http.StatusOK, status)
	require.Contains(t, body, "private-pod")
	require.NotContains(t, body, "unowned-legacy")
	require.NotContains(t, body, ownerKey)

	status, _ = portForwardTestRequest(t, server.URL, http.MethodGet,
		"/clusters/shared/portforward?id=victim", "alice", "")
	require.Equal(t, http.StatusOK, status)
	status, _ = portForwardTestRequest(t, server.URL, http.MethodDelete,
		"/clusters/shared/portforward", "alice-refreshed", `{"id":"victim","stopOrDelete":true}`)
	require.Equal(t, http.StatusOK, status)

	select {
	case <-closed:
	default:
		t.Fatal("owner did not stop its session")
	}

	status, _ = portForwardTestRequest(t, server.URL, http.MethodDelete,
		"/clusters/shared/portforward", "alice", `{"id":"victim","stopOrDelete":false}`)
	require.Equal(t, http.StatusOK, status)

	_, err := getPortForwardByID(sessions, ownerKey, victim.ID)
	require.Error(t, err)
}

func TestPortForwardAuthenticationFailsClosed(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-launch-token")

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/portforward").Handler(
		auth.NewBackendTokenMiddleware(false)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			RequestHandler(store, sessions, false, false, "shared", w, r)
		})))
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	status, _ := portForwardTestRequest(t, server.URL, http.MethodGet,
		"/clusters/shared/portforward/list", "alice", "")
	require.Equal(t, http.StatusForbidden, status)
	require.Zero(t, upstream.calls.Load())

	tokenFile := filepath.Join(t.TempDir(), "stored-token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("alice"), 0o600))

	kContext, err := store.GetContext("shared")
	require.NoError(t, err)

	kContext.AuthInfo.TokenFile = tokenFile

	for _, test := range []struct {
		token string
		want  int
	}{
		{"forged", http.StatusUnauthorized},
		{"unavailable", http.StatusServiceUnavailable},
		{"alice", http.StatusOK},
	} {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		request.Header.Set("Authorization", "Bearer "+test.token)

		response := httptest.NewRecorder()
		RequestHandler(store, sessions, false, false, "shared", response, request)
		require.Equal(t, test.want, response.Code)
	}

	kContext.Source = kubeconfig.InCluster
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/shared/portforward/list", nil)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	response := httptest.NewRecorder()
	RequestHandler(store, sessions, false, false, "shared", response, request)
	require.Equal(t, http.StatusUnauthorized, response.Code)
	response = httptest.NewRecorder()
	RequestHandler(store, sessions, true, false, "shared", response, request)
	require.Equal(t, http.StatusOK, response.Code)
}

func TestPortForwardCreationKeepsOwnerScope(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	key := testPortForwardOwnerKey(t, store, "shared", authenticationv1.UserInfo{Username: "alice", UID: "alice-id"})
	for _, state := range []string{RUNNING, RECONNECTING, STOPPED} {
		victim := portForward{ID: "same-id", Cluster: "shared", cacheKey: key, Status: state}
		portforwardstore(sessions, victim)

		for _, token := range []string{"alice", "bob", "forged"} {
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/portforward",
				strings.NewReader(`{"id":"same-id","pod":"p","namespace":"default","port":"8080","targetPort":"80"}`))
			request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
			request.Header.Set("Authorization", "Bearer "+token)

			response := httptest.NewRecorder()
			StartPortForward(store, sessions, false, "shared", response, request)

			switch {
			case token == "forged":
				require.Equal(t, http.StatusUnauthorized, response.Code)
			case token == "alice" && (state == RUNNING || state == RECONNECTING):
				require.Equal(t, http.StatusConflict, response.Code)
			default:
				require.Equal(t, http.StatusInternalServerError, response.Code)
			}

			got, err := getPortForwardByID(sessions, key, victim.ID)
			require.NoError(t, err)
			require.Equal(t, state, got.Status)
		}
	}
}

func TestPortForwardCookieOwnership(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	key := testPortForwardOwnerKey(t, store, "shared", authenticationv1.UserInfo{Username: "alice", UID: "alice-id"})
	portforwardstore(sessions, portForward{ID: "cookie-owner", Cluster: "shared", cacheKey: key})

	for _, token := range []string{"alice", "alice-refreshed", "bob"} {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		cookies := httptest.NewRecorder()
		require.NoError(t, auth.SetTokenCookie(cookies, request, "shared", token, "", 3600))

		for _, cookie := range cookies.Result().Cookies() {
			if cookie.MaxAge > 0 {
				request.AddCookie(cookie)
			}
		}

		response := httptest.NewRecorder()
		RequestHandler(store, sessions, false, false, "shared", response, request)
		require.Equal(t, http.StatusOK, response.Code)

		if token == "bob" {
			require.JSONEq(t, "[]", response.Body.String())
		} else {
			require.Contains(t, response.Body.String(), "cookie-owner")
		}
	}
}

func TestRequestHandlerForStoredContext(t *testing.T) {
	upstream := newPortForwardTestAPI(t)
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	t.Run("nil context returns 404", func(t *testing.T) {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})

		response := httptest.NewRecorder()
		RequestHandlerForStoredContext(nil, sessions, false, true, "shared", response, request)
		require.Equal(t, http.StatusNotFound, response.Code)
		require.Zero(t, upstream.calls.Load())
	})

	t.Run("cached internal context never borrows embedded credentials", func(t *testing.T) {
		internalCtx := &kubeconfig.Context{
			Name:        "shared",
			Source:      kubeconfig.DynamicCluster,
			Internal:    true,
			Cluster:     &api.Cluster{Server: upstream.server.URL, InsecureSkipTLSVerify: true},
			KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
			AuthInfo:    &api.AuthInfo{Token: "alice"},
		}
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})

		response := httptest.NewRecorder()
		RequestHandlerForStoredContext(internalCtx, sessions, false, true, "shared\x00user", response, request)
		require.Equal(t, http.StatusUnauthorized, response.Code)
		require.Zero(t, upstream.calls.Load())
	})

	t.Run("trusted context authenticates caller token", func(t *testing.T) {
		trustedCtx := &kubeconfig.Context{
			Name:        "shared",
			Source:      kubeconfig.KubeConfig,
			Cluster:     &api.Cluster{Server: upstream.server.URL, InsecureSkipTLSVerify: true},
			KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
			AuthInfo:    &api.AuthInfo{},
		}
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/clusters/shared/portforward/list", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
		request.Header.Set("Authorization", "Bearer alice")

		response := httptest.NewRecorder()
		RequestHandlerForStoredContext(trustedCtx, sessions, false, false, "shared", response, request)
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		require.EqualValues(t, 1, upstream.calls.Load())
	})
}
