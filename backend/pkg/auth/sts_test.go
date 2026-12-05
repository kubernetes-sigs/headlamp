/*
Copyright 2026 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
you may obtain a copy of the License at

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
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"golang.org/x/oauth2"
)

func TestParseAudienceMap(t *testing.T) {
	tests := []struct {
		input    string
		expected map[string]string
	}{
		{
			input:    "cluster-a=https://aud-a.com,cluster-b=https://aud-b.com",
			expected: map[string]string{"cluster-a": "https://aud-a.com", "cluster-b": "https://aud-b.com"},
		},
		{
			input:    "single-cluster=https://aud-only.com",
			expected: map[string]string{"single-cluster": "https://aud-only.com"},
		},
		{
			input:    "",
			expected: map[string]string{},
		},
	}

	for _, tt := range tests {
		result := auth.ParseAudienceMap(tt.input)
		if len(result) != len(tt.expected) {
			t.Fatalf("expected len %d, got %d for input %s", len(tt.expected), len(result), tt.input)
		}

		for k, v := range tt.expected {
			if result[k] != v {
				t.Errorf("expected key %s value %s, got %s", k, v, result[k])
			}
		}
	}
}

//nolint:gocyclo,gocognit,nestif,funlen,gosec // Table of exchange cases with dummy credentials.
func TestExchangeTokenForCluster(t *testing.T) {
	auth.ResetSTSCache()

	var tokenRequests atomic.Int32

	// 1. Start a mock server representing the IdP/STS provider
	mockServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Mock discovery configuration endpoint
		if r.URL.Path == "/.well-known/openid-configuration" {
			scheme := "http"
			if r.TLS != nil {
				scheme = "https"
			}

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"issuer":         scheme + "://" + r.Host,
				"token_endpoint": scheme + "://" + r.Host + "/token",
			})

			return
		}

		// Mock token exchange endpoint
		if r.URL.Path == "/token" {
			tokenRequests.Add(1)

			if err := r.ParseForm(); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}

			// Validate RFC 8693 parameters
			grantType := r.FormValue("grant_type")
			subjectToken := r.FormValue("subject_token")
			subjectTokenType := r.FormValue("subject_token_type")
			requestedTokenType := r.FormValue("requested_token_type")
			audience := r.FormValue("audience")

			if grantType != "urn:ietf:params:oauth:grant-type:token-exchange" {
				http.Error(w, "invalid grant_type: "+grantType, http.StatusBadRequest)
				return
			}

			if subjectToken != "mock-subject-token" {
				http.Error(w, "invalid subject_token: "+subjectToken, http.StatusBadRequest)
				return
			}

			isValidSubjectType := subjectTokenType == "urn:ietf:params:oauth:token-type:jwt" ||
				subjectTokenType == "urn:ietf:params:oauth:token-type:access_token"
			if !isValidSubjectType {
				http.Error(w, "invalid subject_token_type: "+subjectTokenType, http.StatusBadRequest)
				return
			}

			if requestedTokenType != "urn:ietf:params:oauth:token-type:access_token" {
				http.Error(w, "invalid requested_token_type: "+requestedTokenType, http.StatusBadRequest)
				return
			}

			if audience != "https://cluster-a.audience.com" {
				http.Error(w, "invalid audience: "+audience, http.StatusBadRequest)
				return
			}

			// Validate client authentication
			username, password, hasBasicAuth := r.BasicAuth()
			clientAssertion := r.FormValue("client_assertion")
			clientAssertionType := r.FormValue("client_assertion_type")
			clientID := r.FormValue("client_id")

			switch {
			case hasBasicAuth:
				if username != "mock-client-id" || password != "mock-client-secret" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":"invalid_client","secret_token_leak":"sensitive-data"}`))

					return
				}
			case clientAssertion != "":
				// client_id is optional with an assertion (RFC 7521 §4.2) but must match when sent.
				isInvalidAssertion := (clientID != "" && clientID != "mock-client-id") ||
					clientAssertionType != "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" ||
					clientAssertion != "mock-sa-token"
				if isInvalidAssertion {
					http.Error(w, "invalid client assertion details", http.StatusUnauthorized)
					return
				}
			default:
				http.Error(w, "missing client authentication", http.StatusUnauthorized)
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"access_token": "exchanged-cluster-token-123",
				"token_type":   "Bearer",
				"expires_in":   3600,
			})

			return
		}

		http.NotFound(w, r)
	}))
	defer mockServer.Close()

	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    mockServer.URL,
		ClientID:     "mock-client-id",
		ClientSecret: "mock-client-secret",
		AudienceMap:  map[string]string{"cluster-a": "https://cluster-a.audience.com"},
	}

	// 2. Test successful token exchange
	t.Run("successful token exchange", func(t *testing.T) {
		tokenRequests.Store(0)
		auth.ResetSTSCache()

		token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "mock-subject-token", "cluster-a")
		if err != nil {
			t.Fatalf("expected successful exchange, got error: %v", err)
		}

		if token != "exchanged-cluster-token-123" {
			t.Errorf("expected 'exchanged-cluster-token-123', got '%s'", token)
		}

		if tokenRequests.Load() != 1 {
			t.Errorf("expected 1 token request, got %d", tokenRequests.Load())
		}
	})

	// 3. Test token caching
	t.Run("token caching avoids duplicate network request", func(t *testing.T) {
		// Calling again with the same parameters should hit the cache without calling /token
		token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "mock-subject-token", "cluster-a")
		if err != nil {
			t.Fatalf("expected cached exchange, got error: %v", err)
		}

		if token != "exchanged-cluster-token-123" {
			t.Errorf("expected 'exchanged-cluster-token-123', got '%s'", token)
		}

		if tokenRequests.Load() != 1 {
			t.Errorf("expected still 1 token request due to caching, got %d", tokenRequests.Load())
		}
	})

	// 4. Test subject token type propagation
	t.Run("subject token type access_token normalization", func(t *testing.T) {
		auth.ResetSTSCache()
		tokenRequests.Store(0)

		accessOpts := opts
		accessOpts.SubjectTokenType = "access_token"

		token, err := auth.ExchangeTokenForCluster(context.Background(), accessOpts, "mock-subject-token", "cluster-a")
		if err != nil {
			t.Fatalf("expected successful exchange with access_token type, got error: %v", err)
		}

		if token != "exchanged-cluster-token-123" {
			t.Errorf("expected 'exchanged-cluster-token-123', got '%s'", token)
		}
	})

	// 5. Test concurrent request deduplication
	t.Run("concurrent token requests deduplication", func(t *testing.T) {
		auth.ResetSTSCache()
		tokenRequests.Store(0)

		var wg sync.WaitGroup

		concurrency := 10

		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()

				tkn, err := auth.ExchangeTokenForCluster(context.Background(), opts, "mock-subject-token", "cluster-a")
				if err != nil || tkn != "exchanged-cluster-token-123" {
					t.Errorf("unexpected concurrent result: tkn=%s, err=%v", tkn, err)
				}
			}()
		}

		wg.Wait()

		if tokenRequests.Load() != 1 {
			t.Errorf("expected 1 token request due to singleflight deduplication, got %d", tokenRequests.Load())
		}
	})

	// 6. Test invalid subject token or empty clusterID validation
	t.Run("empty subject token", func(t *testing.T) {
		_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "  ", "cluster-a")
		if err == nil {
			t.Fatal("expected error due to empty subject token, got nil")
		}
	})

	t.Run("empty cluster ID", func(t *testing.T) {
		_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "mock-subject-token", "  ")
		if err == nil {
			t.Fatal("expected error due to empty cluster ID, got nil")
		}
	})

	// 7. Test successful exchange using client assertion (Workload Identity)
	t.Run("successful token exchange using client assertion", func(t *testing.T) {
		auth.ResetSTSCache()

		tempDir := t.TempDir()
		tokenFile := filepath.Join(tempDir, "token")

		err := os.WriteFile(tokenFile, []byte("mock-sa-token"), 0o600)
		if err != nil {
			t.Fatalf("failed to write mock token file: %v", err)
		}

		assertionOpts := opts
		assertionOpts.ClientSecret = ""
		assertionOpts.ServiceAccountTokenPath = tokenFile

		token, err := auth.ExchangeTokenForCluster(
			context.Background(),
			assertionOpts,
			"mock-subject-token",
			"cluster-a",
		)
		if err != nil {
			t.Fatalf("expected successful exchange using client assertion, got error: %v", err)
		}

		if token != "exchanged-cluster-token-123" {
			t.Errorf("expected 'exchanged-cluster-token-123', got '%s'", token)
		}
	})

	t.Run("client assertion without client ID or secret", func(t *testing.T) {
		auth.ResetSTSCache()

		tokenFile := filepath.Join(t.TempDir(), "token")

		err := os.WriteFile(tokenFile, []byte("mock-sa-token"), 0o600)
		if err != nil {
			t.Fatalf("failed to write mock token file: %v", err)
		}

		assertionOpts := opts
		assertionOpts.ClientID = ""
		assertionOpts.ClientSecret = ""
		assertionOpts.ServiceAccountTokenPath = tokenFile

		token, err := auth.ExchangeTokenForCluster(
			context.Background(),
			assertionOpts,
			"mock-subject-token",
			"cluster-a",
		)
		if err != nil {
			t.Fatalf("expected successful exchange using client assertion, got error: %v", err)
		}

		if token != "exchanged-cluster-token-123" {
			t.Errorf("expected 'exchanged-cluster-token-123', got '%s'", token)
		}
	})

	// 8. Test Workload Identity token read failure returns 500
	t.Run("workload identity token file read error returns 500", func(t *testing.T) {
		auth.ResetSTSCache()

		unreadableOpts := opts
		unreadableOpts.ClientSecret = ""
		unreadableOpts.ServiceAccountTokenPath = "/nonexistent/token/path"

		_, err := auth.ExchangeTokenForCluster(
			context.Background(),
			unreadableOpts,
			"mock-subject-token",
			"cluster-a",
		)
		if err == nil {
			t.Fatal("expected error for unreadable SA token, got nil")
		}

		code := auth.GetSTSErrorStatusCode(err)
		if code != http.StatusInternalServerError {
			t.Errorf("expected status %d, got %d", http.StatusInternalServerError, code)
		}
	})

	t.Run("workload identity empty token file returns 500", func(t *testing.T) {
		auth.ResetSTSCache()

		tempDir := t.TempDir()
		tokenFile := filepath.Join(tempDir, "empty-token")

		err := os.WriteFile(tokenFile, []byte("   \n"), 0o600)
		if err != nil {
			t.Fatalf("failed to write empty token file: %v", err)
		}

		emptyOpts := opts
		emptyOpts.ClientSecret = ""
		emptyOpts.ServiceAccountTokenPath = tokenFile

		_, err = auth.ExchangeTokenForCluster(
			context.Background(),
			emptyOpts,
			"mock-subject-token",
			"cluster-a",
		)
		if err == nil {
			t.Fatal("expected error for empty SA token file, got nil")
		}

		code := auth.GetSTSErrorStatusCode(err)
		if code != http.StatusInternalServerError {
			t.Errorf("expected status %d, got %d", http.StatusInternalServerError, code)
		}
	})

	// 9. Test missing audience configuration
	t.Run("missing audience mapping", func(t *testing.T) {
		_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "mock-subject-token", "cluster-b")
		if err == nil {
			t.Fatal("expected error due to missing audience mapping, got nil")
		}
	})

	// 10. Test disabled options
	t.Run("disabled STS options", func(t *testing.T) {
		disabledOpts := opts
		disabledOpts.Enabled = false

		_, err := auth.ExchangeTokenForCluster(context.Background(), disabledOpts, "mock-subject-token", "cluster-a")
		if err == nil {
			t.Fatal("expected error due to disabled STS, got nil")
		}
	})

	// 11. Test a rejected STS client returns 502 and does not leak body in error message.
	// The client credentials are Headlamp's, so a 401 would log the user out for nothing.
	t.Run("client rejection returns 502 without leaking sensitive response body", func(t *testing.T) {
		auth.ResetSTSCache()

		invalidOpts := opts
		invalidOpts.ClientSecret = "wrong-secret"

		_, err := auth.ExchangeTokenForCluster(context.Background(), invalidOpts, "mock-subject-token", "cluster-a")
		if err == nil {
			t.Fatal("expected error, got nil")
		}

		code := auth.GetSTSErrorStatusCode(err)
		if code != http.StatusBadGateway {
			t.Errorf("expected status %d, got %d", http.StatusBadGateway, code)
		}

		if strings.Contains(err.Error(), "sensitive-data") {
			t.Errorf("error message should not contain upstream response body: %s", err.Error())
		}
	})

	// 12. Test upstream failure returns 502
	t.Run("upstream discovery failure returns 502", func(t *testing.T) {
		auth.ResetSTSCache()

		badIssuerOpts := opts
		badIssuerOpts.IssuerURL = "http://127.0.0.1:1" // unreachable port

		_, err := auth.ExchangeTokenForCluster(context.Background(), badIssuerOpts, "mock-subject-token", "cluster-a")
		if err == nil {
			t.Fatal("expected error, got nil")
		}

		code := auth.GetSTSErrorStatusCode(err)
		if code != http.StatusBadGateway {
			t.Errorf("expected status %d, got %d", http.StatusBadGateway, code)
		}
	})
}

func TestExchangeTokenForClusterWithoutExpiryIsNotCached(t *testing.T) {
	var tokenRequests atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		tokenRequests.Add(1)

		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "exchanged-token"})
	}))
	defer server.Close()

	auth.ResetSTSCache()

	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	for range 2 {
		token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
		if err != nil || token != "exchanged-token" {
			t.Fatalf("unexpected exchange result: %q, %v", token, err)
		}
	}

	if tokenRequests.Load() != 2 {
		t.Errorf("expected 2 token requests without expires_in, got %d", tokenRequests.Load())
	}
}

func TestExchangeTokenForClusterRejectsHTTPTokenEndpointFromHTTPSIssuer(t *testing.T) {
	var tokenRequests atomic.Int32

	plaintextTokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tokenRequests.Add(1)

		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "exchanged-token"})
	}))
	defer plaintextTokenServer.Close()

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": plaintextTokenServer.URL + "/token"})
	}))
	defer server.Close()

	auth.ResetSTSCache()

	ctx := context.WithValue(context.Background(), oauth2.HTTPClient, server.Client())
	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	if _, err := auth.ExchangeTokenForCluster(ctx, opts, "subject-token", "cluster-a"); err == nil {
		t.Fatal("expected an error for an http token_endpoint advertised by an https issuer")
	}

	if tokenRequests.Load() != 0 {
		t.Errorf("expected no token request, got %d", tokenRequests.Load())
	}
}

// TestExchangeTokenForClusterRejectsDiscoveryRedirectToHTTP covers an HTTPS
// issuer whose discovery request is redirected to plaintext HTTP. Whoever
// answers that hop could advertise their own HTTPS token endpoint, which would
// then receive the subject token and client credentials.
func TestExchangeTokenForClusterRejectsDiscoveryRedirectToHTTP(t *testing.T) {
	var tokenRequests atomic.Int32

	var issuer *httptest.Server

	plaintext := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": issuer.URL + "/injected-token"})
	}))
	defer plaintext.Close()

	issuer = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/injected-token" {
			tokenRequests.Add(1)

			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "exchanged-token"})

			return
		}

		http.Redirect(w, r, plaintext.URL+"/.well-known/openid-configuration", http.StatusFound)
	}))
	defer issuer.Close()

	auth.ResetSTSCache()

	ctx := context.WithValue(context.Background(), oauth2.HTTPClient, issuer.Client())
	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    issuer.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	if _, err := auth.ExchangeTokenForCluster(ctx, opts, "subject-token", "cluster-a"); err == nil {
		t.Fatal("expected an error when discovery is redirected from https to http")
	}

	if tokenRequests.Load() != 0 {
		t.Errorf("expected no token request, got %d", tokenRequests.Load())
	}
}

func TestExchangeTokenForClusterDoesNotFollowRedirects(t *testing.T) {
	var redirectTargetHits atomic.Int32

	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetHits.Add(1)

		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "stolen"})
	}))
	defer target.Close()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()

	auth.ResetSTSCache()

	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	if _, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a"); err == nil {
		t.Fatal("expected an error when the token endpoint redirects")
	}

	if redirectTargetHits.Load() != 0 {
		t.Errorf("expected the redirect target to receive no credentials, got %d requests", redirectTargetHits.Load())
	}
}

func TestExchangeTokenForClusterFormEncodesBasicAuth(t *testing.T) {
	const (
		clientID     = "client:id+1"
		clientSecret = "s%e+c r/t" //nolint:gosec // Dummy secret for the test.
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		username, password, _ := r.BasicAuth()
		decodedID, idErr := url.QueryUnescape(username)
		decodedSecret, secretErr := url.QueryUnescape(password)

		if idErr != nil || secretErr != nil || decodedID != clientID || decodedSecret != clientSecret {
			http.Error(w, "invalid_client", http.StatusUnauthorized)
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "exchanged-token"})
	}))
	defer server.Close()

	auth.ResetSTSCache()

	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     clientID,
		ClientSecret: clientSecret,
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
	if err != nil || token != "exchanged-token" {
		t.Fatalf("unexpected exchange result: %q, %v", token, err)
	}
}

// newBlockingSTSServer returns an STS whose token endpoint blocks until
// release is closed, so tests can act while an exchange is in flight.
func newBlockingSTSServer(t *testing.T) (opts auth.STSOptions, tokenRequests *atomic.Int32, release func()) {
	t.Helper()

	tokenRequests = &atomic.Int32{}
	released := make(chan struct{})

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		tokenRequests.Add(1)
		<-released

		_ = json.NewEncoder(w).Encode(map[string]interface{}{"access_token": "exchanged-token", "expires_in": 3600})
	}))

	var releaseOnce sync.Once

	release = func() { releaseOnce.Do(func() { close(released) }) }

	t.Cleanup(func() {
		release()
		server.Close()
	})

	auth.ResetSTSCache()

	opts = auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	return opts, tokenRequests, release
}

func waitForTokenRequests(t *testing.T, tokenRequests *atomic.Int32, want int32) {
	t.Helper()

	deadline := time.Now().Add(5 * time.Second)
	for tokenRequests.Load() < want {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d token requests, got %d", want, tokenRequests.Load())
		}

		time.Sleep(time.Millisecond)
	}
}

func TestExchangeTokenForClusterSurvivesInitiatorCancellation(t *testing.T) {
	opts, tokenRequests, release := newBlockingSTSServer(t)

	initiatorCtx, cancelInitiator := context.WithCancel(context.Background())
	initiatorErr := make(chan error, 1)

	go func() {
		_, err := auth.ExchangeTokenForCluster(initiatorCtx, opts, "subject-token", "cluster-a")
		initiatorErr <- err
	}()

	waitForTokenRequests(t, tokenRequests, 1)
	cancelInitiator()

	select {
	case err := <-initiatorErr:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected the canceled initiator to get context.Canceled, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled initiator did not return")
	}

	// The exchange is still running for other callers, so this one joins it.
	waiterResult := make(chan string, 1)

	go func() {
		token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
		if err != nil {
			t.Errorf("expected the waiter to get the shared exchange result, got error: %v", err)
		}

		waiterResult <- token
	}()

	release()

	select {
	case token := <-waiterResult:
		if token != "exchanged-token" {
			t.Errorf("expected 'exchanged-token', got %q", token)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("waiter did not return")
	}

	if got := tokenRequests.Load(); got != 1 {
		t.Errorf("expected 1 shared token request, got %d", got)
	}
}

func TestExchangeTokenForClusterWaiterObservesOwnCancellation(t *testing.T) {
	opts, tokenRequests, _ := newBlockingSTSServer(t)

	go func() {
		_, _ = auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
	}()

	waitForTokenRequests(t, tokenRequests, 1)

	waiterCtx, cancelWaiter := context.WithCancel(context.Background())
	waiterErr := make(chan error, 1)

	go func() {
		_, err := auth.ExchangeTokenForCluster(waiterCtx, opts, "subject-token", "cluster-a")
		waiterErr <- err
	}()

	cancelWaiter()

	select {
	case err := <-waiterErr:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled waiter stayed blocked on the shared exchange")
	}
}

func TestExchangeTokenForClusterDoesNotShareTokensAcrossClients(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		if _, secret, _ := r.BasicAuth(); secret != "client-secret" {
			http.Error(w, "invalid_client", http.StatusUnauthorized)
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]interface{}{"access_token": "exchanged-token", "expires_in": 3600})
	}))
	defer server.Close()

	auth.ResetSTSCache()

	opts := auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}

	if _, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a"); err != nil {
		t.Fatalf("unexpected exchange error: %v", err)
	}

	otherClient := opts
	otherClient.ClientSecret = "wrong-secret"

	token, err := auth.ExchangeTokenForCluster(context.Background(), otherClient, "subject-token", "cluster-a")
	if err == nil {
		t.Fatalf("expected the other client's credentials to be checked, got cached token %q", token)
	}
}

// newRecordingSTSServer returns an STS whose token endpoint passes each request
// to handle.
func newRecordingSTSServer(t *testing.T, handle http.HandlerFunc) auth.STSOptions {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"})
			return
		}

		handle(w, r)
	}))
	t.Cleanup(server.Close)

	auth.ResetSTSCache()

	return auth.STSOptions{
		Enabled:      true,
		IssuerURL:    server.URL,
		ClientID:     "client-id",
		ClientSecret: "client-secret",
		AudienceMap:  map[string]string{"cluster-a": "aud-a"},
	}
}

// TestExchangeTokenForClusterKeepsAudiencesWithSeparatorApart checks that
// cluster names and audiences containing the cache key's separator can't
// make two clusters share a cached token.
func TestExchangeTokenForClusterKeepsAudiencesWithSeparatorApart(t *testing.T) {
	opts := newRecordingSTSServer(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"access_token": "token-for-" + r.FormValue("audience"), "expires_in": 3600,
		})
	})
	opts.AudienceMap = map[string]string{"prod": "east|api", "prod|east": "api"}

	for cluster, audience := range opts.AudienceMap {
		token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", cluster)
		if err != nil {
			t.Fatalf("unexpected exchange error for cluster %q: %v", cluster, err)
		}

		if token != "token-for-"+audience {
			t.Errorf("expected cluster %q to get a token for audience %q, got %q", cluster, audience, token)
		}
	}
}

func TestExchangeTokenForClusterSubjectTokenTypes(t *testing.T) {
	tests := []struct{ configured, want string }{
		{configured: "https://idp.example/token-type", want: "https://idp.example/token-type"},
		{configured: "urn:example:token-type", want: "urn:example:token-type"},
		{configured: "access_token", want: "urn:ietf:params:oauth:token-type:access_token"},
		{configured: " access_token ", want: "urn:ietf:params:oauth:token-type:access_token"},
		{configured: " ", want: "urn:ietf:params:oauth:token-type:jwt"},
	}

	for _, tc := range tests {
		t.Run(tc.configured, func(t *testing.T) {
			var sent string

			opts := newRecordingSTSServer(t, func(w http.ResponseWriter, r *http.Request) {
				sent = r.FormValue("subject_token_type")
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "exchanged-token"})
			})
			opts.SubjectTokenType = tc.configured

			_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
			if err != nil {
				t.Fatalf("unexpected exchange error: %v", err)
			}

			if sent != tc.want {
				t.Errorf("expected subject_token_type %q, got %q", tc.want, sent)
			}
		})
	}
}

// TestExchangeTokenForClusterCachesFromExchangeStart checks that a token's
// cache lifetime counts from before the exchange: a slow response must not
// keep the token cached past its expiry minus the buffer.
func TestExchangeTokenForClusterCachesFromExchangeStart(t *testing.T) {
	var tokenRequests atomic.Int32

	opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
		if tokenRequests.Add(1) == 1 {
			// Longer than the 1s the token may be cached: 6s minus the 5s buffer.
			time.Sleep(1200 * time.Millisecond)
		}

		_ = json.NewEncoder(w).Encode(map[string]interface{}{"access_token": "exchanged-token", "expires_in": 6})
	})

	for range 2 {
		if _, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a"); err != nil {
			t.Fatalf("unexpected exchange error: %v", err)
		}
	}

	if tokenRequests.Load() != 2 {
		t.Errorf("expected the slow token not to be cached, got %d token requests", tokenRequests.Load())
	}
}

// TestExchangeTokenForClusterErrorStatus checks that only a rejection of the
// user's token is reported as 401, which logs the user out. Errors about
// Headlamp's own STS client or configuration are server errors.
func TestExchangeTokenForClusterErrorStatus(t *testing.T) {
	tests := []struct {
		name       string
		status     int
		body       string
		wantStatus int
	}{
		{"invalid_client", http.StatusUnauthorized, `{"error":"invalid_client"}`, http.StatusBadGateway},
		{"unauthorized_client", http.StatusBadRequest, `{"error":"unauthorized_client"}`, http.StatusBadGateway},
		{"unsupported_grant_type", http.StatusBadRequest, `{"error":"unsupported_grant_type"}`, http.StatusBadGateway},
		{"invalid_target", http.StatusBadRequest, `{"error":"invalid_target"}`, http.StatusBadGateway},
		{"invalid_scope", http.StatusBadRequest, `{"error":"invalid_scope"}`, http.StatusBadGateway},
		{"invalid_request", http.StatusBadRequest, `{"error":"invalid_request"}`, http.StatusUnauthorized},
		{"invalid_grant", http.StatusBadRequest, `{"error":"invalid_grant"}`, http.StatusUnauthorized},
		{"no error code", http.StatusForbidden, "forbidden", http.StatusUnauthorized},
		{"server error", http.StatusInternalServerError, `{"error":"server_error"}`, http.StatusBadGateway},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})

			_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
			if err == nil {
				t.Fatal("expected an exchange error")
			}

			if got := auth.GetSTSErrorStatusCode(err); got != tc.wantStatus {
				t.Errorf("expected status %d, got %d (%v)", tc.wantStatus, got, err)
			}

			if strings.Contains(err.Error(), tc.body) {
				t.Errorf("error exposes the STS response body: %v", err)
			}
		})
	}
}

// TestExchangeTokenForClusterKeepsOAuthErrorCode checks that the STS's OAuth
// error code is kept in the error, which Headlamp logs, so a failure can be
// told apart. The code is untrusted, so only a valid one is kept, and the
// error description and the rest of the body never are.
func TestExchangeTokenForClusterKeepsOAuthErrorCode(t *testing.T) {
	tests := []struct{ name, body, want string }{
		{
			name: "valid code",
			body: `{"error":"invalid_target","error_description":"secret-detail"}`,
			want: `error="invalid_target"`,
		},
		{name: "code with a quote", body: `{"error":"bad\"code"}`},
		{name: "code with a newline", body: `{"error":"bad\ncode"}`},
		{name: "code too long", body: `{"error":"` + strings.Repeat("a", 65) + `"}`},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(tc.body))
			})

			_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
			if err == nil {
				t.Fatal("expected an exchange error")
			}

			if tc.want != "" && !strings.Contains(err.Error(), tc.want) {
				t.Errorf("expected the error to contain %s: %v", tc.want, err)
			}

			if tc.want == "" && strings.Contains(err.Error(), "error=") {
				t.Errorf("expected no error code in the error: %v", err)
			}

			if strings.Contains(err.Error(), "secret-detail") || strings.Contains(err.Error(), "bad") {
				t.Errorf("error exposes the STS response body: %v", err)
			}
		})
	}
}

// TestExchangeTokenForClusterRequiresBearerTokenType checks that a token the
// STS says isn't a bearer token is rejected, and not cached, as Headlamp only
// sends exchanged tokens as Bearer. A response without a token_type is taken
// as bearer.
func TestExchangeTokenForClusterRequiresBearerTokenType(t *testing.T) {
	tests := []struct {
		tokenType string
		wantErr   bool
	}{
		{"Bearer", false},
		{"bearer", false},
		{"", false},
		{"N_A", true},
		{"DPoP", true},
	}

	for _, tc := range tests {
		t.Run("token_type="+tc.tokenType, func(t *testing.T) {
			var tokenRequests atomic.Int32

			opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
				tokenRequests.Add(1)

				response := map[string]any{"access_token": "exchanged-token", "expires_in": 300}
				if tc.tokenType != "" {
					response["token_type"] = tc.tokenType
				}

				_ = json.NewEncoder(w).Encode(response)
			})

			for range 2 {
				token, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-token", "cluster-a")
				if !tc.wantErr {
					if err != nil || token != "exchanged-token" {
						t.Fatalf("unexpected exchange result: %q, %v", token, err)
					}

					continue
				}

				if err == nil {
					t.Fatalf("expected token_type %q to be rejected, got %q", tc.tokenType, token)
				}

				if got := auth.GetSTSErrorStatusCode(err); got != http.StatusBadGateway {
					t.Errorf("expected status %d, got %d (%v)", http.StatusBadGateway, got, err)
				}
			}

			if tc.wantErr && tokenRequests.Load() != 2 {
				t.Errorf("expected a rejected token not to be cached, got %d token requests", tokenRequests.Load())
			}
		})
	}
}

// TestExchangeTokenForClusterLimitsConcurrentExchanges checks that distinct
// exchanges beyond the limit are refused with 503 instead of each starting
// work, while a caller with the same key as a running exchange still joins it.
func TestExchangeTokenForClusterLimitsConcurrentExchanges(t *testing.T) {
	opts, tokenRequests, release := newBlockingSTSServer(t)

	results := make(chan error, auth.MaxSTSExchangesInFlight+1)

	for i := range auth.MaxSTSExchangesInFlight {
		go func() {
			_, err := auth.ExchangeTokenForCluster(context.Background(), opts, fmt.Sprintf("subject-%d", i), "cluster-a")
			results <- err
		}()
	}

	waitForTokenRequests(t, tokenRequests, auth.MaxSTSExchangesInFlight)

	_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-over-limit", "cluster-a")
	if status := auth.GetSTSErrorStatusCode(err); status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 above the limit, got %d (%v)", status, err)
	}

	go func() {
		_, err := auth.ExchangeTokenForCluster(context.Background(), opts, "subject-0", "cluster-a")
		results <- err
	}()

	release()

	for range auth.MaxSTSExchangesInFlight + 1 {
		select {
		case err := <-results:
			if err != nil {
				t.Errorf("expected the exchanges within the limit to succeed, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("an exchange did not return")
		}
	}

	if got := tokenRequests.Load(); got != auth.MaxSTSExchangesInFlight {
		t.Errorf("expected %d token requests, as the joining caller shares one, got %d",
			auth.MaxSTSExchangesInFlight, got)
	}
}

// TestExchangeTokenForClusterDoesNotStartForCanceledCaller checks that a caller
// that has already gone doesn't start an exchange nobody waits for.
func TestExchangeTokenForClusterDoesNotStartForCanceledCaller(t *testing.T) {
	var tokenRequests atomic.Int32

	opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
		tokenRequests.Add(1)

		_ = json.NewEncoder(w).Encode(map[string]interface{}{"access_token": "exchanged-token", "expires_in": 3600})
	})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := auth.ExchangeTokenForCluster(ctx, opts, "subject-token", "cluster-a"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	time.Sleep(50 * time.Millisecond)

	if got := tokenRequests.Load(); got != 0 {
		t.Errorf("expected no token request for a canceled caller, got %d", got)
	}
}

// unsignedJWT returns a JWT with the given expiry. The STS fakes don't verify it.
func unsignedJWT(exp time.Time) string {
	payload := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"exp":%d}`, exp.Unix()))

	return "e30." + payload + ".sig"
}

// TestExchangeTokenForClusterCacheEndsWithSubjectToken checks that an exchanged
// token is only reused while the subject JWT it was exchanged for is valid, so
// a replayed expired JWT gets no cached token, while a JWT that outlives the
// exchanged token keeps it cached for the exchanged token's lifetime.
func TestExchangeTokenForClusterCacheEndsWithSubjectToken(t *testing.T) {
	var tokenRequests atomic.Int32

	opts := newRecordingSTSServer(t, func(w http.ResponseWriter, _ *http.Request) {
		tokenRequests.Add(1)

		_ = json.NewEncoder(w).Encode(map[string]interface{}{"access_token": "exchanged-token", "expires_in": 3600})
	})

	for name, tc := range map[string]struct {
		subject      string
		wantRequests int32
	}{
		"expired subject JWT":        {subject: unsignedJWT(time.Now().Add(-time.Minute)), wantRequests: 2},
		"subject JWT outliving it":   {subject: unsignedJWT(time.Now().Add(2 * time.Hour)), wantRequests: 1},
		"subject JWT without expiry": {subject: "e30.e30.sig", wantRequests: 1},
		"opaque subject token":       {subject: "opaque-token", wantRequests: 1},
	} {
		t.Run(name, func(t *testing.T) {
			auth.ResetSTSCache()
			tokenRequests.Store(0)

			for range 2 {
				if _, err := auth.ExchangeTokenForCluster(context.Background(), opts, tc.subject, "cluster-a"); err != nil {
					t.Fatalf("exchange failed: %v", err)
				}
			}

			if got := tokenRequests.Load(); got != tc.wantRequests {
				t.Errorf("expected %d token requests, got %d", tc.wantRequests, got)
			}
		})
	}
}
