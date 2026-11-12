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

package main

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newTestDialer() *websocket.Dialer {
	return &websocket.Dialer{
		NetDial:          net.Dial,
		HandshakeTimeout: 45 * time.Second,
		//nolint:gosec // Test dialer uses self-signed TLS certificates
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
}

func dialMultiplexerTestClient(t *testing.T, serverURL string) *websocket.Conn {
	t.Helper()

	conn, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(serverURL, "http"), nil)
	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	return conn
}

func readMultiplexerTestMessage(t *testing.T, conn *websocket.Conn, wantType string) Message {
	t.Helper()

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))

	var msg Message
	require.NoError(t, conn.ReadJSON(&msg))
	require.Equal(t, wantType, msg.Type)

	return msg
}

func TestNewMultiplexer(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	assert.NotNil(t, m)
	assert.Equal(t, store, m.kubeConfigStore)
	assert.NotNil(t, m.connections)
	assert.NotNil(t, m.upgrader)
	assert.Equal(t, []string{MultiplexerWatchProtocol, MultiplexerProtocol}, m.upgrader.Subprotocols)
}

func TestMultiplexerWebSocketOriginPolicy(t *testing.T) {
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://headlamp.example/wsMultiplexer", nil)
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	assert.True(t, m.upgrader.CheckOrigin(request), "non-browser clients may omit Origin")
	request.Header.Set("Origin", "https://headlamp.example")
	assert.True(t, m.upgrader.CheckOrigin(request))
	request.Header.Set("Origin", "https://evil.headlamp.example")
	assert.False(t, m.upgrader.CheckOrigin(request))
	request.Header.Set("Sec-WebSocket-Protocol",
		"headlamp.multiplexer.v2.k8s.io, base64url.headlamp.backend.authorization.k8s.io.ZGVza3RvcA")
	assert.False(t, m.upgrader.CheckOrigin(request), "an unverified protocol prefix is not trusted")

	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop")

	authenticated := auth.NewBackendTokenMiddleware(false)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.True(t, m.upgrader.CheckOrigin(r), "verified desktop backend-token clients remain supported")
		w.WriteHeader(http.StatusNoContent)
	}))

	request.Header.Set("Sec-WebSocket-Protocol",
		"headlamp.multiplexer.v2.k8s.io, base64url.headlamp.backend.authorization.k8s.io.ZGVza3RvcA")

	recorder := httptest.NewRecorder()

	authenticated.ServeHTTP(recorder, request)
	assert.Equal(t, http.StatusNoContent, recorder.Code)
}

// TestCheckOrigin_AllowsAnyOriginWhenImpersonationDisabled exercises checkOrigin directly, not
// the upgrader's combined CheckOrigin: checkWebSocketOrigin (ANDed in alongside this method, see
// NewMultiplexer) enforces its own same-scheme/same-host baseline unconditionally, so a request
// built the way this test's "evil" origin is would still be rejected overall. What this method
// itself must add no further restriction to, unless impersonation is enabled, is checked here.
func TestCheckOrigin_AllowsAnyOriginWhenImpersonationDisabled(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "http://headlamp.example.com/wsMultiplexer", nil)
	req.Header.Set("Origin", "https://evil.example.com")

	assert.True(t, m.checkOrigin(req),
		"this layer must stay unrestricted for deployments that never enable impersonation")
}

func TestCheckOrigin_RejectsCrossOriginWhenImpersonationEnabled(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.oidcUseImpersonationEnabled = true

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "http://headlamp.example.com/wsMultiplexer", nil)
	req.Header.Set("Origin", "https://evil.headlamp.example.com")

	assert.False(t, m.upgrader.CheckOrigin(req),
		"a same-site sibling subdomain must not be able to open the impersonation-authenticated socket")
}

func TestCheckOrigin_AllowsSameOriginWhenImpersonationEnabled(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.oidcUseImpersonationEnabled = true

	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "http://headlamp.example.com/wsMultiplexer", nil)
	req.Header.Set("Origin", "http://headlamp.example.com")

	assert.True(t, m.upgrader.CheckOrigin(req))
}

func TestCheckOrigin_AllowsMissingOriginWhenImpersonationEnabled(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.oidcUseImpersonationEnabled = true

	// A request with no Origin header was not sent by a browser page making a cross-origin
	// request in the first place (e.g. kubectl-style or server-side WebSocket clients never
	// send one), so it is not the CSRF-style scenario this check defends against.
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "http://headlamp.example.com/wsMultiplexer", nil)

	assert.True(t, m.upgrader.CheckOrigin(req))
}

func TestHandleClientWebSocket(t *testing.T) {
	contextStore := kubeconfig.NewContextStore()
	m := NewMultiplexer(contextStore, false)

	// Create test server
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.HandleClientWebSocket(w, r)
	}))
	defer server.Close()

	// Connect to test server
	dialer := newTestDialer()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	ws, resp, err := dialer.Dial(wsURL, nil)
	require.NoError(t, err)

	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	defer func() { _ = ws.Close() }()

	wsConn := NewWSConnLock(ws)

	// Test WATCH message
	watchMsg := Message{
		Type:      "WATCH",
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
	}
	err = wsConn.WriteJSON(watchMsg)
	require.NoError(t, err)

	// Test CLOSE message
	closeMsg := Message{
		Type:      "CLOSE",
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
	}
	err = wsConn.WriteJSON(closeMsg)
	require.NoError(t, err)
}

func TestMultiplexerKeepsClientSubscriptionsSeparate(t *testing.T) {
	upstream := createMockKubeAPIServer()
	t.Cleanup(upstream.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                upstream.URL,
			InsecureSkipTLSVerify: true,
		},
	}))
	m := NewMultiplexer(store, false)
	server := httptest.NewServer(http.HandlerFunc(m.HandleClientWebSocket))
	t.Cleanup(server.Close)

	first := dialMultiplexerTestClient(t, server.URL)
	second := dialMultiplexerTestClient(t, server.URL)
	request := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		Query:     "watch=true",
		UserID:    "test-user",
		Type:      "REQUEST",
	}
	checkData := func(conn *websocket.Conn, data string, newSubscription bool) {
		t.Helper()

		msg := request
		msg.Data = data
		require.NoError(t, conn.WriteJSON(msg))

		if newSubscription {
			readMultiplexerTestMessage(t, conn, "STATUS")
		}

		require.Equal(t, data, readMultiplexerTestMessage(t, conn, "DATA").Data)
	}

	checkData(first, "first tab", true)
	checkData(second, "second tab", true)

	closeRequest := request
	closeRequest.Type = "CLOSE"
	require.NoError(t, first.WriteJSON(closeRequest))
	readMultiplexerTestMessage(t, first, "STATUS")
	checkData(second, "after closing the first subscription", false)

	checkData(first, "first tab reopened its subscription", true)
	require.NoError(t, first.Close())
	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		return len(m.connections) == 1
	}, 3*time.Second, 10*time.Millisecond)
	checkData(second, "after the first tab disconnected", false)
}

func TestGetClusterConfigWithFallback(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Add a mock cluster config
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server: "https://test-cluster.example.com",
		},
	})
	require.NoError(t, err)

	config, err := m.getClusterConfigWithFallback("test-cluster", "test-user")
	assert.NoError(t, err)
	assert.NotNil(t, config)

	// Test fallback
	config, err = m.getClusterConfigWithFallback("non-existent", "test-user")
	assert.Error(t, err)
	assert.Nil(t, config)
}

func TestGetClusterContextWithFallbackPrefersUserScopedStatelessContext(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	const (
		cluster = "shared"
		userID  = "user"
	)
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    cluster,
		Cluster: &api.Cluster{Server: "https://global.example.com"},
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    statelessContextKey(cluster, userID),
		Cluster: &api.Cluster{Server: "https://user.example.com"},
	}))

	context, err := m.resolveSubscriptionContext(cluster, userID, "")
	require.NoError(t, err)
	require.NotNil(t, context.Cluster)
	require.Equal(t, "https://user.example.com", context.Cluster.Server)

	context, err = m.resolveSubscriptionContext(cluster, "other-user", "")
	require.NoError(t, err)
	require.NotNil(t, context.Cluster)
	require.Equal(t, "https://global.example.com", context.Cluster.Server)

	userStore := kubeconfig.NewContextStore()
	userMultiplexer := NewMultiplexer(userStore, false)
	require.NoError(t, userStore.AddContext(&kubeconfig.Context{
		Name:    statelessContextKey(cluster, userID),
		Cluster: &api.Cluster{Server: "https://only-user.example.com"},
	}))
	context, err = userMultiplexer.resolveSubscriptionContext(cluster, userID, "")
	require.NoError(t, err)
	require.Equal(t, "https://only-user.example.com", context.Cluster.Server)
}

func TestCreateConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, _ := createTestWebSocketConnection()

	// Add RequestID to the createConnection call
	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn, nil)
	assert.NotNil(t, conn)
	assert.Equal(t, "test-cluster", conn.ClusterID)
	assert.Equal(t, "test-user", conn.UserID)
	assert.Equal(t, "/api/v1/pods", conn.Path)
	assert.Equal(t, StateConnecting, conn.Status.State)
}

func TestDialWebSocket(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true // Allow all connections for testing
			},
		}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Logf("Upgrade error: %v", err)
			return
		}

		defer func() { _ = ws.Close() }()
		// Echo incoming messages back to the client
		for {
			mt, message, err := ws.ReadMessage()
			if err != nil {
				break
			}

			err = ws.WriteMessage(mt, message)
			if err != nil {
				break
			}
		}
	}))

	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	//nolint:gosec // Test server uses self-signed TLS certificates
	conn, err := m.dialWebSocket(wsURL, &tls.Config{InsecureSkipVerify: true}, server.URL, nil, nil)

	assert.NoError(t, err)
	assert.NotNil(t, conn)

	if conn != nil {
		_ = conn.Close()
	}
}

func TestDialWebSocket_WithToken(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	var receivedAuth string

	// Create a test server that checks the Authorization header
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		}
		receivedAuth = r.Header.Get("Authorization")

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Fatalf("WebSocket upgrade failed: %v", err)
		}

		defer func() { _ = ws.Close() }()
	}))
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	token := "my-test-token"
	//nolint:gosec // Test server uses self-signed TLS certificates
	conn, err := m.dialWebSocket(wsURL, &tls.Config{InsecureSkipVerify: true}, server.URL, &token, nil)
	assert.NoError(t, err)
	assert.NotNil(t, conn)

	if conn != nil {
		_ = conn.Close()
	}

	assert.Equal(t, "Bearer "+token, receivedAuth)
}

func TestDialWebSocket_SendsImpersonationHeaders(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	var receivedUser string

	var receivedGroups []string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		}
		receivedUser = r.Header.Get("Impersonate-User")
		receivedGroups = r.Header.Values("Impersonate-Group")

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Fatalf("WebSocket upgrade failed: %v", err)
		}

		defer func() { _ = ws.Close() }()
	}))
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	token := "service-account-token"
	impersonation := &kubeconfig.Impersonation{Username: "alice@example.com", Groups: []string{"dev", "ops"}}

	tlsConfig := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // Test server uses self-signed TLS certificates
	conn, err := m.dialWebSocket(wsURL, tlsConfig, server.URL, &token, impersonation)
	require.NoError(t, err)

	if conn != nil {
		_ = conn.Close()
	}

	assert.Equal(t, "alice@example.com", receivedUser)
	assert.Equal(t, []string{"dev", "ops"}, receivedGroups)
}

func TestCheckConnectionIdentity(t *testing.T) {
	alice := &kubeconfig.Impersonation{Username: "alice", Groups: []string{"dev"}}
	bob := &kubeconfig.Impersonation{Username: "bob", Groups: []string{"dev"}}

	// A connection opened without impersonation is only reusable without impersonation.
	conn := &Connection{}
	require.NoError(t, checkConnectionIdentity(conn, nil))
	require.Error(t, checkConnectionIdentity(conn, alice))

	// A connection opened for one identity is reusable only for that identity.
	conn = &Connection{impersonation: alice}
	sameAlice := &kubeconfig.Impersonation{Username: "alice", Groups: []string{"dev"}}
	require.NoError(t, checkConnectionIdentity(conn, sameAlice))
	require.Error(t, checkConnectionIdentity(conn, bob))
	require.Error(t, checkConnectionIdentity(conn, nil))
}

func TestDialWebSocket_Errors(t *testing.T) {
	contextStore := kubeconfig.NewContextStore()
	m := NewMultiplexer(contextStore, false)

	// Test invalid URL
	tlsConfig := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // Test server uses self-signed TLS certificates

	ws, err := m.dialWebSocket("invalid-url", tlsConfig, "", nil, nil)
	assert.Error(t, err)
	assert.Nil(t, ws)

	// Test unreachable URL
	ws, err = m.dialWebSocket("ws://localhost:12345", tlsConfig, "", nil, nil)
	assert.Error(t, err)
	assert.Nil(t, ws)
}

// TestDialWebSocket_BadHandshakeLogging verifies that when a WebSocket dial fails
// due to a bad handshake (e.g., connecting to an HTTP server instead of a WebSocket),
// the error logging doesn't cause JSON marshaling errors from function fields in the response.
func TestDialWebSocket_BadHandshakeLogging(t *testing.T) {
	// Create an HTTP server that returns a non-WebSocket response
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Return a normal HTTP response instead of upgrading to WebSocket
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("Not a WebSocket server"))
	}))
	defer server.Close()

	// Capture log calls to verify no marshaling errors occur
	var marshalingError bool

	originalLogFunc := logger.SetLogFunc(func(level uint, str map[string]string, err interface{}, msg string) {
		// Verify that if err is not nil, it's not an *http.Response
		if _, isHTTPResp := err.(*http.Response); isHTTPResp {
			marshalingError = true
		}
	})
	defer logger.SetLogFunc(originalLogFunc)

	contextStore := kubeconfig.NewContextStore()
	m := NewMultiplexer(contextStore, false)

	// Convert HTTP URL to WebSocket URL
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	tlsConfig := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // Test server uses self-signed TLS certificates

	// This should fail with a "bad handshake" error and log the response
	ws, err := m.dialWebSocket(wsURL, tlsConfig, "", nil, nil)

	assert.Error(t, err)
	assert.Nil(t, ws)
	assert.Contains(t, err.Error(), "bad handshake")
	assert.False(t, marshalingError, "Logger should not receive non-serializable *http.Response")
}

func TestDialWebSocket_PreservesHTTPAuthorizationStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Forbidden", http.StatusForbidden)
	}))
	defer server.Close()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")

	tlsConfig := &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // Test server is local.
	}
	ws, err := m.dialWebSocket(wsURL, tlsConfig, "", nil, nil)

	assert.Nil(t, ws)
	assert.ErrorContains(t, err, "HTTP 403 Forbidden")
}

func TestCreateConnectionKeyIncludesNormalizedQuery(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	keyA := m.createConnectionKey("cluster", "/api/v1/pods", "user", nil, "watch=1&resourceVersion=10")
	keyB := m.createConnectionKey("cluster", "/api/v1/pods", "user", nil, "resourceVersion=10&watch=1")
	keyOther := m.createConnectionKey("cluster", "/api/v1/pods", "user", nil, "watch=1&labelSelector=app%3Dweb")

	assert.Equal(t, keyA, keyB)
	assert.NotEqual(t, keyA, keyOther)
}


// TestCreateWebSocketURL verifies that the createWebSocketURL function correctly converts
// HTTP/HTTPS schemes to WebSocket schemes (ws/wss).
func TestCreateWebSocketURL(t *testing.T) {
	tests := []struct {
		name     string
		host     string
		path     string
		query    string
		expected string
	}{
		{
			name:     "HTTPS to WSS",
			host:     "https://kubernetes.default.svc:443",
			path:     "/api/v1/namespaces/default/pods/test-pod/log",
			query:    "follow=true&container=test",
			expected: "wss://kubernetes.default.svc:443/api/v1/namespaces/default/pods/test-pod/log?follow=true&container=test",
		},
		{
			name:     "HTTP to WS",
			host:     "http://localhost:8080",
			path:     "/api/v1/pods",
			query:    "",
			expected: "ws://localhost:8080/api/v1/pods",
		},
		{
			name:     "HTTPS with path in host",
			host:     "https://example.com/k8s",
			path:     "/api/v1/pods",
			query:    "watch=true",
			expected: "wss://example.com/k8s/api/v1/pods?watch=true",
		},
		{
			name:     "HTTPS with trailing slash in host path",
			host:     "https://example.com/k8s/",
			path:     "/api/v1/pods",
			query:    "watch=true",
			expected: "wss://example.com/k8s/api/v1/pods?watch=true",
		},
		{
			name:     "HTTPS with multi-segment path prefix in host",
			host:     "https://k8s.example.com:443/dev-primary-cluster",
			path:     "/api/v1/namespaces/default/events",
			query:    "watch=1",
			expected: "wss://k8s.example.com:443/dev-primary-cluster/api/v1/namespaces/default/events?watch=1",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := createWebSocketURL(tt.host, tt.path, tt.query)
			assert.Equal(t, tt.expected, result)
		})
	}
}

// TestCreateWebSocketURLEdgeCases tests edge cases for WebSocket URL creation.
func TestCreateWebSocketURLEdgeCases(t *testing.T) {
	tests := []struct {
		name     string
		host     string
		path     string
		query    string
		expected string
	}{
		{
			name:     "WS scheme preserved",
			host:     "ws://localhost:8080",
			path:     "/api/v1/pods",
			query:    "",
			expected: "ws://localhost:8080/api/v1/pods",
		},
		{
			name:     "WSS scheme preserved",
			host:     "wss://kubernetes.default.svc:443",
			path:     "/api/v1/pods",
			query:    "",
			expected: "wss://kubernetes.default.svc:443/api/v1/pods",
		},
		{
			name:     "Empty scheme defaults to WSS",
			host:     "kubernetes.default.svc:443",
			path:     "/api/v1/pods",
			query:    "",
			expected: "wss://kubernetes.default.svc:443/api/v1/pods",
		},
		{
			name:     "Unknown scheme defaults to WSS",
			host:     "custom://kubernetes.default.svc:443",
			path:     "/api/v1/pods",
			query:    "",
			expected: "wss://kubernetes.default.svc:443/api/v1/pods",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := createWebSocketURL(tt.host, tt.path, tt.query)
			assert.Equal(t, tt.expected, result)
		})
	}
}

func TestMonitorConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn.WSConn = wsConn.conn

	done := make(chan struct{})

	go func() {
		m.monitorConnection(conn)
		close(done)
	}()

	time.Sleep(100 * time.Millisecond)

	select {
	case <-conn.Done:
	default:
		close(conn.Done)
	}

	<-done

	assert.Equal(t, StateClosed, conn.Status.State)
}

// TestMonitorConnection_ClosesOnExpiredImpersonation locks in a fix for a gap where a healthy
// upstream watch -- heartbeat pings succeeding, no client message to trigger
// checkConnectionIdentity's per-message re-verification -- had nothing that ever closed it once
// its impersonated identity's verified token expired: handleClusterMessages only forwards
// upstream events and never checks expiry itself. monitorConnection's heartbeat tick now checks
// it independently of whether the ping succeeds, so an expired, otherwise-healthy connection is
// still closed on the same cadence instead of streaming protected data indefinitely.
func TestMonitorConnection_ClosesOnExpiredImpersonation(t *testing.T) {
	originalInterval := HeartbeatInterval
	HeartbeatInterval = 20 * time.Millisecond

	defer func() { HeartbeatInterval = originalInterval }()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn.WSConn = wsConn.conn
	conn.impersonation = &kubeconfig.Impersonation{
		Username: "alice@example.com",
		Expiry:   time.Now().Add(-time.Minute),
	}

	done := make(chan struct{})

	go func() {
		m.monitorConnection(conn)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("monitorConnection must close an expired, otherwise-healthy connection on its own, " +
			"not only when the ping fails or a client message arrives")
	}

	assert.Equal(t, StateClosed, conn.Status.State)
	assert.True(t, conn.IsClosed())
}

func TestUpdateStatus(t *testing.T) {
	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)

	// Test different state transitions
	states := []ConnectionState{
		StateConnecting,
		StateConnected,
		StateClosed,
		StateError,
	}

	for _, state := range states {
		conn.closed = false
		conn.closeOnce = sync.Once{}
		conn.Done = make(chan struct{})
		conn.updateStatus(state, nil)
		assert.Equal(t, state, conn.Status.State)
	}

	// Test concurrent updates
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			state := states[i%len(states)]
			conn.updateStatus(state, nil)
		}(i)
	}

	wg.Wait()

	// Verify final state is valid
	assert.Contains(t, states, conn.Status.State)
}

func TestCleanupConnections(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)
	conn.WSConn = wsConn.conn

	connKey := m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn)
	m.connections[connKey] = conn

	m.cleanupConnections()

	assert.Empty(t, m.connections)
	assert.Equal(t, StateClosed, conn.Status.State)
}

// TestRemoveConnection_DoesNotRemoveReplacementInstalledUnderSameKey covers a race
// checkConnectionIdentity's own cleanup can cause: it closes the OLD connection (conn.Done) and
// removes its map entry when the identity no longer matches, but the OLD reader's
// handleClusterMessages goroutine, blocked in conn.WSConn.ReadMessage(), does not notice
// conn.Done until that read returns -- so a replacement connection can be established and
// installed under the exact same key in between. If that old reader's loop then also called
// removeConnection(conn) for the connection it was actually reading from, conn's map entry is
// gone, but naively recomputing the key and deleting it anyway would remove the REPLACEMENT
// instead, since it now occupies that same key.
func TestRemoveConnection_DoesNotRemoveReplacementInstalledUnderSameKey(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	oldConn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)
	connKey := m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn)
	m.connections[connKey] = oldConn

	// A replacement is established and installed under the same key before the old reader's
	// cleanup runs -- exactly what checkConnectionIdentity's own removeConnection(conn) call sets
	// up by closing conn.Done without removing conn from the goroutine still reading it.
	newConn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)
	m.connections[connKey] = newConn

	m.removeConnection(connKey, oldConn)

	got, exists := m.connections[connKey]
	assert.True(t, exists, "the replacement connection must remain tracked after the old reader's cleanup")
	assert.Same(t, newConn, got, "cleanup for the old connection must not remove the replacement")
}

func TestCloseConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn := createTestConnection("test-cluster-1", "test-user", "/api/v1/pods", "", clientConn)
	conn.WSConn = wsConn.conn

	connKey := m.createConnectionKey("test-cluster-1", "/api/v1/pods", "test-user", clientConn)
	m.connections[connKey] = conn

	m.closeConnection(connKey)
	assert.Empty(t, m.connections)
	assert.True(t, conn.closed)
}

func TestCloseClientConnectionsClearsClientBeforeClosing(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)
	conn.WSConn = wsConn.conn

	connKey := m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn)
	m.connections[connKey] = conn

	m.closeClientConnections(clientConn)

	assert.Empty(t, m.connections)
	assert.Nil(t, conn.Client)
	assert.Equal(t, StateClosed, conn.Status.State)
	assert.True(t, conn.closed)
}

func TestMultiplexerReaderExitKeepsMappedReplacement(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	oldSocket, oldServer := createTestWebSocketConnection()
	t.Cleanup(oldServer.Close)
	require.NoError(t, oldSocket.Close())

	newSocket, newServer := createTestWebSocketConnection()
	t.Cleanup(newServer.Close)
	t.Cleanup(func() { _ = newSocket.Close() })

	previous := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "", client, nil)
	previous.WSConn = oldSocket.conn
	replacement := m.createConnection(previous.ClusterID, previous.UserID, previous.Path, "", client, nil)
	replacement.WSConn, replacement.Status.State = newSocket.conn, StateConnected
	key := m.createConnectionKey(previous.ClusterID, previous.Path, previous.UserID, client, previous.Query)
	m.connections[key] = replacement
	t.Cleanup(m.cleanupConnections)

	m.handleClusterMessages(previous, client)

	m.mutex.RLock()
	current := m.connections[key]
	m.mutex.RUnlock()
	assert.True(t, previous.IsClosed())
	assert.Same(t, replacement, current)
	assert.False(t, replacement.IsClosed())
	require.NoError(t, m.writeMessageToCluster(replacement, []byte("replacement-still-open")))
	require.NoError(t, newSocket.conn.SetReadDeadline(time.Now().Add(3*time.Second)))
	_, data, err := newSocket.conn.ReadMessage()
	require.NoError(t, err)
	assert.Equal(t, "replacement-still-open", string(data))
}

func createTestConnection(
	clusterID,
	userID,
	path,
	query string,
	client *WSConnLock,
) *Connection {
	return &Connection{
		ClusterID: clusterID,
		UserID:    userID,
		Path:      path,
		Query:     query,
		Client:    client,
		Done:      make(chan struct{}),
		Status: ConnectionStatus{
			State:   StateConnecting,
			LastMsg: time.Now(),
		},
		mu:      sync.RWMutex{},
		writeMu: sync.Mutex{},
	}
}

func createTestWebSocketConn() (*websocket.Conn, *httptest.Server) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		for {
			messageType, message, err := ws.ReadMessage()
			if err != nil {
				break
			}

			err = ws.WriteMessage(messageType, message)
			if err != nil {
				break
			}
		}
	}))

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	dialer := newTestDialer()

	conn, resp, err := dialer.Dial(wsURL, nil)
	if err != nil {
		server.Close()

		return nil, nil
	}

	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	return conn, server
}

func createTestWebSocketConnection() (*WSConnLock, *httptest.Server) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		// Echo back any messages received
		go func() {
			for {
				messageType, message, err := ws.ReadMessage()
				if err != nil {
					break
				}

				if err := ws.WriteMessage(messageType, message); err != nil {
					break
				}
			}
		}()
	}))

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	dialer := newTestDialer()

	conn, resp, err := dialer.Dial(wsURL, nil)
	if err != nil {
		server.Close()
		return nil, nil
	}

	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	return NewWSConnLock(conn), server
}

func TestWSConnLock(t *testing.T) {
	wsConn, server := createTestWebSocketConnection()
	defer server.Close()

	// Test concurrent writes
	var wg sync.WaitGroup

	for i := 0; i < 10; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			msg := fmt.Sprintf("message-%d", i)

			err := wsConn.WriteJSON(msg)
			assert.NoError(t, err)
		}(i)
	}

	wg.Wait()

	// Test ReadJSON
	var msg string

	err := wsConn.ReadJSON(&msg)
	assert.NoError(t, err)
	assert.Contains(t, msg, "message-")
}

func createMockKubeAPIServer() *httptest.Server {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		// Echo messages back
		for {
			_, msg, err := c.ReadMessage()
			if err != nil {
				break
			}

			if err := c.WriteMessage(websocket.TextMessage, msg); err != nil {
				break
			}
		}
	}))

	// Configure the test client to accept the test server's TLS certificate
	server.Client().Transport.(*http.Transport).TLSClientConfig = &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // Test server uses self-signed TLS certificates
	}

	return server
}

func TestGetOrCreateConnection(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Create a mock Kubernetes API server
	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	// Add a mock cluster config with our test server URL
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                   mockServer.URL,
			InsecureSkipTLSVerify:    true,
			CertificateAuthorityData: nil,
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Test getting a non-existent connection (should create new)
	msg := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		Query:     "watch=true",
		UserID:    "test-user",
	}

	token := "token"

	conn, err := m.getOrCreateConnection(msg, clientConn, &token, nil)
	assert.NoError(t, err)
	assert.NotNil(t, conn)
	assert.Equal(t, "test-cluster", conn.ClusterID)
	assert.Equal(t, "test-user", conn.UserID)
	assert.Equal(t, "/api/v1/pods", conn.Path)
	assert.Equal(t, "watch=true", conn.Query)

	// Test getting an existing connection
	conn2, err := m.getOrCreateConnection(msg, clientConn, &token, nil)
	assert.NoError(t, err)
	assert.Equal(t, conn, conn2, "Should return the same connection instance")

	// Test with invalid cluster
	msg.ClusterID = "non-existent-cluster"
	conn3, err := m.getOrCreateConnection(msg, clientConn, &token, nil)
	assert.Error(t, err)
	assert.Nil(t, conn3)
}

func TestEstablishClusterConnection(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Create a mock Kubernetes API server
	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	// Add a mock cluster config with our test server URL
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                   mockServer.URL,
			InsecureSkipTLSVerify:    true,
			CertificateAuthorityData: nil,
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Test successful connection establishment
	conn, err := m.establishClusterConnectionContext(
t.Context(), m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn),
		"test-user", "watch=true", "watch=true", "", nil, nil)
	assert.NoError(t, err)
	assert.NotNil(t, conn)
	assert.Equal(t, "test-cluster", conn.ClusterID)
	assert.Equal(t, "test-user", conn.UserID)
	assert.Equal(t, "/api/v1/pods", conn.Path)
	assert.Equal(t, "watch=true", conn.Query)

	// Test with invalid cluster
	conn, err = m.establishClusterConnectionContext(
t.Context(), m.createConnectionKey("non-existent", "/api/v1/pods", "test-user", clientConn),
		"test-user", "watch=true", "watch=true", "", nil, nil)
	assert.Error(t, err)
	assert.Nil(t, conn)
}

func TestMultiplexerRejectsDynamicExecBeforeCredentialResolution(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)
	marker := filepath.Join(t.TempDir(), "exec-ran")
	executable, err := os.Executable()
	require.NoError(t, err)

	dynamic := &kubeconfig.Context{
		Name:        "dynamic",
		Source:      kubeconfig.DynamicCluster,
		KubeContext: &api.Context{Cluster: "dynamic", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: "https://public.example.com"},
		AuthInfo: &api.AuthInfo{
			Exec: &api.ExecConfig{
				APIVersion:      "client.authentication.k8s.io/v1",
				Command:         executable,
				Args:            []string{"-test.run=TestMultiplexerDynamicExecHelper"},
				InteractiveMode: api.NeverExecInteractiveMode,
				Env: []api.ExecEnvVar{
					{Name: "HEADLAMP_DYNAMIC_EXEC_MARKER", Value: marker},
				},
			},
		},
	}
	dynamic.SharedDynamicCluster = true
	err = store.AddContext(dynamic)
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	connection, err := m.establishClusterConnectionContext(
t.Context(), m.createConnectionKey("dynamic", "/api/v1/pods", "owner", clientConn),
		"owner", "", "", "", nil, nil)
	require.ErrorContains(t, err, "exec authentication")
	assert.Nil(t, connection)

	_, err = os.Stat(marker)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestMultiplexerUsesOnlyConnectionBoundDynamicCredential(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	context := &kubeconfig.Context{
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
	}
	requestToken := "trusted-login-token"

	token, err := m.clusterConnectionToken(context, &requestToken, nil)
	require.NoError(t, err)
	assert.Nil(t, token, "the shared login token must not cross into an untrusted dynamic destination")

	connectionToken := "embedded-token"
	connection := &Connection{
		Token:        &connectionToken,
		RequestToken: &requestToken,
	}
	require.NoError(t, m.refreshConnectionToken(connection, &requestToken))
}

func TestMultiplexerAppliesDynamicDestinationPolicy(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Cleanup(upstream.Close)

	context := &kubeconfig.Context{
		Name:                 "dynamic",
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		KubeContext:          &api.Context{Cluster: "dynamic", AuthInfo: "user"},
		Cluster: &api.Cluster{
			Server:                upstream.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{Token: "connection-token"},
	}
	// Allow the test server's port so the address rule is what rejects it.
	require.NoError(t, context.ConfigureSharedDynamic(networkpolicy.Allowances{
		Ports: []networkpolicy.PortRange{{First: 1, Last: 65535}},
	}))

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(context))
	m := NewMultiplexer(store, false)
	client, server := createTestWebSocketConnection()
	t.Cleanup(server.Close)

	connection, err := m.establishClusterConnectionContext(
t.Context(), m.createConnectionKey("dynamic", "/api/v1/pods", "owner", client),
		"owner", "", "", "", nil, nil)
	require.ErrorContains(t, err, "disallowed address 127.0.0.1")
	assert.Nil(t, connection)
}

func TestMultiplexerExpiredScopedConnectionDoesNotFallbackToGlobal(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: "https://global.example"},
		KubeContext: &api.Context{Cluster: "shared"},
	}))
	m := NewMultiplexer(store, false)

	_, err := m.resolveSubscriptionContext(
		"shared", "connection-"+strings.Repeat("a", 64), "")
	require.ErrorContains(t, err, "getting scoped cluster context")
}

func TestMultiplexerRevalidatesTrustedCredentialBinding(t *testing.T) {
	store := kubeconfig.NewContextStore()
	trusted := &kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{Cluster: "shared"},
	}
	dynamic := &kubeconfig.Context{
		Name:                      "shared\x00connection-owner",
		OwnerID:                   "auth-owner",
		Source:                    kubeconfig.DynamicCluster,
		SharedDynamicCluster:      true,
		ForwardRequestCredentials: true,
		Cluster:                   trusted.Cluster.DeepCopy(),
		KubeContext:               &api.Context{Cluster: "shared"},
		AuthInfo:                  &api.AuthInfo{Token: "connection-token"},
	}
	require.NoError(t, store.AddContext(trusted))

	resolved := revalidateMultiplexerDynamicBinding(store, dynamic, "shared")
	require.True(t, resolved.ForwardRequestCredentials)
	require.Same(t, dynamic, resolved)

	replacement := trusted.Copy()
	replacement.Cluster.Server = "https://replacement.example"
	replaced, err := store.ReplaceContext("shared", trusted, replacement)
	require.NoError(t, err)
	require.True(t, replaced)

	resolved = revalidateMultiplexerDynamicBinding(store, dynamic, "shared")
	require.False(t, resolved.ForwardRequestCredentials)
	require.NotSame(t, dynamic, resolved)

	token := "login-token"
	requestToken, err := NewMultiplexer(store, false).clusterConnectionToken(resolved, &token, nil)
	require.NoError(t, err)
	assert.Nil(t, requestToken)

	denied := dynamic.Copy()
	denied.ForwardRequestCredentials = false
	restored := trusted.Copy()
	restoredDone, err := store.ReplaceContext("shared", replacement, restored)
	require.NoError(t, err)
	require.True(t, restoredDone)

	allowed := revalidateMultiplexerDynamicBinding(store, denied, "shared")
	require.True(t, allowed.ForwardRequestCredentials)
	require.NotSame(t, denied, allowed)
	assert.Equal(t, restored.Cluster, allowed.Cluster)
}

func TestMultiplexerDynamicExecHelper(t *testing.T) {
	marker := os.Getenv("HEADLAMP_DYNAMIC_EXEC_MARKER")
	if marker == "" {
		return
	}

	require.NoError(t, os.WriteFile(marker, []byte("executed"), 0o600)) //nolint:gosec // Test subprocess marker.
}

func TestEstablishClusterConnectionUsesServiceAccountToken(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, true)
	tokenFile := writeTestTokenFile(t)

	var receivedAuth string

	mockServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")

		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Fatalf("WebSocket upgrade failed: %v", err)
		}

		defer func() { _ = ws.Close() }()
	}))
	defer mockServer.Close()

	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server: mockServer.URL,
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	requestToken := "proxy-token"
	conn, err := m.establishClusterConnectionContext(
		t.Context(),
		m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn),
		"test-user", "watch=true", "watch=true", "",
		&requestToken,
		nil,
	)
	require.NoError(t, err)
	require.NotNil(t, conn)

	if conn.WSConn != nil {
		_ = conn.WSConn.Close()
	}

	close(conn.Done)

	assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
	require.NotNil(t, conn.Token)
	assert.Equal(t, testServiceAccountToken, *conn.Token)
}

// newWebSocketUpgradeServer returns a TLS server that upgrades every request
// to a WebSocket and records the Authorization header and path it received.
func newWebSocketUpgradeServer(receivedAuth, receivedPath *string) *httptest.Server {
	return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*receivedAuth = r.Header.Get("Authorization")
		*receivedPath = r.URL.Path

		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()
	}))
}

func TestEstablishClusterConnectionUsesAPIProxy(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	var receivedAuth, receivedPath string

	// The proxy is a TLS server with a self-signed certificate; the context
	// opts into api-proxy-skip-tls-verify so the dial succeeds.
	proxyServer := newWebSocketUpgradeServer(&receivedAuth, &receivedPath)
	defer proxyServer.Close()

	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			// Unroutable on purpose: the dial must go to the proxy instead.
			Server: "https://kube-apiserver.invalid:6443",
		},
		AuthInfo: &api.AuthInfo{},
		OidcConf: &kubeconfig.OidcConfig{
			APIProxy: &kubeconfig.APIProxySettings{URL: proxyServer.URL + "/kubernetes", SkipTLSVerify: true},
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	oidcBearer := "user-oidc"
	conn, err := m.establishClusterConnectionContext(
		t.Context(),
		m.createConnectionKey("test-cluster", "/api/v1/pods", "test-user", clientConn),
		"test-user", "watch=true", "watch=true", "",
		&oidcBearer,
		nil,
	)
	require.NoError(t, err)
	require.NotNil(t, conn)

	if conn.WSConn != nil {
		_ = conn.WSConn.Close()
	}

	close(conn.Done)

	assert.Equal(t, "Bearer "+oidcBearer, receivedAuth)
	assert.Equal(t, "/kubernetes/api/v1/pods", receivedPath, "proxy path prefix must be preserved")
}

func TestReconnect(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Create a mock Kubernetes API server
	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	// Add a mock cluster config with our test server URL
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                   mockServer.URL,
			InsecureSkipTLSVerify:    true,
			CertificateAuthorityData: nil,
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Create initial connection
	conn := m.createConnection("test-cluster", "test-user", "/api/v1/services", "watch=true", clientConn, nil)
	wsConn, wsServer := createTestWebSocketConnection()

	defer wsServer.Close()

	conn.WSConn = wsConn.conn
	conn.Status.State = StateError // Simulate an error state
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.connections[connKey] = conn

	// Test successful reconnection
	newConn, err := m.reconnect(conn, conn.Query, nil)
	require.NoError(t, err)
	t.Cleanup(newConn.safeClose)
	newConn.mu.RLock()
	assert.Equal(t, StateConnected, newConn.Status.State)
	newConn.mu.RUnlock()
	assert.Equal(t, conn.ClusterID, newConn.ClusterID)
	assert.Equal(t, conn.UserID, newConn.UserID)
	assert.Equal(t, conn.Path, newConn.Path)
	assert.Equal(t, conn.Query, newConn.Query)

	readMultiplexerTestMessage(t, clientConn.conn, "STATUS") // Replacement connected.
	require.NoError(t, m.writeMessageToCluster(newConn, []byte("after reconnect")))
	assert.Equal(t, "after reconnect", readMultiplexerTestMessage(t, clientConn.conn, "DATA").Data)

	// The replaced connection has been closed.
	newConn, err = m.reconnect(conn, conn.Query, nil)
	assert.ErrorIs(t, err, errSubscriptionInactive)
	assert.Nil(t, newConn)

	conn = m.createConnection("non-existent", "test-user", "/api/v1/pods", "watch=true", clientConn, nil)
	connKey = m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()
	newConn, err = m.reconnect(conn, conn.Query, nil)
	assert.ErrorContains(t, err, "getting context: key not found")
	assert.Nil(t, newConn)
}

func TestReconnectDoesNotRestoreClosedSubscription(t *testing.T) {
	upstream := createMockKubeAPIServer()
	t.Cleanup(upstream.Close)

	dialStarted := make(chan struct{})
	finishDial := make(chan struct{})
	unblockDial := sync.OnceFunc(func() { close(finishDial) })
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(dialStarted)
		<-finishDial
		upstream.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	t.Cleanup(unblockDial)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                server.URL,
			InsecureSkipTLSVerify: true,
		},
	}))
	m := NewMultiplexer(store, false)
	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=true", client, nil)
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, client, conn.Query)
	m.connections[key] = conn

	result := make(chan error, 1)

	go func() {
		_, err := m.reconnect(conn, conn.Query, nil)
		result <- err
	}()

	select {
	case <-dialStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("reconnect did not reach the upstream server")
	}

	m.closeConnection(key)
	unblockDial()

	select {
	case err := <-result:
		require.ErrorContains(t, err, "subscription changed")
	case <-time.After(3 * time.Second):
		t.Fatal("reconnect did not finish")
	}

	assert.Empty(t, m.connections)
}

// TestReconnect_RefusesExpiredImpersonation checks that an automatic reconnect -- which has no
// client message in flight to re-verify a fresh token against -- refuses to reestablish a
// connection under an identity whose verified token has since expired, and cleans up the stale
// map entry rather than leaving it pointing at the connection it just closed.
// TestProcessClientMessage_ClosesConnectionWhenIdentityCannotBeReverified checks that a message
// whose identity fails re-verification closes the client's WebSocket connection, rather than
// just reporting an error for that one message. The upgrade request's cookie is fixed for the
// socket's whole lifetime and can never pick up a token the browser has since refreshed, so
// leaving the connection open would mean every later message keeps failing the same way,
// forever; closing it is what lets the frontend's existing reconnect logic open a fresh
// handshake with a current cookie.
func TestProcessClientMessage_ClosesConnectionWhenIdentityCannotBeReverified(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.resolveImpersonation = func(
		r *http.Request, clusterName string, kContext *kubeconfig.Context,
	) (*kubeconfig.Impersonation, error) {
		return nil, fmt.Errorf("token expired")
	}

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	msg := Message{ClusterID: "test-cluster", Path: "/api/v1/pods", UserID: "test-user", Type: "REQUEST"}

	m.processClientMessage(req, clientConn, msg)

	err := clientConn.WriteMessage(websocket.TextMessage, []byte("ping"))
	require.Error(t, err, "the client connection should have been closed after identity re-verification failed")
}

// TestProcessClientMessage_UnknownClusterWithImpersonationDoesNotPanic locks in that an unknown
// cluster ID is handled cleanly under --oidc-use-impersonation, using the real resolver (not a
// mock): getClusterContextWithFallback returns a nil *kubeconfig.Context on lookup failure, and
// impersonationForRequest's shouldUseImpersonationForContext check must stay nil-safe for it.
func TestProcessClientMessage_UnknownClusterWithImpersonationDoesNotPanic(t *testing.T) {
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeconfig.NewContextStore(),
			},
			OidcClientID:     "headlamp",
			OidcIdpIssuerURL: "https://example.com",
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	m := NewMultiplexer(cfg.KubeConfigStore, false)
	m.resolveImpersonation = func(
		r *http.Request, clusterName string, kContext *kubeconfig.Context,
	) (*kubeconfig.Impersonation, error) {
		return cfg.impersonationForRequest(nil, r, clusterName, kContext)
	}

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	msg := Message{ClusterID: "unknown-cluster", Path: "/api/v1/pods", UserID: "test-user", Type: "REQUEST"}

	require.NotPanics(t, func() {
		m.processClientMessage(req, clientConn, msg)
	})
}

func TestReconnect_RefusesExpiredImpersonation(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                mockServer.URL,
			InsecureSkipTLSVerify: true,
		},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/services", "watch=true", clientConn, nil)

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn.WSConn = wsConn.conn
	conn.Status.State = StateError
	conn.impersonation = &kubeconfig.Impersonation{Username: "alice", Expiry: time.Now().Add(-time.Minute)}

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	newConn, err := m.reconnect(conn, conn.Query, nil)
	require.Error(t, err)
	assert.Nil(t, newConn)
	assert.Contains(t, err.Error(), "expired")

	m.mutex.RLock()
	_, stillMapped := m.connections[connKey]
	m.mutex.RUnlock()
	assert.False(t, stillMapped, "a refused reconnect must remove the stale connection entry")

	assert.True(t, conn.IsClosed(), "a refused reconnect must close the old connection")
}

// TestCheckConnectionIdentity_UpdatesStoredImpersonationExpiry locks in the fix for a gap this
// package's own reconnect logic could hit: sameImpersonation only compares Username and Groups,
// not Expiry, so a freshly verified token for the same identity passed this check without ever
// updating the connection's stored impersonation. reconnect (exercised by
// TestReconnect_RefusesExpiredImpersonation above) reuses that stored impersonation with no
// client message available to re-verify against, so a stale Expiry left over from whenever the
// connection was first established would cause a later automatic reconnect to be wrongly
// refused as expired, even though a newer token had since been verified for this very
// connection.
func TestCheckConnectionIdentity_UpdatesStoredImpersonationExpiry(t *testing.T) {
	conn := &Connection{}
	conn.impersonation = &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"dev"},
		Expiry:   time.Now().Add(-time.Minute),
	}

	freshExpiry := time.Now().Add(time.Hour)
	fresh := &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"dev"},
		Expiry:   freshExpiry,
	}

	require.NoError(t, checkConnectionIdentity(conn, fresh))

	assert.Equal(t, freshExpiry, conn.impersonation.Expiry,
		"a freshly verified identity's expiry must replace the connection's stale stored one")
}

// TestCheckConnectionIdentity_IgnoresGroupOrder locks in the fix for a gap in sameImpersonation:
// group membership is a set, not a sequence, so a refreshed token repeating the same groups in
// a different order must still be treated as the same identity. Before this fix, checking the
// groups as an ordered slice would reject such a connection with "connection belongs to a
// different identity" purely because of reordering.
func TestCheckConnectionIdentity_IgnoresGroupOrder(t *testing.T) {
	conn := &Connection{}
	conn.impersonation = &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"dev", "ops"},
	}

	reordered := &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"ops", "dev"},
	}

	assert.NoError(t, checkConnectionIdentity(conn, reordered),
		"the same groups in a different order must not be treated as a different identity")
}

// TestCheckConnectionIdentity_IgnoresDuplicateGroups locks in a follow-up fix to the one above:
// sameGroups compared sorted copies but still checked length first, so a duplicate entry (for
// example a refresh changing ["dev", "dev"] to ["dev"]) was treated as a different identity even
// though it has identical authorization semantics. Comparing compacted (deduplicated), sorted
// copies fixes this.
func TestCheckConnectionIdentity_IgnoresDuplicateGroups(t *testing.T) {
	conn := &Connection{}
	conn.impersonation = &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"dev", "dev"},
	}

	deduplicated := &kubeconfig.Impersonation{
		Username: "alice",
		Groups:   []string{"dev"},
	}

	assert.NoError(t, checkConnectionIdentity(conn, deduplicated),
		"a duplicate group entry must not be treated as a different identity")
}

// TestReconnect_SnapshotsIdentityUnderLock locks in the fix for a data race: checkConnectionIdentity
// writes conn.impersonation/conn.Token under conn.mu for each client message, while reconnect used
// to read them directly and unsynchronized while establishing the replacement connection. Those
// paths run on different goroutines in production -- the per-message handler and the heartbeat
// loop -- and can execute concurrently. This runs both concurrently (meaningful under `go test
// -race`) to prove the snapshot added to reconnect removes the race; functionally, it also still
// refuses the reconnect once the stored impersonation is expired, matching
// TestReconnect_RefusesExpiredImpersonation above.
func TestReconnect_SnapshotsIdentityUnderLock(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                mockServer.URL,
			InsecureSkipTLSVerify: true,
		},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/services", "watch=true", clientConn, nil)

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn.WSConn = wsConn.conn
	conn.Status.State = StateError
	conn.impersonation = &kubeconfig.Impersonation{Username: "alice", Expiry: time.Now().Add(-time.Minute)}

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	stop := make(chan struct{})

	var wg sync.WaitGroup

	wg.Add(1)

	go func() {
		defer wg.Done()

		for {
			select {
			case <-stop:
				return
			default:
				fresh := &kubeconfig.Impersonation{Username: "alice", Expiry: time.Now().Add(-time.Minute)}
				_ = checkConnectionIdentity(conn, fresh)
			}
		}
	}()

	_, err := m.reconnect(conn, conn.Query, nil)

	close(stop)
	wg.Wait()

	require.Error(t, err)
	assert.Contains(t, err.Error(), "expired")
}

func TestCreateWrapperMessage(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn := &Connection{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		Query:     "watch=true",
		UserID:    "test-user",
	}

	// Test text message
	textMsg := []byte("Hello, World!")
	wrapperMsg := m.createWrapperMessage(conn, websocket.TextMessage, textMsg)
	assert.Equal(t, "test-cluster", wrapperMsg.ClusterID)
	assert.Equal(t, "/api/v1/pods", wrapperMsg.Path)
	assert.Equal(t, "watch=true", wrapperMsg.Query)
	assert.Equal(t, "test-user", wrapperMsg.UserID)
	assert.Equal(t, "Hello, World!", wrapperMsg.Data)
	assert.False(t, wrapperMsg.Binary)

	// Test binary message
	binaryMsg := []byte{0x01, 0x02, 0x03}
	wrapperMsg = m.createWrapperMessage(conn, websocket.BinaryMessage, binaryMsg)
	assert.Equal(t, "test-cluster", wrapperMsg.ClusterID)
	assert.Equal(t, "/api/v1/pods", wrapperMsg.Path)
	assert.Equal(t, "watch=true", wrapperMsg.Query)
	assert.Equal(t, "test-user", wrapperMsg.UserID)
	assert.Equal(t, "AQID", wrapperMsg.Data) // Base64 encoded
	assert.True(t, wrapperMsg.Binary)
}

func TestHandleConnectionError(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	msg := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
	}

	testError := fmt.Errorf("test error")

	// Capture the error message sent to the client
	var receivedMsg Message

	done := make(chan bool)

	go func() {
		_, rawMsg, err := clientConn.ReadMessage()
		if err != nil {
			t.Errorf("Error reading message: %v", err)

			done <- true

			return
		}

		err = json.Unmarshal(rawMsg, &receivedMsg)
		if err != nil {
			t.Errorf("Error unmarshaling message: %v", err)

			done <- true

			return
		}

		done <- true
	}()

	m.handleConnectionError(clientConn, msg, testError)

	select {
	case <-done:
		assert.Equal(t, "ERROR", receivedMsg.Type)
		assert.Contains(t, receivedMsg.Data, `"error":"test error"`)
	case <-time.After(time.Second):
		t.Fatal("Test timed out")
	}
}

//nolint:funlen // Test covers echo server setup, websocket communication, and assertions
func TestReadClientMessage_InvalidMessage(t *testing.T) {
	contextStore := kubeconfig.NewContextStore()
	m := NewMultiplexer(contextStore, false)

	// Create a server that will echo messages back
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		}
		ws, err := upgrader.Upgrade(w, r, nil)
		require.NoError(t, err)

		defer func() { _ = ws.Close() }()

		// Echo messages back
		for {
			messageType, p, err := ws.ReadMessage()
			if err != nil {
				return
			}

			err = ws.WriteMessage(messageType, p)
			if err != nil {
				return
			}
		}
	}))
	defer server.Close()

	// Connect to the server
	dialer := newTestDialer()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	//nolint:bodyclose // Dialer HTTP response body is managed by websocket connection
	clientConn, _, err := dialer.Dial(wsURL, nil)
	require.NoError(t, err)

	defer func() { _ = clientConn.Close() }()

	// Test completely invalid JSON
	err = clientConn.WriteMessage(websocket.TextMessage, []byte("not json at all"))
	require.NoError(t, err)

	msg, isFatal, err := m.readClientMessage(clientConn)
	require.Error(t, err)
	assert.False(t, isFatal)
	assert.Equal(t, Message{}, msg)

	// Test JSON with invalid data type
	err = clientConn.WriteJSON(map[string]interface{}{
		"type": "INVALID",
		"data": 123, // data should be string
	})
	require.NoError(t, err)

	msg, isFatal, err = m.readClientMessage(clientConn)
	require.Error(t, err)
	assert.False(t, isFatal)
	assert.Equal(t, Message{}, msg)

	// Test empty JSON object
	err = clientConn.WriteMessage(websocket.TextMessage, []byte("{}"))
	require.NoError(t, err)

	msg, isFatal, err = m.readClientMessage(clientConn)
	// Empty message is valid JSON but will be unmarshaled into an empty Message struct
	require.NoError(t, err)
	assert.False(t, isFatal)
	assert.Equal(t, Message{}, msg)

	// Test missing required fields
	err = clientConn.WriteJSON(map[string]interface{}{
		"data": "some data",
		// Missing type field
	})
	require.NoError(t, err)

	msg, isFatal, err = m.readClientMessage(clientConn)
	// Missing fields are allowed by json.Unmarshal
	require.NoError(t, err)
	assert.False(t, isFatal)
	assert.Equal(t, Message{Data: "some data"}, msg)
}

func TestUpdateStatus_WithError(t *testing.T) {
	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := &Connection{
		Status: ConnectionStatus{},
		Done:   make(chan struct{}),
		Client: clientConn,
	}

	// Test error state with message
	testErr := fmt.Errorf("test error")
	conn.updateStatus(StateError, testErr)
	assert.Equal(t, StateError, conn.Status.State)
	assert.Equal(t, testErr.Error(), conn.Status.Error)

	// Test state change without error
	conn.closed = false
	conn.closeOnce = sync.Once{}
	conn.Done = make(chan struct{})
	conn.updateStatus(StateConnected, nil)
	assert.Equal(t, StateConnected, conn.Status.State)
	assert.Empty(t, conn.Status.Error)

	// Test with closed connection - state should remain error
	conn.updateStatus(StateError, testErr)
	assert.Equal(t, StateError, conn.Status.State)
	assert.Equal(t, testErr.Error(), conn.Status.Error)

	select {
	case <-conn.Done:
	default:
		close(conn.Done)
	}

	conn.closed = true // Mark connection as closed

	// Try to update state after close - should not change
	conn.updateStatus(StateConnected, nil)
	assert.Equal(t, StateError, conn.Status.State)      // State should not change after close
	assert.Equal(t, testErr.Error(), conn.Status.Error) // Error should remain
}

func TestMonitorConnection_ReconnectFailure(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Add an invalid cluster config to force reconnection failure
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server: "https://invalid-server:8443",
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn, nil)
	wsConn, wsServer := createTestWebSocketConn()

	defer wsServer.Close()

	conn.WSConn = wsConn

	// Start monitoring
	done := make(chan struct{})

	go func() {
		m.monitorConnection(conn)
		close(done)
	}()

	// Force connection closure and error state
	conn.updateStatus(StateError, fmt.Errorf("forced error"))
	_ = conn.WSConn.Close()

	// Wait briefly to ensure error state is set
	time.Sleep(50 * time.Millisecond)

	// Verify connection is in error state
	assert.Equal(t, StateError, conn.Status.State)
	assert.NotEmpty(t, conn.Status.Error)

	select {
	case <-conn.Done:
	default:
		close(conn.Done)
	}

	<-done
}

func TestHandleClientWebSocket_InvalidMessages(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.HandleClientWebSocket(w, r)
	}))

	defer server.Close()

	// Test invalid JSON
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	ws, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)

	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	err = ws.WriteMessage(websocket.TextMessage, []byte("invalid json"))
	require.NoError(t, err)

	err = ws.WriteJSON(Message{
		Type:      "INVALID_TYPE",
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
	})

	require.NoError(t, err)

	_, message, err := ws.ReadMessage()
	require.NoError(t, err)
	assert.Contains(t, string(message), "ERROR")

	_ = ws.Close()
}

func TestSendIfNewResourceVersion_VersionComparison(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := &Connection{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
		Client:    clientConn,
	}

	// Initialize lastVersion pointer
	lastVersion := ""

	// Test initial version
	message := []byte(`{"metadata":{"resourceVersion":"100"}}`)
	err := m.sendIfNewResourceVersion(message, conn, clientConn, &lastVersion)
	require.NoError(t, err)
	assert.Equal(t, "100", lastVersion)

	// Test same version - should not send
	err = m.sendIfNewResourceVersion(message, conn, clientConn, &lastVersion)
	require.NoError(t, err)
	assert.Equal(t, "100", lastVersion)

	// Test newer version
	message = []byte(`{"metadata":{"resourceVersion":"200"}}`)
	err = m.sendIfNewResourceVersion(message, conn, clientConn, &lastVersion)
	require.NoError(t, err)
	assert.Equal(t, "200", lastVersion)

	// Test invalid JSON
	message = []byte(`invalid json`)
	err = m.sendIfNewResourceVersion(message, conn, clientConn, &lastVersion)
	assert.NoError(t, err)
	assert.Equal(t, "200", lastVersion) // Version should not change on error

	// Test missing resourceVersion
	message = []byte(`{"metadata":{}}`)
	err = m.sendIfNewResourceVersion(message, conn, clientConn, &lastVersion)
	require.NoError(t, err) // Should not error, but also not update version
	assert.Equal(t, "200", lastVersion)
}

func TestSendCompleteMessage_ClosedConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := &Connection{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		UserID:    "test-user",
		Query:     "watch=true",
	}

	// Test successful complete message
	err := m.sendCompleteMessage(conn, clientConn)
	require.NoError(t, err)

	// Verify the message
	_, message, err := clientConn.ReadMessage()
	require.NoError(t, err)

	var msg Message

	err = json.Unmarshal(message, &msg)
	require.NoError(t, err)

	assert.Equal(t, "COMPLETE", msg.Type)
	assert.Equal(t, conn.ClusterID, msg.ClusterID)
	assert.Equal(t, conn.Path, msg.Path)
	assert.Equal(t, conn.Query, msg.Query)
	assert.Equal(t, conn.UserID, msg.UserID)

	// Test sending to closed connection
	_ = clientConn.Close()
	err = m.sendCompleteMessage(conn, clientConn)
	assert.NoError(t, err)
}

func TestSendCompleteMessage_ErrorConditions(t *testing.T) {
	tests := []struct {
		name          string
		setupConn     func(*Connection, *WSConnLock)
		expectedError bool
	}{
		{
			name: "connection already marked as closed",
			setupConn: func(conn *Connection, _ *WSConnLock) {
				conn.closed = true
			},
			expectedError: false,
		},
		{
			name: "normal closure",
			setupConn: func(_ *Connection, clientConn *WSConnLock) {
				//nolint:errcheck,gosec // Close message write error ignored in test cleanup helper
				clientConn.WriteMessage(websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
				_ = clientConn.Close()
			},
			expectedError: false,
		},
		{
			name: "unexpected close error",
			setupConn: func(_ *Connection, clientConn *WSConnLock) {
				//nolint:errcheck,gosec // Close message write error ignored in test cleanup helper
				clientConn.WriteMessage(websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseProtocolError, ""))
				_ = clientConn.Close()
			},
			expectedError: false, // All errors return nil now
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := NewMultiplexer(kubeconfig.NewContextStore(), false)
			clientConn, clientServer := createTestWebSocketConnection()

			defer clientServer.Close()

			conn := &Connection{
				ClusterID: "test-cluster",
				Path:      "/api/v1/pods",
				UserID:    "test-user",
				Query:     "watch=true",
			}

			tt.setupConn(conn, clientConn)
			err := m.sendCompleteMessage(conn, clientConn)

			if tt.expectedError {
				assert.Error(t, err)
			} else {
				assert.NoError(t, err)
			}
		})
	}
}

func TestGetOrCreateConnection_TokenRefresh(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Create a mock Kubernetes API server
	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	// Add a mock cluster config with our test server URL
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                   mockServer.URL,
			InsecureSkipTLSVerify:    true,
			CertificateAuthorityData: nil,
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Create initial connection with original token
	originalToken := "original-token"
	msg := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		Query:     "watch=true",
		UserID:    "test-user",
	}

	conn, err := m.getOrCreateConnection(msg, clientConn, &originalToken, nil)
	assert.NoError(t, err)
	assert.NotNil(t, conn)
	assert.Equal(t, &originalToken, conn.Token)

	// Now send a new message with a new token
	newToken := "new-refreshed-token"

	// A changed token cannot inherit the original token's authenticated socket.
	conn2, err := m.getOrCreateConnection(msg, clientConn, &newToken, nil)
	require.ErrorContains(t, err, "connection credentials changed")
	require.Nil(t, conn2)
	assert.Equal(t, &originalToken, conn.Token)

	conn2, err = m.getOrCreateConnection(msg, clientConn, &originalToken, nil)
	require.NoError(t, err)
	assert.Same(t, conn, conn2)
	t.Cleanup(conn.safeClose)
}

func TestGetOrCreateConnectionDoesNotOverwriteServiceAccountToken(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, true)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	serviceAccountToken := "service-account-token"
	conn := m.createConnection(
		"test-cluster",
		"test-user",
		"/api/v1/pods",
		"watch=true",
		clientConn,
		&serviceAccountToken,
	)
	conn.usesServiceAccountToken = true

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.connections[connKey] = conn

	// No context is stored to match a stateless context that expired while
	// the WebSocket stayed open.
	requestToken := "user-cookie-token"
	msg := Message{
		ClusterID: conn.ClusterID,
		Path:      conn.Path,
		Query:     conn.Query,
		UserID:    conn.UserID,
	}

	refreshedConn, err := m.getOrCreateConnection(msg, clientConn, &requestToken, nil)
	require.NoError(t, err)
	assert.Equal(t, conn, refreshedConn)
	require.NotNil(t, refreshedConn.Token)
	assert.Equal(t, serviceAccountToken, *refreshedConn.Token)
}

func TestReconnect_WithToken(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	// Create a mock Kubernetes API server
	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	// Add a mock cluster config with our test server URL
	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                   mockServer.URL,
			InsecureSkipTLSVerify:    true,
			CertificateAuthorityData: nil,
		},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Create initial connection with original token
	originalToken := "original-token"
	conn := m.createConnection("test-cluster", "test-user", "/api/v1/services", "watch=true", clientConn, &originalToken)
	wsConn, wsServer := createTestWebSocketConnection()

	defer wsServer.Close()

	conn.WSConn = wsConn.conn
	conn.Status.State = StateError // Simulate an error state

	// Add the connection to the multiplexer's connections map
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.connections[connKey] = conn

	// Test reconnection with the same token
	newConn, err := m.reconnect(conn, conn.Query, nil)
	require.NoError(t, err)
	t.Cleanup(newConn.safeClose)
	assert.Equal(t, &originalToken, newConn.Token, "Token should be preserved during reconnection")

	// Rejected replacement credentials must not change later reconnect authentication.
	newToken := "new-refreshed-token"
	require.ErrorContains(t, m.refreshConnectionToken(newConn, &newToken), "connection credentials changed")

	// Reconnect with the original authenticated credential.
	reconnConn, err := m.reconnect(newConn, newConn.Query, nil)
	require.NoError(t, err)
	t.Cleanup(reconnConn.safeClose)
	assert.Equal(t, &originalToken, reconnConn.Token)
}

func TestMonitorConnection_Reconnect(t *testing.T) {
	contextStore := kubeconfig.NewContextStore()
	m := NewMultiplexer(contextStore, false)

	// Create a server that will accept the connection and then close it
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		}
		ws, err := upgrader.Upgrade(w, r, nil)
		require.NoError(t, err)

		defer func() { _ = ws.Close() }()

		// Keep connection alive briefly
		time.Sleep(100 * time.Millisecond)
	}))

	defer server.Close()

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/services", "", clientConn)

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	tlsConfig := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // Test server uses self-signed TLS certificates

	ws, err := m.dialWebSocket(wsURL, tlsConfig, "", nil, nil)
	require.NoError(t, err)

	conn.WSConn = ws

	// Start monitoring in a goroutine
	go m.monitorConnection(conn)

	// Wait for state transitions
	time.Sleep(300 * time.Millisecond)

	// Verify connection status, it should be in error state or connecting
	assert.Contains(t, []ConnectionState{StateError, StateConnecting}, conn.Status.State)

	// Clean up
	select {
	case <-conn.Done:
	default:
		close(conn.Done)
	}
}

func TestWriteMessageToCluster(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clusterConn, clusterServer := createTestWebSocketConnection()

	defer clusterServer.Close()

	conn := &Connection{
		ClusterID: "test-cluster",
		WSConn:    clusterConn.conn,
		Status:    ConnectionStatus{State: StateConnected},
	}

	testMessage := []byte("Hello, Cluster!")

	// Capture the message sent to the cluster
	var receivedMessage []byte

	done := make(chan bool)

	go func() {
		_, receivedMessage, _ = clusterConn.conn.ReadMessage()

		done <- true
	}()

	err := m.writeMessageToCluster(conn, testMessage)
	assert.NoError(t, err)

	select {
	case <-done:
		assert.Equal(t, testMessage, receivedMessage)
	case <-time.After(time.Second):
		t.Fatal("Test timed out")
	}

	// Test error case
	_ = clusterConn.Close()

	err = m.writeMessageToCluster(conn, testMessage)

	assert.Error(t, err)
	assert.Equal(t, StateError, conn.Status.State)
}

func TestHandleClusterMessages(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "watch=true", clientConn)
	conn.WSConn = wsConn.conn

	done := make(chan struct{})

	go func() {
		m.handleClusterMessages(conn, clientConn)
		close(done)
	}()

	// Send a test message from the cluster
	testMessage := []byte(`{"metadata":{"resourceVersion":"1"},"kind":"Pod","apiVersion":"v1","metadata":{"name":"test-pod"}}`) //nolint:lll // Long JSON payload in test message
	err := wsConn.WriteMessage(websocket.TextMessage, testMessage)
	require.NoError(t, err)

	// Read the message from the client connection
	var msg Message

	err = clientConn.ReadJSON(&msg)
	require.NoError(t, err)

	assert.Equal(t, "test-cluster", msg.ClusterID)
	assert.Equal(t, "/api/v1/pods", msg.Path)
	assert.Equal(t, "watch=true", msg.Query)
	assert.Equal(t, "test-user", msg.UserID)

	// Close the connection
	_ = wsConn.Close()

	// Wait for handleClusterMessages to finish
	select {
	case <-done:
		// Function completed successfully
	case <-time.After(5 * time.Second):
		t.Fatal("Test timed out")
	}
}

// TestGetOrCreateConnection_ClosesStaleConnectionOnIdentityMismatch locks in the fix for a
// privilege-leak gap: checkConnectionIdentity failing (a refreshed token's identity no longer
// matches the one the connection was opened for) used to just return an error, leaving the
// existing connection's upstream watch mapped and running. handleClusterMessages would keep
// reading from it and forwarding its events to the client indefinitely under the old identity's
// privileges, even though the message carrying the new identity was itself rejected. The fix
// closes and removes that stale connection as part of rejecting the mismatch, which this proves
// by showing the forwarding loop (handleClusterMessages) actually stops -- not just that the
// mismatched request errors -- so no further old-identity event can reach the client.
func TestGetOrCreateConnection_ClosesStaleConnectionOnIdentityMismatch(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	wsConn, wsServer := createTestWebSocketConnection()
	defer wsServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "watch=true", clientConn)
	conn.WSConn = wsConn.conn
	conn.impersonation = &kubeconfig.Impersonation{Username: "alice", Groups: []string{"dev"}}

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)
	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	done := make(chan struct{})

	go func() {
		m.handleClusterMessages(conn, clientConn)
		close(done)
	}()

	// Prove the pipe is alive, under alice's identity, before the mismatch.
	firstMessage := []byte(`{"metadata":{"resourceVersion":"1"},"kind":"Pod","apiVersion":"v1"}`)
	require.NoError(t, wsConn.WriteMessage(websocket.TextMessage, firstMessage))

	var msg Message
	require.NoError(t, clientConn.ReadJSON(&msg))

	// A later message claiming a different verified identity for the same connection key must
	// be rejected...
	msgReq := Message{
		ClusterID: "test-cluster", Path: "/api/v1/pods", Query: "watch=true", UserID: "test-user", Type: "REQUEST",
	}
	mismatched := &kubeconfig.Impersonation{Username: "bob", Groups: []string{"dev"}}

	_, err := m.getOrCreateConnection(msgReq, clientConn, nil, mismatched)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "different identity")

	// ...and that rejection must tear down the stale connection, so its forwarding loop stops
	// rather than continuing to deliver alice's watch events under her now-superseded identity.
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("handleClusterMessages did not stop after the identity mismatch")
	}

	assert.True(t, conn.IsClosed(), "the stale connection must be closed after an identity mismatch")

	m.mutex.RLock()
	_, stillMapped := m.connections[connKey]
	m.mutex.RUnlock()
	assert.False(t, stillMapped, "the stale connection must be removed from the connection map")
}

func TestSendCompleteMessage(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := createTestConnection("test-cluster-1", "test-user-1", "/api/v1/pods", "", clientConn)

	// Test sending complete message
	err := m.sendCompleteMessage(conn, clientConn)
	assert.NoError(t, err)

	// Verify the complete message was sent
	var msg Message

	err = clientConn.ReadJSON(&msg)
	require.NoError(t, err)
	assert.Equal(t, "COMPLETE", msg.Type)
	assert.Equal(t, conn.ClusterID, msg.ClusterID)
	assert.Equal(t, conn.Path, msg.Path)
	assert.Equal(t, conn.Query, msg.Query)
	assert.Equal(t, conn.UserID, msg.UserID)

	// Test sending to closed connection
	conn.closed = true
	err = m.sendCompleteMessage(conn, clientConn)
	assert.NoError(t, err) // Should return nil for closed connection
}

func TestSendDataMessage(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	clientConn, clientServer := createTestWebSocketConnection()

	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)

	// Test sending a text message
	textMsg := []byte("Hello, World!")
	err := m.sendDataMessage(conn, clientConn, websocket.TextMessage, textMsg)
	assert.NoError(t, err)

	// Verify text message
	var msg Message

	err = clientConn.ReadJSON(&msg)
	require.NoError(t, err)
	assert.Equal(t, string(textMsg), msg.Data)
	assert.False(t, msg.Binary)

	// Test sending a binary message
	binaryMsg := []byte{0x01, 0x02, 0x03}
	err = m.sendDataMessage(conn, clientConn, websocket.BinaryMessage, binaryMsg)
	assert.NoError(t, err)

	// Verify binary message
	err = clientConn.ReadJSON(&msg)
	require.NoError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString(binaryMsg), msg.Data)
	assert.True(t, msg.Binary)

	// Test sending to closed connection
	conn.closed = true
	err = m.sendDataMessage(conn, clientConn, websocket.TextMessage, textMsg)
	assert.NoError(t, err) // Should return nil even for closed connection
}

// runConcurrentLockStress fires updateStatus and sendDataMessage
// simultaneously for n iterations to surface lock-order deadlocks.
func runConcurrentLockStress(
	m *Multiplexer,
	conn *Connection,
	clientConn *WSConnLock,
	iterations int,
) <-chan struct{} {
	finished := make(chan struct{})

	go func() {
		defer close(finished)

		var start sync.WaitGroup

		for i := 0; i < iterations; i++ {
			start.Add(1)

			var wg sync.WaitGroup

			wg.Add(2)

			go func() {
				defer wg.Done()

				start.Wait()

				conn.updateStatus(StateConnected, nil)
			}()

			go func() {
				defer wg.Done()

				start.Wait()

				_ = m.sendDataMessage(conn, clientConn, websocket.TextMessage, []byte("test"))
			}()

			// Release both goroutines simultaneously.
			start.Done()

			wg.Wait()
		}
	}()

	return finished
}

// TestConcurrentUpdateStatusAndSendDataMessage is a regression test that verifies
// updateStatus and sendDataMessage can run concurrently without deadlocking.
//
// Before the fix, sendDataMessage acquired writeMu then mu (nested), while
// updateStatus acquired mu then writeMu, creating a lock-order inversion
// (ABBA deadlock). The fix changed sendDataMessage to acquire each lock
// sequentially (writeMu → unlock → mu → unlock), eliminating the nested
// acquisition entirely.
func TestConcurrentUpdateStatusAndSendDataMessage(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)

	// Drain messages from the client side so writes don't block on a full buffer.
	done := make(chan struct{})

	go func() {
		defer close(done)

		for {
			var msg json.RawMessage
			if err := clientConn.ReadJSON(&msg); err != nil {
				return
			}
		}
	}()

	// Clean up the reader goroutine so it does not leak after the test.
	t.Cleanup(func() {
		_ = clientConn.conn.Close()

		<-done
	})

	// Run updateStatus and sendDataMessage concurrently.
	// If the lock order is inverted, this will deadlock and the test will
	// exceed its timeout.
	finished := runConcurrentLockStress(m, conn, clientConn, 50)

	select {
	case <-finished:
		// Success: no deadlock.
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock detected: concurrent updateStatus and sendDataMessage blocked for 5s")
	}
}

// =============================================================================
// Benchmarks — validate hot-path performance optimizations.
// =============================================================================

// newBenchmarkWSClient creates a mock WebSocket server and returns a connected
// WSConnLock for use in benchmarks. Registers cleanup on b.Cleanup.
func newBenchmarkWSClient(b *testing.B) *WSConnLock {
	b.Helper()

	mockServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))

	b.Cleanup(mockServer.Close)

	wsURL := "ws" + strings.TrimPrefix(mockServer.URL, "http")

	wsConn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		b.Fatalf("failed to dial mock server: %v", err)
	}

	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}

	b.Cleanup(func() { _ = wsConn.Close() })

	return NewWSConnLock(wsConn)
}

// benchWatchEventMsg is a typical Kubernetes watch event message used in benchmarks.
var benchWatchEventMsg = []byte(`{
	"type": "MODIFIED",
	"object": {
		"apiVersion": "v1", "kind": "Pod",
		"metadata": {
			"name": "nginx-5d87f4f9b4-abc12", "namespace": "default",
			"resourceVersion": "123456", "uid": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
			"labels": {"app": "nginx", "pod-template-hash": "5d87f4f9b4"}
		},
		"spec": {"containers": [{"name": "nginx", "image": "nginx:1.21"}]},
		"status": {"phase": "Running"}
	}
}`)

// BenchmarkSendIfNewResourceVersion measures the allocation overhead of
// extracting metadata.resourceVersion from a typical Kubernetes watch event.
// This is the hottest path in the multiplexer.
func BenchmarkSendIfNewResourceVersion(b *testing.B) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn := &Connection{
		ClusterID: "test-cluster",
		Path:      "/api/v1/namespaces/default/pods",
		Query:     "watch=true",
		UserID:    "user-1",
	}

	clientConn := newBenchmarkWSClient(b)
	lastRV := "123456"

	b.ResetTimer()
	b.ReportAllocs()

	for i := 0; i < b.N; i++ {
		_ = m.sendIfNewResourceVersion(benchWatchEventMsg, conn, clientConn, &lastRV)
	}
}

// BenchmarkSendIfNewResourceVersion_DirectMetadata benchmarks the case where
// resourceVersion is at the top-level metadata (non-watch event format).
func BenchmarkSendIfNewResourceVersion_DirectMetadata(b *testing.B) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	directMsg := []byte(`{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": {
			"name": "nginx", "namespace": "default",
			"resourceVersion": "789012",
			"uid": "f1e2d3c4-b5a6-0987-fedc-ba0987654321"
		}
	}`)

	conn := &Connection{
		ClusterID: "test-cluster",
		Path:      "/api/v1/namespaces/default/pods",
		UserID:    "user-1",
	}

	clientConn := newBenchmarkWSClient(b)
	lastRV := "789012"

	b.ResetTimer()
	b.ReportAllocs()

	for i := 0; i < b.N; i++ {
		_ = m.sendIfNewResourceVersion(directMsg, conn, clientConn, &lastRV)
	}
}

// benchConnectionKeySink prevents the compiler from optimizing away benchmark work.
var benchConnectionKeySink connectionKey

// BenchmarkCreateConnectionKey measures the allocation overhead of creating
// connection keys used for map lookups on every WebSocket message routing.
func BenchmarkCreateConnectionKey(b *testing.B) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clusterID := "my-production-cluster"
	path := "/api/v1/namespaces/kube-system/pods"
	userID := "user-abc123-def456"
	clientConn := &WSConnLock{}

	b.ResetTimer()
	b.ReportAllocs()

	for i := 0; i < b.N; i++ {
		benchConnectionKeySink = m.createConnectionKey(clusterID, path, userID, clientConn)
	}
}

func TestCalculateBackoffInterval(t *testing.T) {
	baseInterval := 30 * time.Second
	maxInterval := 10 * time.Minute

	tests := []struct {
		failures int
		expected time.Duration
	}{
		{failures: 0, expected: 30 * time.Second},
		{failures: 1, expected: 60 * time.Second},
		{failures: 2, expected: 120 * time.Second},
		{failures: 3, expected: 240 * time.Second},
		{failures: 4, expected: 480 * time.Second},
		{failures: 5, expected: 10 * time.Minute},
		{failures: 6, expected: 10 * time.Minute},
		{failures: 15, expected: 10 * time.Minute},
		{failures: 100, expected: 10 * time.Minute},
	}

	for _, tt := range tests {
		t.Run(fmt.Sprintf("failures_%d", tt.failures), func(t *testing.T) {
			got := calculateBackoffInterval(tt.failures, baseInterval, maxInterval)
			assert.Equal(t, tt.expected, got)
		})
	}
}

func TestSendDataMessage_ReturnsClientWriteErrorOnWriteFailure(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn)
	_ = clientConn.Close()

	err := m.sendDataMessage(conn, clientConn, websocket.TextMessage, []byte("test"))
	require.Error(t, err)

	var writeErr clientWriteError
	assert.ErrorAs(t, err, &writeErr)
}

func createFailServer(t *testing.T, requestTimes *[]time.Time, mu *sync.Mutex) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()

		*requestTimes = append(*requestTimes, time.Now())

		mu.Unlock()

		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))

	t.Cleanup(server.Close)

	return server
}

// assertBackoffResults checks that each gap between reconnect attempts doubles, starting at
// twice the heartbeat interval. A timer never fires early, so each gap is at least its
// expected delay; it must also stay below the next delay, or the backoff did not double.
func assertBackoffResults(t *testing.T, requestTimes []time.Time, mu *sync.Mutex, heartbeat time.Duration) {
	t.Helper()

	mu.Lock()
	times := make([]time.Time, len(requestTimes))
	copy(times, requestTimes)
	mu.Unlock()

	require.GreaterOrEqual(t, len(times), 4)

	expected := 2 * heartbeat

	for i := 1; i < 4; i++ {
		gap := times[i].Sub(times[i-1])

		assert.GreaterOrEqual(t, gap, expected-5*time.Millisecond, "gap %d", i)
		assert.Less(t, gap, 2*expected, "gap %d", i)

		expected *= 2
	}
}

func TestMonitorConnection_ExponentialBackoff(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)
	m.heartbeatInterval = 50 * time.Millisecond

	var (
		requestTimes []time.Time
		mu           sync.Mutex
	)

	failServer := createFailServer(t, &requestTimes, &mu)
	err := store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: failServer.URL},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)
	conn.Status.State = StateError
	conn.WSConn = nil

	// A monitored connection is always registered; a reconnect only retries while it still is.
	m.mutex.Lock()
	m.connections[m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)] = conn
	m.mutex.Unlock()

	done := make(chan struct{})

	go func() {
		m.monitorConnection(conn)
		close(done)
	}()

	require.Eventually(t, func() bool {
		mu.Lock()
		n := len(requestTimes)
		mu.Unlock()

		return n >= 4
	}, 2*time.Second, 10*time.Millisecond)

	select {
	case <-conn.Done:
	default:
		close(conn.Done)
	}

	<-done

	assert.Equal(t, StateClosed, conn.Status.State)
	assertBackoffResults(t, requestTimes, &mu, m.heartbeatInterval)
}

func TestHandleHeartbeatTick_ClosedAndHealthyConnections(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// 1. Closed connection returns (nil, true)
	closedConn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn, nil)
	closedConn.closed = true

	consecutiveFailures := 0
	currentInterval := 30 * time.Second

	ticker := time.NewTicker(currentInterval)
	defer ticker.Stop()

	newConn, stop := m.handleHeartbeatTick(closedConn, &consecutiveFailures, ticker)
	assert.Nil(t, newConn)
	assert.True(t, stop)

	// 2. Connected connection with working WebSocket returns (nil, false)
	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "", clientConn, nil)

	wsConn, wsServer := createTestWebSocketConn()
	defer wsServer.Close()

	conn.WSConn = wsConn
	conn.Status.State = StateConnected

	newConn, stop = m.handleHeartbeatTick(conn, &consecutiveFailures, ticker)
	assert.Nil(t, newConn)
	assert.False(t, stop)
}

// waitForDial waits until a paused handshake server has received a dial.
func waitForDial(t *testing.T, dialStarted <-chan struct{}) {
	t.Helper()

	select {
	case <-dialStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("reconnect did not start dialing")
	}
}

// newPausedHandshakeServer returns a cluster server that holds the WebSocket handshake
// until releaseDial is closed. dialStarted is closed once a dial reaches it, and
// dialedSocketClosed once the client closes the socket it dialed.
func newPausedHandshakeServer() (server *httptest.Server, dialStarted, releaseDial, dialedSocketClosed chan struct{}) {
	dialStarted = make(chan struct{})
	releaseDial = make(chan struct{})
	dialedSocketClosed = make(chan struct{})

	server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(dialedSocketClosed)

		close(dialStarted)
		<-releaseDial

		upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		// ReadMessage only returns once the client closes the socket.
		_, _, _ = ws.ReadMessage()
	}))

	return server, dialStarted, releaseDial, dialedSocketClosed
}

func TestReconnectAbortsIfConnectionClosedDuringDial(t *testing.T) {
	server, dialStarted, releaseDial, dialedSocketClosed := newPausedHandshakeServer()
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	clusterID := "test-cluster"
	path := "/api/v1/pods"
	userID := "test-user"

	err := store.AddContext(&kubeconfig.Context{
		Name:    clusterID,
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	t.Cleanup(func() { _ = clientConn.Close() })

	connKey := m.createConnectionKey(clusterID, path, userID, clientConn, "watch=1")
	conn := m.createConnection(clusterID, userID, path, "watch=1", clientConn, nil)

	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	reconnectErr := make(chan error, 1)

	go func() {
		newConn, err := m.reconnect(conn, conn.Query, errors.New("test heartbeat failure"))
		assert.Nil(t, newConn)

		reconnectErr <- err
	}()

	waitForDial(t, dialStarted)

	m.closeConnection(connKey)
	close(releaseDial)

	select {
	case err := <-reconnectErr:
		require.Error(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("reconnect did not return")
	}

	select {
	case <-dialedSocketClosed:
	case <-time.After(5 * time.Second):
		t.Fatal("socket dialed by the aborted reconnect was not closed")
	}

	m.mutex.RLock()
	_, exists := m.connections[connKey]
	m.mutex.RUnlock()
	assert.False(t, exists, "resurrected connection must not be published to registry")
}

func TestClientWriteFailureKeepsReplacementConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clusterID := "test-cluster"
	path := "/api/v1/pods"
	userID := "test-user"

	failedClient, failedServer := createTestWebSocketConnection()
	defer failedServer.Close()

	require.NoError(t, failedClient.conn.Close())

	clusterConn, clusterServer := createTestWebSocketConn()
	defer clusterServer.Close()

	oldConn := m.createConnection(clusterID, userID, path, "watch=1", failedClient, nil)
	oldConn.WSConn = clusterConn

	replacementClient, replacementServer := createTestWebSocketConnection()
	defer replacementServer.Close()

	// A new client subscribed to the same key after the old one was removed.
	replacement := m.createConnection(clusterID, userID, path, "watch=1", replacementClient, nil)
	connKey := m.createConnectionKey(clusterID, path, userID, replacementClient, "watch=1")

	m.mutex.Lock()
	m.connections[connKey] = replacement
	m.mutex.Unlock()

	// The echo server returns this frame, which the old pump then fails to write.
	require.NoError(t, clusterConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"ADDED"}`)))

	m.handleClusterMessages(oldConn, failedClient)

	m.mutex.RLock()
	current := m.connections[connKey]
	m.mutex.RUnlock()

	assert.Same(t, replacement, current)
	assert.False(t, replacement.IsClosed())
	assert.True(t, oldConn.IsClosed())
}

func TestHeartbeatReconnectForwardsMessages(t *testing.T) {
	clusterServer := createMockKubeAPIServer()
	defer clusterServer.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: clusterServer.URL, InsecureSkipTLSVerify: true},
	}))

	client, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()
	defer func() { _ = client.Close() }()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=true", client, nil)
	conn.Status.State = StateError
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, client, conn.Query)
	m.connections[key] = conn

	failures := 0

	ticker := time.NewTicker(m.heartbeatInterval)
	defer ticker.Stop()

	replacement, stop := m.handleHeartbeatTick(conn, &failures, ticker)
	require.NotNil(t, replacement)

	defer m.closeConnection(key)

	require.False(t, stop)

	// The mock cluster echoes this frame back on the replacement socket.
	event := `{"type":"ADDED","object":{"metadata":{"resourceVersion":"250"}}}`
	require.NoError(t, m.writeMessageToCluster(replacement, []byte(event)))
	message := readClientDataMessage(t, client)
	assert.Equal(t, conn.Query, message.Query)
	assert.JSONEq(t, event, message.Data)

	m.mutex.RLock()
	current := m.connections[key]
	m.mutex.RUnlock()
	assert.Same(t, replacement, current)
}

func TestReconnectResumesFromLatestResourceVersion(t *testing.T) {
	queries := make(chan string, 2)

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries <- r.URL.RawQuery

		upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		_, _, _ = ws.ReadMessage()
	}))
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	err := store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	})
	require.NoError(t, err)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	path := "/api/v1/pods"
	query := "resourceVersion=100&watch=1"
	conn := m.createConnection("test-cluster", "test-user", path, query, clientConn, nil)

	m.mutex.Lock()
	m.connections[m.createConnectionKey(conn.ClusterID, path, conn.UserID, clientConn, conn.Query)] = conn
	m.mutex.Unlock()

	clusterConn, clusterServer := createTestWebSocketConn()
	defer clusterServer.Close()

	conn.WSConn = clusterConn

	// The echo server returns the event, as if the cluster sent it.
	event := []byte(`{"type":"MODIFIED","object":{"metadata":{"resourceVersion":"250"}}}`)
	require.NoError(t, clusterConn.WriteMessage(websocket.TextMessage, event))

	lastResourceVersion := ""
	require.NoError(t, m.processClusterMessage(conn, clientConn, &lastResourceVersion))

	resumed, err := m.reconnect(conn, conn.Query, errors.New("test heartbeat failure"))
	require.NoError(t, err)

	defer resumed.safeClose()

	assert.Equal(t, "resourceVersion=250&watch=1", <-queries)
	assert.Equal(t, query, resumed.Query, "messages must keep routing to the subscribed query")
}

// readClientDataMessage returns the next DATA message the multiplexer wrote to
// client, which the test server echoes back.
func readClientDataMessage(t *testing.T, client *WSConnLock) Message {
	t.Helper()

	return readClientMessageOfType(t, client, "DATA")
}

func readClientMessageOfType(t *testing.T, client *WSConnLock, wantType string) Message {
	t.Helper()

	require.NoError(t, client.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	for {
		var msg Message

		require.NoError(t, client.ReadJSON(&msg))

		if msg.Type == wantType {
			return msg
		}
	}
}

func TestResumeCursorAdvancesOnlyAfterForwarding(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clusterConn, clusterServer := createTestWebSocketConn()
	defer clusterServer.Close()

	failedClient, failedServer := createTestWebSocketConnection()
	defer failedServer.Close()

	require.NoError(t, failedClient.conn.Close())

	conn := createTestConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", failedClient)
	conn.WSConn = clusterConn
	conn.resourceVersion = "100"

	event := []byte(`{"type":"MODIFIED","object":{"metadata":{"resourceVersion":"250"}}}`)
	require.NoError(t, clusterConn.WriteMessage(websocket.TextMessage, event))

	lastResourceVersion := ""
	err := m.processClusterMessage(conn, failedClient, &lastResourceVersion)

	var writeErr clientWriteError
	require.ErrorAs(t, err, &writeErr)
	assert.Equal(t, "100", conn.resourceVersion, "a reconnect must replay the event the client missed")
}

func TestSupersededConnectionStopsForwarding(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		_, _, _ = ws.ReadMessage()
	}))
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)

	m.mutex.Lock()
	m.connections[m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)] = conn
	m.mutex.Unlock()

	resumed, err := m.reconnect(conn, conn.Query, errors.New("test heartbeat failure"))
	require.NoError(t, err)

	defer resumed.safeClose()

	// The old reader still holds an event it read before the reconnect took over.
	clusterConn, clusterServer := createTestWebSocketConn()
	defer clusterServer.Close()

	conn.WSConn = clusterConn

	event := []byte(`{"type":"MODIFIED","object":{"metadata":{"resourceVersion":"250"}}}`)
	require.NoError(t, clusterConn.WriteMessage(websocket.TextMessage, event))

	lastResourceVersion := ""
	err = m.processClusterMessage(conn, clientConn, &lastResourceVersion)
	require.ErrorIs(t, err, errConnectionSuperseded)

	// Only the new connection's STATUS reached the client, not the stale event.
	require.NoError(t, clientConn.conn.SetReadDeadline(time.Now().Add(200*time.Millisecond)))

	for {
		var msg Message
		if err := clientConn.ReadJSON(&msg); err != nil {
			break
		}

		assert.NotEqual(t, "DATA", msg.Type, "a superseded connection forwarded an event")
	}
}

func TestExpiredWatchEventEndsConnection(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	clusterConn, clusterServer := createTestWebSocketConn()
	defer clusterServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)
	conn.WSConn = clusterConn
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)

	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	expired := `{"type":"ERROR","object":{"kind":"Status","code":410,"reason":"Expired"}}`
	require.NoError(t, clusterConn.WriteMessage(websocket.TextMessage, []byte(expired)))

	pumpDone := make(chan struct{})

	go func() {
		m.handleClusterMessages(conn, clientConn)
		close(pumpDone)
	}()

	select {
	case <-pumpDone:
	case <-time.After(5 * time.Second):
		_ = clusterConn.Close()

		t.Fatal("the cluster pump kept reading after the watch expired")
	}

	assert.Equal(t, expired, readClientDataMessage(t, clientConn).Data,
		"the client needs the expiry to list again")
	assert.True(t, conn.IsClosed(), "an expired watch must not be resumed")

	m.mutex.RLock()
	_, exists := m.connections[connKey]
	m.mutex.RUnlock()
	assert.False(t, exists)
}

func TestReconnectHandshakeExpiryEndsWatch(t *testing.T) {
	var dials atomic.Int32

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dials.Add(1)

		http.Error(w, "too old resource version", http.StatusGone)
	}))
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)
	conn.Status.State = StateError
	conn.resourceVersion = "250"
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)

	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	failures := 0
	interval := m.heartbeatInterval

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	newConn, stop := m.handleHeartbeatTick(conn, &failures, ticker)
	assert.Nil(t, newConn)
	assert.True(t, stop, "retrying would send the same expired resource version again")
	assert.Equal(t, int32(1), dials.Load())
	assert.Equal(t, 0, failures)

	assert.JSONEq(t, watchExpiredEvent, readClientDataMessage(t, clientConn).Data)
	assert.True(t, conn.IsClosed())

	m.mutex.RLock()
	_, exists := m.connections[connKey]
	m.mutex.RUnlock()
	assert.False(t, exists)
}

func TestResumeWatchQuery(t *testing.T) {
	assert.Equal(t, "resourceVersion=250&watch=1", resumeWatchQuery("resourceVersion=100&watch=1", "250"))
	assert.Equal(t, "resourceVersion=250&watch=1", resumeWatchQuery("resourceVersion=&watch=1", "250"))

	// A watch subscribed without a resource version, such as a single object's, starts again
	// from the current state: resuming it could hit an expired version it never asked for.
	single := "fieldSelector=metadata.name%3Dmy-pod&watch=1"
	assert.Equal(t, single, resumeWatchQuery(single, "250"))

	assert.Equal(t, "resourceVersion=100", resumeWatchQuery("resourceVersion=100", "250"), "not a watch")
}

func TestFirstDialExpiryAsksClientToRelist(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "too old resource version", http.StatusGone)
	}))
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// The client watches from the resource version of a cached list the cluster has compacted.
	msg := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/pods",
		Query:     "resourceVersion=100&watch=1",
		UserID:    "test-user",
		Type:      "REQUEST",
	}

	_, err := m.getOrCreateConnection(msg, clientConn, nil, nil)
	require.ErrorIs(t, err, errWatchExpired)

	m.handleConnectionError(clientConn, msg, err)

	data := readClientDataMessage(t, clientConn)
	assert.Equal(t, msg.Query, data.Query)
	assert.JSONEq(t, watchExpiredEvent, data.Data)
}

func TestReconnectClosesConnectionReplacedDuringDial(t *testing.T) {
	server, dialStarted, releaseDial, _ := newPausedHandshakeServer()
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	t.Cleanup(func() { _ = clientConn.Close() })

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)

	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	reconnectErr := make(chan error, 1)

	go func() {
		_, err := m.reconnect(conn, conn.Query, errors.New("test heartbeat failure"))
		reconnectErr <- err
	}()

	waitForDial(t, dialStarted)

	// Another subscription for the same key registers while the reconnect is dialing.
	replacement := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)

	m.mutex.Lock()
	m.connections[connKey] = replacement
	m.mutex.Unlock()

	close(releaseDial)

	select {
	case err := <-reconnectErr:
		require.Error(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("reconnect did not return")
	}

	assert.True(t, conn.IsClosed(), "a replaced connection must stop reconnecting")
	assert.Same(t, replacement, m.connections[connKey])
	assert.False(t, replacement.IsClosed())
}

// newPausedFailingHandshakeServer returns a server that rejects the handshake once releaseDial
// is closed, so a test can act while a dial that is going to fail is in flight.
func newPausedFailingHandshakeServer() (server *httptest.Server, dialStarted, releaseDial chan struct{}) {
	dialStarted = make(chan struct{})
	releaseDial = make(chan struct{})

	server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(dialStarted)
		<-releaseDial
		http.Error(w, "cluster unavailable", http.StatusServiceUnavailable)
	}))

	return server, dialStarted, releaseDial
}

//nolint:funlen // Keeps paused-dial ownership loss, retry suppression and replacement assertions together.
func TestReconnectClosesConnectionReplacedDuringFailedDial(t *testing.T) {
	server, dialStarted, releaseDial := newPausedFailingHandshakeServer()
	defer server.Close()

	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	t.Cleanup(func() { _ = clientConn.Close() })

	conn := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)
	conn.Status.State = StateError
	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)

	m.mutex.Lock()
	m.connections[connKey] = conn
	m.mutex.Unlock()

	failures := 0

	ticker := time.NewTicker(m.heartbeatInterval)
	defer ticker.Stop()

	stopped := make(chan bool, 1)

	go func() {
		newConn, stop := m.handleHeartbeatTick(conn, &failures, ticker)
		assert.Nil(t, newConn)

		stopped <- stop
	}()

	waitForDial(t, dialStarted)

	// Another subscription for the same key registers while the reconnect is dialing.
	replacement := m.createConnection("test-cluster", "test-user", "/api/v1/pods", "watch=1", clientConn, nil)

	m.mutex.Lock()
	m.connections[connKey] = replacement
	m.mutex.Unlock()

	close(releaseDial)

	select {
	case stop := <-stopped:
		assert.True(t, stop, "a replaced connection must stop retrying through an outage")
	case <-time.After(5 * time.Second):
		t.Fatal("heartbeat tick did not return")
	}

	assert.True(t, conn.IsClosed())
	assert.Equal(t, 0, failures)

	m.mutex.RLock()
	current := m.connections[connKey]
	m.mutex.RUnlock()

	assert.Same(t, replacement, current)
	assert.False(t, replacement.IsClosed())
}

// gatedUpstream is a TLS server that holds every handshake until release is closed,
// then either upgrades it to a WebSocket or, if reject is set, fails it.
type gatedUpstream struct {
	server      *httptest.Server
	release     chan struct{}
	releaseOnce sync.Once
	reject      atomic.Bool
	arrived     atomic.Int32
	upgrades    atomic.Int32
}

// releaseHandshakes lets the held handshakes continue. It is safe to call more than once.
func (g *gatedUpstream) releaseHandshakes() {
	g.releaseOnce.Do(func() { close(g.release) })
}

func newGatedUpstream(t *testing.T, reject bool) *gatedUpstream {
	t.Helper()

	g := &gatedUpstream{release: make(chan struct{})}
	g.reject.Store(reject)

	g.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.arrived.Add(1)
		<-g.release

		if g.reject.Load() {
			http.Error(w, "upstream unavailable", http.StatusServiceUnavailable)

			return
		}

		upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

		// Count before upgrading: the client can finish its handshake and be checked
		// before this goroutine runs again after Upgrade returns.
		g.upgrades.Add(1)

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))
	// Release held handshakes first, or Close would wait on them if a test fails early.
	t.Cleanup(func() {
		g.releaseHandshakes()
		g.server.Close()
	})

	return g
}

type getOrCreateResult struct {
	conn *Connection
	err  error
}

// callGetOrCreateConnectionConcurrently calls getOrCreateConnection from two goroutines with
// the same message, lets the upstream handshake complete once the first dial has reached it,
// and returns the two results.
func callGetOrCreateConnectionConcurrently(t *testing.T, m *Multiplexer, g *gatedUpstream) [2]getOrCreateResult {
	t.Helper()

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	msg := Message{ClusterID: "test-cluster", Path: "/api/v1/pods", Query: "watch=true", UserID: "test-user"}
	token := "token"

	results := make(chan getOrCreateResult, 2)

	for i := 0; i < 2; i++ {
		go func() {
			conn, err := m.getOrCreateConnection(msg, clientConn, &token, nil)
			results <- getOrCreateResult{conn, err}
		}()
	}

	require.Eventually(t, func() bool { return g.arrived.Load() >= 1 }, 5*time.Second, 5*time.Millisecond)
	// Wait until the second caller has joined the in-flight dial. Without sharing it would
	// arrive at the upstream too, while the first handshake is still held.
	connKey := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query)

	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		call, ok := m.inFlight[connKey]

		return ok && call.waiters == 1
	}, 5*time.Second, 5*time.Millisecond)
	g.releaseHandshakes()

	return [2]getOrCreateResult{<-results, <-results}
}

func newMultiplexerForGatedUpstream(t *testing.T, g *gatedUpstream) *Multiplexer {
	t.Helper()

	store := kubeconfig.NewContextStore()
	// KubeContext and AuthInfo are set because Context.ClientConfig fills them in without a
	// lock when they are nil, which would race between concurrent dials.
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "test-cluster",
		KubeContext: &api.Context{},
		Cluster:     &api.Cluster{Server: g.server.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{},
	}))

	return NewMultiplexer(store, false)
}

func TestGetOrCreateConnection_ConcurrentSameKeySharesDial(t *testing.T) {
	g := newGatedUpstream(t, false)
	m := newMultiplexerForGatedUpstream(t, g)

	results := callGetOrCreateConnectionConcurrently(t, m, g)

	require.NoError(t, results[0].err)
	require.NoError(t, results[1].err)
	assert.Same(t, results[0].conn, results[1].conn, "waiters should get the connection that was dialed")
	assert.EqualValues(t, 1, g.upgrades.Load(), "extra upstream connections would be orphaned and never closed")

	m.mutex.RLock()
	assert.Len(t, m.connections, 1)
	assert.Empty(t, m.inFlight)
	m.mutex.RUnlock()

	m.cleanupConnections()
}

func TestGetOrCreateConnection_ConcurrentDialFailure(t *testing.T) {
	g := newGatedUpstream(t, true)
	m := newMultiplexerForGatedUpstream(t, g)

	results := callGetOrCreateConnectionConcurrently(t, m, g)

	require.Error(t, results[0].err)
	assert.Equal(t, results[0].err, results[1].err, "waiters should get the error of the shared dial")
	assert.Nil(t, results[0].conn)
	assert.Nil(t, results[1].conn)
	assert.EqualValues(t, 1, g.arrived.Load(), "the failed dial should be shared too")

	m.mutex.RLock()
	assert.Empty(t, m.connections)
	assert.Empty(t, m.inFlight, "a failed dial should not stay in flight")
	m.mutex.RUnlock()
}

func TestGetOrCreateConnection_InFlightIsPerKey(t *testing.T) {
	t.Run("different keys dial independently", testDifferentKeysDialIndependently)
	t.Run("retry after a failed dial dials again", testRetryAfterFailedDial)
}

func inFlightTestMessage(path string) Message {
	return Message{ClusterID: "test-cluster", Path: path, Query: "watch=true", UserID: "test-user"}
}

func testDifferentKeysDialIndependently(t *testing.T) {
	g := newGatedUpstream(t, false)
	m := newMultiplexerForGatedUpstream(t, g)
	token := "token"

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	results := make(chan getOrCreateResult, 2)

	for _, path := range []string{"/api/v1/pods", "/api/v1/nodes"} {
		go func() {
			conn, err := m.getOrCreateConnection(inFlightTestMessage(path), clientConn, &token, nil)
			results <- getOrCreateResult{conn, err}
		}()
	}

	// Both dials must reach the upstream while the first handshake is still held, so
	// one key's dial does not wait on the other's.
	require.Eventually(t, func() bool { return g.arrived.Load() == 2 }, 5*time.Second, 5*time.Millisecond)
	g.releaseHandshakes()

	first, second := <-results, <-results
	require.NoError(t, first.err)
	require.NoError(t, second.err)
	assert.NotSame(t, first.conn, second.conn)
	assert.EqualValues(t, 2, g.upgrades.Load())

	m.mutex.RLock()
	assert.Len(t, m.connections, 2)
	assert.Empty(t, m.inFlight)
	m.mutex.RUnlock()

	m.cleanupConnections()
}

func testRetryAfterFailedDial(t *testing.T) {
	g := newGatedUpstream(t, true)
	g.releaseHandshakes()

	m := newMultiplexerForGatedUpstream(t, g)
	token := "token"
	msg := inFlightTestMessage("/api/v1/pods")

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	conn, err := m.getOrCreateConnection(msg, clientConn, &token, nil)
	require.Error(t, err)
	assert.Nil(t, conn)

	m.mutex.RLock()
	assert.Empty(t, m.inFlight, "a failed dial should not leave a stale in-flight entry")
	m.mutex.RUnlock()

	g.reject.Store(false)

	conn, err = m.getOrCreateConnection(msg, clientConn, &token, nil)
	require.NoError(t, err)
	assert.NotNil(t, conn)
	assert.EqualValues(t, 2, g.arrived.Load(), "the retry should dial again")
	assert.EqualValues(t, 1, g.upgrades.Load())

	m.mutex.RLock()
	assert.Len(t, m.connections, 1)
	assert.Empty(t, m.inFlight)
	m.mutex.RUnlock()

	m.cleanupConnections()
}

func TestGetOrCreateConnection_InFlightIsPerClient(t *testing.T) {
	g := newGatedUpstream(t, false)
	m := newMultiplexerForGatedUpstream(t, g)
	token := "token"
	msg := inFlightTestMessage("/api/v1/pods")
	results := make(chan getOrCreateResult, 2)

	for range 2 {
		clientConn, clientServer := createTestWebSocketConnection()
		t.Cleanup(clientServer.Close)

		go func() {
			conn, err := m.getOrCreateConnectionContext(t.Context(), msg, clientConn, &token, nil)
			results <- getOrCreateResult{conn, err}
		}()
	}

	require.Eventually(t, func() bool { return g.arrived.Load() == 2 }, 5*time.Second, 5*time.Millisecond)
	g.releaseHandshakes()

	first, second := <-results, <-results
	require.NoError(t, first.err)
	require.NoError(t, second.err)
	assert.NotSame(t, first.conn, second.conn)
	assert.EqualValues(t, 2, g.upgrades.Load())
	m.cleanupConnections()
}

func TestGetOrCreateConnection_InFlightWaiterCancellation(t *testing.T) {
	g := newGatedUpstream(t, false)
	m := newMultiplexerForGatedUpstream(t, g)
	token := "token"
	msg := inFlightTestMessage("/api/v1/pods")
	clientConn, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)

	owner := make(chan getOrCreateResult, 1)

	go func() {
		conn, err := m.getOrCreateConnectionContext(t.Context(), msg, clientConn, &token, nil)
		owner <- getOrCreateResult{conn, err}
	}()

	require.Eventually(t, func() bool { return g.arrived.Load() == 1 }, 5*time.Second, 5*time.Millisecond)

	changedToken := "different-token"
	_, err := m.getOrCreateConnectionContext(t.Context(), msg, clientConn, &changedToken, nil)
	require.ErrorContains(t, err, "credentials changed")

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	waiter := make(chan error, 1)

	go func() {
		_, err := m.getOrCreateConnectionContext(ctx, msg, clientConn, &token, nil)
		waiter <- err
	}()

	key := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query)

	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		return m.inFlight[key] != nil && m.inFlight[key].waiters == 1
	}, 5*time.Second, 5*time.Millisecond)
	cancel()

	select {
	case err := <-waiter:
		require.ErrorIs(t, err, errSubscriptionInactive)
	case <-time.After(time.Second):
		t.Fatal("canceled waiter did not return")
	}

	g.releaseHandshakes()

	result := <-owner
	require.NoError(t, result.err)
	assert.EqualValues(t, 1, g.upgrades.Load())
	m.cleanupConnections()
}
