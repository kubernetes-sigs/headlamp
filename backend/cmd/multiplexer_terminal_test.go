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
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

// TestTerminalHandshakeGoneIsNotWatchExpiry checks that a terminal's 410 is reported
// as a failed dial with its status, rather than as an expired watch, which terminals
// don't handle and would leave connecting.
func TestTerminalHandshakeGoneIsNotWatchExpiry(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "gone", http.StatusGone)
	}))
	defer server.Close()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	wsURL := "wss" + strings.TrimPrefix(server.URL, "https")
	attachURL := wsURL + "/api/v1/namespaces/default/pods/test-pod/attach"

	_, err := m.dialWebSocket(attachURL, insecureTestConfig(server.URL), nil)
	require.Error(t, err)
	assert.NotErrorIs(t, err, errWatchExpired)
	assert.Contains(t, err.Error(), "HTTP 410")

	_, err = m.dialWebSocket(wsURL+"/api/v1/pods?watch=1", insecureTestConfig(server.URL), nil)
	assert.ErrorIs(t, err, errWatchExpired)
}

func TestTerminalReconnectAndBuffering(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	err := store.AddContext(&kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                mockServer.URL,
			InsecureSkipTLSVerify: true,
		},
	})
	require.NoError(t, err)

	clientConn1, clientServer1 := createTestWebSocketConnection()
	defer clientServer1.Close()

	msg := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/namespaces/default/pods/my-pod/exec",
		Query:     "container=my-container&stdin=true&stdout=true&tty=true",
		UserID:    "test-user",
		Type:      "REQUEST",
	}

	token := "token"

	conn, err := m.getOrCreateConnection(msg, clientConn1, &token)
	require.NoError(t, err)

	t.Run("Establish initial connection", func(t *testing.T) {
		assert.NotNil(t, conn)
		conn.mu.RLock()
		client := conn.Client
		state := conn.Status.State
		conn.mu.RUnlock()
		assert.Equal(t, clientConn1, client)
		assert.Equal(t, StateConnected, state)
	})

	t.Run("Simulate disconnect and buffer", func(t *testing.T) {
		runSimulateDisconnectAndBufferTest(t, conn)
	})

	t.Run("Reconnect and flush", func(t *testing.T) {
		runReconnectAndFlushTest(t, m, conn, msg, token)
	})
}

func runSimulateDisconnectAndBufferTest(t *testing.T, conn *Connection) {
	conn.mu.Lock()
	conn.Client = nil
	conn.Status.State = StateClosed
	conn.mu.Unlock()

	err := conn.WSConn.WriteMessage(websocket.TextMessage, []byte("hello"))
	require.NoError(t, err)

	assert.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return len(conn.buffer) == 1 && string(conn.buffer[0].Data) == "hello"
	}, 3*time.Second, 10*time.Millisecond)
}

func runReconnectAndFlushTest(t *testing.T, m *Multiplexer, conn *Connection, msg Message, token string) {
	clientConn2, clientServer2 := createTestWebSocketConnection()
	defer clientServer2.Close()

	flushed := make(chan []byte, 1)

	go func() {
		_, data, _ := clientConn2.conn.ReadMessage()

		flushed <- data
	}()

	conn2, err := m.getOrCreateConnection(msg, clientConn2, &token)
	require.NoError(t, err)
	assert.Equal(t, conn, conn2)
	conn.mu.RLock()
	client := conn.Client
	state := conn.Status.State
	conn.mu.RUnlock()
	assert.Equal(t, clientConn2, client)
	assert.Equal(t, StateConnected, state)

	conn.mu.RLock()
	isBufferNil := conn.buffer == nil
	conn.mu.RUnlock()
	assert.True(t, isBufferNil)

	select {
	case data := <-flushed:
		assert.Contains(t, string(data), "hello")
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for buffered messages")
	}
}

func TestDisconnectedTerminalUpstreamClosePreservesBufferAndSendsComplete(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	clusterID := "test-cluster"
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	query := "container=debugger&stdin=1&stderr=1&stdout=1&tty=1"
	userID := "test-user"

	connKey := terminalKey(m.createConnectionKey(clusterID, path, userID, nil, query), userID)

	// Create terminal connection without an active client (disconnected)
	conn := m.createConnection(clusterID, userID, path, query, nil, nil)
	conn.buffer = []bufferedMessage{{Type: 2, Data: []byte("final output frame")}}
	conn.bufferBytes = len("final output frame")
	conn.Status.State = StateClosed

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	// Simulate handleClusterMessages exiting due to upstream K8s connection close while client is disconnected
	conn.mu.Lock()
	conn.upstreamClosed = true
	m.startCleanupTimer(conn)
	conn.mu.Unlock()

	// Connection should still be cached in m.connections during grace period
	m.mutex.RLock()
	_, exists := m.terminals[connKey]
	m.mutex.RUnlock()
	assert.True(t, exists, "disconnected terminal connection must remain in cache during grace period")

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	// Reconnect to the cached terminal connection
	msg := Message{
		ClusterID: clusterID,
		Path:      path,
		Query:     query,
		UserID:    userID,
		Type:      "REQUEST",
	}

	reconnected, err := m.getOrCreateConnection(msg, clientConn, nil)
	require.NoError(t, err)
	assert.Equal(t, conn, reconnected)

	// Verify that buffered messages were flushed, COMPLETE message was sent, and connection cleaned up
	assert.Eventually(t, func() bool {
		m.mutex.RLock()
		_, inCache := m.terminals[connKey]
		m.mutex.RUnlock()

		return !inCache && conn.IsClosed()
	}, 2*time.Second, 10*time.Millisecond)
}

func TestTerminalSendErrorAfterDetachBuffersFrame(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)

	failedClient, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", failedClient, nil)

	// closeClientConnections detached the client after the frame's send began.
	conn.mu.Lock()
	conn.Client = nil
	conn.mu.Unlock()

	m.handleTerminalSendError(conn, failedClient, errors.New("write failed"), websocket.BinaryMessage, []byte("lost?"))

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	require.Len(t, conn.buffer, 1)
	assert.Equal(t, []byte("lost?"), conn.buffer[0].Data)
}

func TestTerminalReattachRequiresOwnerToken(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	query := "container=debugger&stdin=1&stderr=1&stdout=1&tty=1"
	msg := Message{ClusterID: "test-cluster", Path: path, Query: query, UserID: "test-user", Type: "REQUEST"}

	ownerToken := "owner-token"
	conn := m.createConnection(msg.ClusterID, msg.UserID, path, query, nil, &ownerToken)
	conn.ownerToken = &ownerToken
	conn.buffer = []bufferedMessage{{Type: websocket.BinaryMessage, Data: []byte("secret output")}}
	conn.bufferBytes = len("secret output")
	conn.Status.State = StateClosed

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	otherToken := "other-token"

	for name, token := range map[string]*string{"no token": nil, "other token": &otherToken} {
		t.Run(name, func(t *testing.T) {
			clientConn, clientServer := createTestWebSocketConnection()
			defer clientServer.Close()

			_, err := m.getOrCreateConnection(msg, clientConn, token)
			require.Error(t, err)

			conn.mu.RLock()
			defer conn.mu.RUnlock()

			assert.Nil(t, conn.Client)
			require.Len(t, conn.buffer, 1)
			assert.Equal(t, &ownerToken, conn.Token)
		})
	}

	t.Run("owner token", func(t *testing.T) {
		clientConn, clientServer := createTestWebSocketConnection()
		defer clientServer.Close()

		sameToken := "owner-token"

		reattached, err := m.getOrCreateConnection(msg, clientConn, &sameToken)
		require.NoError(t, err)
		assert.Equal(t, conn, reattached)

		conn.mu.RLock()
		defer conn.mu.RUnlock()

		assert.Equal(t, clientConn, conn.Client)
		assert.Empty(t, conn.buffer)
	})
}

// TestEndedTerminalUpstreamIsNotReconnected checks that a terminal whose
// upstream stream ended while its client was detached is only kept for its
// buffered output: the monitor must not ping or reconnect it, which would
// replace the cached session or leave it in an error state the grace period
// never cleans up.
func TestEndedTerminalUpstreamIsNotReconnected(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.heartbeatInterval = 10 * time.Millisecond

	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	query := "container=debugger&stdin=1&stderr=1&stdout=1&tty=1"
	connKey := terminalKey(m.createConnectionKey("test-cluster", path, "test-user", nil, query), "test-user")

	conn := m.createConnection("test-cluster", "test-user", path, query, nil, nil)
	conn.WSConn = clusterConn.conn
	conn.buffer = []bufferedMessage{{Type: websocket.BinaryMessage, Data: []byte("final output")}}
	conn.Status.State = StateClosed

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	// The upstream stream ended, so its socket is closed and pings fail.
	require.NoError(t, conn.WSConn.Close())

	conn.mu.Lock()
	conn.upstreamClosed = true
	m.startCleanupTimer(conn)
	conn.mu.Unlock()

	go m.monitorConnection(conn)

	t.Cleanup(func() { m.removeTerminal(conn) })

	// Let several heartbeats pass.
	time.Sleep(100 * time.Millisecond)

	conn.mu.RLock()
	state, buffered := conn.Status.State, len(conn.buffer)
	conn.mu.RUnlock()

	m.mutex.RLock()
	cached := m.terminals[connKey]
	m.mutex.RUnlock()

	assert.Equal(t, StateClosed, state, "an ended upstream must not be pinged or reconnected")
	assert.Equal(t, 1, buffered, "the buffered output must be kept for the client")
	assert.Same(t, conn, cached, "the cached session must not be replaced")
}

// TestDetachedTerminalExpiresAfterGracePeriod checks that a terminal whose
// client disconnects is kept for the grace period and then removed and closed.
func TestDetachedTerminalExpiresAfterGracePeriod(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.terminalGracePeriod = 50 * time.Millisecond

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	connKey := terminalKey(m.createConnectionKey("test-cluster", path, "test-user", nil, ""), "test-user")
	conn := m.createConnection("test-cluster", "test-user", path, "", clientConn, nil)

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	m.closeClientConnections(clientConn)

	m.mutex.RLock()
	_, cached := m.terminals[connKey]
	m.mutex.RUnlock()
	require.True(t, cached, "a detached terminal must be kept during the grace period")
	require.False(t, conn.IsClosed())

	assert.Eventually(t, func() bool {
		m.mutex.RLock()
		_, cached := m.terminals[connKey]
		m.mutex.RUnlock()

		return !cached && conn.IsClosed()
	}, 2*time.Second, 10*time.Millisecond, "the terminal must be removed and closed once the grace period expires")
}

// TestTerminalReattachCancelsGracePeriod checks that a client reattaching
// during the grace period cancels its deadline, so the resumed session is not
// closed when the deadline would have expired.
func TestTerminalReattachCancelsGracePeriod(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	// Long enough that the reattach below happens well before it expires.
	m.terminalGracePeriod = 500 * time.Millisecond

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	msg := Message{ClusterID: "test-cluster", Path: path, UserID: "test-user", Type: "REQUEST"}
	connKey := terminalKey(m.createConnectionKey(msg.ClusterID, path, msg.UserID, nil, ""), msg.UserID)
	conn := m.createConnection(msg.ClusterID, msg.UserID, path, "", clientConn, nil)

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	m.closeClientConnections(clientConn)

	newClient, newClientServer := createTestWebSocketConnection()
	defer newClientServer.Close()

	reattached, err := m.getOrCreateConnection(msg, newClient, nil)
	require.NoError(t, err)
	require.Same(t, conn, reattached)

	// Wait past the original deadline.
	time.Sleep(2 * m.terminalGracePeriod)

	m.mutex.RLock()
	cached := m.terminals[connKey]
	m.mutex.RUnlock()

	assert.Same(t, conn, cached, "the resumed session must stay cached")
	assert.False(t, conn.IsClosed(), "the old deadline must not close the resumed session")

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	assert.Same(t, newClient, conn.Client)
}

// TestDetachedTerminalWithFailedHeartbeatExpires checks that a detached
// terminal whose upstream fails its heartbeat is still cleaned up when the
// grace period expires.
func TestDetachedTerminalWithFailedHeartbeatExpires(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.heartbeatInterval = 10 * time.Millisecond
	m.terminalGracePeriod = 100 * time.Millisecond

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	connKey := terminalKey(m.createConnectionKey("test-cluster", path, "test-user", nil, ""), "test-user")
	conn := m.createConnection("test-cluster", "test-user", path, "", clientConn, nil)
	conn.WSConn = clusterConn.conn

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	go m.monitorConnection(conn)

	m.closeClientConnections(clientConn)

	// The link to the cluster drops, so pings fail and reconnecting fails too.
	require.NoError(t, conn.WSConn.Close())

	assert.Eventually(t, func() bool {
		m.mutex.RLock()
		_, cached := m.terminals[connKey]
		m.mutex.RUnlock()

		return !cached && conn.IsClosed()
	}, 2*time.Second, 10*time.Millisecond, "the terminal must be removed and closed once the grace period expires")
}

// TestDetachedTerminalIsNotReconnected checks that a detached terminal whose
// heartbeat fails is not reconnected even when the cluster is reachable. A
// reconnect would run a new exec without a reader in place of the session, and
// that replacement would outlive the grace period.
func TestDetachedTerminalIsNotReconnected(t *testing.T) {
	store := kubeconfig.NewContextStore()
	m := NewMultiplexer(store, false)
	m.heartbeatInterval = 10 * time.Millisecond
	m.terminalGracePeriod = 100 * time.Millisecond

	mockServer := createMockKubeAPIServer()
	defer mockServer.Close()

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: mockServer.URL, InsecureSkipTLSVerify: true},
	}))

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	connKey := terminalKey(m.createConnectionKey("test-cluster", path, "test-user", nil, ""), "test-user")
	conn := m.createConnection("test-cluster", "test-user", path, "", clientConn, nil)
	conn.WSConn = clusterConn.conn

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	go m.monitorConnection(conn)

	m.closeClientConnections(clientConn)

	// Pings fail, while a reconnect to the cluster would succeed.
	require.NoError(t, conn.WSConn.Close())

	assert.Eventually(t, func() bool {
		m.mutex.RLock()
		_, cached := m.terminals[connKey]
		m.mutex.RUnlock()

		return !cached && conn.IsClosed()
	}, 2*time.Second, 10*time.Millisecond, "the session must not be replaced, and must end with the grace period")
}

// TestDialWebSocketNegotiatesChannelProtocolForTerminals checks that exec and
// attach streams request the Kubernetes channel protocols, which the API
// server needs to tell stdin, stdout, stderr and resize frames apart, while
// other streams such as watches request none.
func TestDialWebSocketNegotiatesChannelProtocolForTerminals(t *testing.T) {
	requested := make(chan string, 2)

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested <- r.Header.Get("Sec-WebSocket-Protocol")

		upgrader := websocket.Upgrader{
			Subprotocols: []string{"v4.channel.k8s.io"},
			CheckOrigin:  func(*http.Request) bool { return true },
		}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		_ = c.Close()
	}))
	defer server.Close()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	base := "wss" + strings.TrimPrefix(server.URL, "https")

	attachURL := base + "/api/v1/namespaces/default/pods/p/attach?container=c&stdin=1"

	attach, err := m.dialWebSocket(attachURL, insecureTestConfig(""), nil)
	require.NoError(t, err)

	defer func() { _ = attach.Close() }()

	assert.Contains(t, <-requested, "v4.channel.k8s.io")
	assert.Equal(t, "v4.channel.k8s.io", attach.Subprotocol())

	watch, err := m.dialWebSocket(base+"/api/v1/pods?watch=1", insecureTestConfig(""), nil)
	require.NoError(t, err)

	defer func() { _ = watch.Close() }()

	assert.Empty(t, <-requested)
}

// TestTerminalInputIsDecodedForTheCluster checks that terminal input the
// client sends as base64-encoded binary data reaches the cluster as the
// original bytes, and that a REQUEST without data writes nothing, as an empty
// frame is not a valid message on a channel stream.
func TestTerminalInputIsDecodedForTheCluster(t *testing.T) { //nolint:funlen // Cluster and client setup.
	type frame struct {
		messageType int
		data        []byte
	}

	received := make(chan frame, 4)

	cluster := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		for {
			messageType, data, err := c.ReadMessage()
			if err != nil {
				return
			}

			received <- frame{messageType, data}
		}
	}))
	defer cluster.Close()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	clusterConn, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(cluster.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	msg := Message{ClusterID: "test-cluster", Path: path, UserID: "test-user", Type: "REQUEST"}
	conn := m.createConnection(msg.ClusterID, msg.UserID, path, "", clientConn, nil)
	conn.WSConn = clusterConn
	conn.Status.State = StateConnected

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	t.Cleanup(func() { m.removeTerminal(conn) })

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)

	// A REQUEST that only (re)attaches carries no data.
	m.processClientMessage(req, clientConn, msg)

	input := msg
	input.Data = base64.StdEncoding.EncodeToString([]byte("\x00ls\r"))
	input.Binary = true
	m.processClientMessage(req, clientConn, input)

	select {
	case got := <-received:
		assert.Equal(t, websocket.BinaryMessage, got.messageType)
		assert.Equal(t, []byte("\x00ls\r"), got.data, "the first frame must be the decoded input, not an empty frame")
	case <-time.After(2 * time.Second):
		t.Fatal("the input never reached the cluster")
	}
}

// TestTerminalThroughMultiplexerSurvivesReconnect runs a terminal session the way
// the node shell and pod debug terminals do: through the multiplexer's client
// endpoint, with base64-encoded binary input. Output produced after the client
// drops is buffered and delivered once a new client connection reattaches.
func TestTerminalThroughMultiplexerSurvivesReconnect(t *testing.T) { //nolint:funlen // Full session lifecycle.
	// The API server echoes each frame of input back a little later, and reports
	// each one it received.
	received := make(chan string, 2)

	cluster := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{
			Subprotocols: []string{"v4.channel.k8s.io"},
			CheckOrigin:  func(*http.Request) bool { return true },
		}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil || c.Subprotocol() != "v4.channel.k8s.io" {
			return
		}

		defer func() { _ = c.Close() }()

		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				return
			}

			received <- string(data)

			time.Sleep(100 * time.Millisecond)

			if err := c.WriteMessage(websocket.BinaryMessage, data); err != nil {
				return
			}
		}
	}))
	defer cluster.Close()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: cluster.URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)

	server := httptest.NewServer(http.HandlerFunc(m.HandleClientWebSocket))
	defer server.Close()

	dialer := websocket.Dialer{Subprotocols: []string{MultiplexerProtocol}}
	request := Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/namespaces/default/pods/test-pod/attach",
		Query:     "container=c&stdin=1&stdout=1&tty=1",
		UserID:    "test-user",
		Type:      "REQUEST",
	}
	input := func(text string) Message {
		msg := request
		msg.Data = base64.StdEncoding.EncodeToString([]byte(text))
		msg.Binary = true

		return msg
	}
	readOutput := func(client *websocket.Conn) string {
		require.NoError(t, client.SetReadDeadline(time.Now().Add(5*time.Second)))

		for {
			var msg Message
			require.NoError(t, client.ReadJSON(&msg))

			if msg.Binary {
				data, err := base64.StdEncoding.DecodeString(msg.Data)
				require.NoError(t, err)

				return string(data)
			}
		}
	}

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")

	first, resp, err := dialer.Dial(wsURL, nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())
	require.NoError(t, first.WriteJSON(request))
	require.NoError(t, first.WriteJSON(input("\x00a")))
	assert.Equal(t, "\x00a", readOutput(first))

	// The browser drops right after its input reached the cluster, so the output
	// arrives while the session is detached.
	require.NoError(t, first.WriteJSON(input("\x00b")))
	assert.Equal(t, "\x00a", <-received)
	assert.Equal(t, "\x00b", <-received)
	require.NoError(t, first.Close())
	time.Sleep(300 * time.Millisecond)

	second, resp, err := dialer.Dial(wsURL, nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	defer func() { _ = second.Close() }()

	require.NoError(t, second.WriteJSON(request))
	assert.Equal(t, "\x00b", readOutput(second), "output from while the client was away must be delivered")
}

// TestClusterWritesAreSerialized checks that heartbeats and input from clients
// can write to a cluster connection at the same time. gorilla/websocket allows
// a single writer and panics on concurrent writes.
func TestClusterWritesAreSerialized(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.heartbeatInterval = time.Millisecond

	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.WSConn = clusterConn.conn

	go m.monitorConnection(conn)

	t.Cleanup(func() { m.removeTerminal(conn) })

	var wg sync.WaitGroup

	for i := 0; i < 20; i++ {
		wg.Add(1)

		go func() {
			defer wg.Done()

			for j := 0; j < 20; j++ {
				_ = m.writeTerminalToCluster(context.Background(), conn, nil, []byte("\x00input"))
			}
		}()
	}

	wg.Wait()
}

// newTerminalAPIServer returns an API server for terminal tests. It echoes input
// back, drops the connection without a close frame on "\x00break", does the same
// after writing "\x00late output" a little later on "\x00late", and ends the
// stream normally on "\x00exit".
// terminalLateReceived is signaled when newTerminalAPIServer receives "\x00late".
var terminalLateReceived = make(chan struct{}, 1)

// expiredTerminalTokens holds the tokens newTerminalAPIServer no longer accepts.
var expiredTerminalTokens sync.Map

// serveSelfSubjectReview answers a SelfSubjectReview for newTerminalAPIServer. Tokens
// are "<user>" or "<user>-<n>", so a refreshed token keeps its user.
func serveSelfSubjectReview(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if _, expired := expiredTerminalTokens.Load(token); expired {
		w.WriteHeader(http.StatusUnauthorized)

		return
	}

	user, _, _ := strings.Cut(token, "-")

	w.Header().Set("Content-Type", "application/json")
	//nolint:gosec // The test server answers with JSON it builds itself.
	_, _ = fmt.Fprintf(w, `{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",`+
		`"status":{"userInfo":{"username":%q,"uid":%q}}}`, user, "uid-"+user)
}

func newTerminalAPIServer(t *testing.T) *httptest.Server {
	t.Helper()

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			serveSelfSubjectReview(w, r)

			return
		}

		upgrader := websocket.Upgrader{
			Subprotocols: []string{"v4.channel.k8s.io"},
			CheckOrigin:  func(*http.Request) bool { return true },
		}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				return
			}

			switch string(data) {
			case "\x00break":
				_ = c.UnderlyingConn().Close()

				return
			case "\x00late":
				terminalLateReceived <- struct{}{}

				time.Sleep(100 * time.Millisecond)

				_ = c.WriteMessage(websocket.BinaryMessage, []byte("\x00late output"))
				_ = c.UnderlyingConn().Close()

				return
			case "\x00exit":
				_ = c.WriteMessage(websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))

				return
			default:
				_ = c.WriteMessage(websocket.BinaryMessage, data)
			}
		}
	}))
	t.Cleanup(server.Close)

	return server
}

// terminalClient opens a client connection to the multiplexer for one attach session.
type terminalClient struct {
	t    *testing.T
	conn *websocket.Conn
	msg  Message
}

func newTerminalClient(t *testing.T, multiplexerURL string) *terminalClient {
	t.Helper()

	return newTerminalClientWithToken(t, multiplexerURL, "")
}

// newTerminalClientWithToken opens the session as the user the auth cookie token identifies.
func newTerminalClientWithToken(t *testing.T, multiplexerURL, token string) *terminalClient {
	t.Helper()

	var header http.Header
	if token != "" {
		header = http.Header{"Cookie": {"headlamp-auth-test-cluster.0=" + token}}
	}

	return newTerminalClientWithHeader(t, multiplexerURL, header)
}

// newTerminalClientWithHeader opens the session with the handshake header, e.g. its cookies.
func newTerminalClientWithHeader(t *testing.T, multiplexerURL string, header http.Header) *terminalClient {
	t.Helper()

	dialer := websocket.Dialer{Subprotocols: []string{MultiplexerProtocol}}

	conn, resp, err := dialer.Dial(multiplexerURL, header)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	t.Cleanup(func() { _ = conn.Close() })

	client := &terminalClient{t: t, conn: conn, msg: Message{
		ClusterID: "test-cluster",
		Path:      "/api/v1/namespaces/default/pods/test-pod/attach",
		Query:     "container=c&stdin=1&stdout=1&tty=1",
		UserID:    "test-user",
		Type:      "REQUEST",
	}}
	require.NoError(t, conn.WriteJSON(client.msg))

	return client
}

func (c *terminalClient) send(text string) {
	msg := c.msg
	msg.Data = base64.StdEncoding.EncodeToString([]byte(text))
	msg.Binary = true
	require.NoError(c.t, c.conn.WriteJSON(msg))
}

// next returns the next message other than a status update that only reports progress.
func (c *terminalClient) next() Message {
	require.NoError(c.t, c.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	for {
		var msg Message
		require.NoError(c.t, c.conn.ReadJSON(&msg))

		if msg.Type == "STATUS" && !strings.Contains(msg.Data, `"closed"`) {
			continue
		}

		return msg
	}
}

func newTerminalMultiplexer(t *testing.T) (*Multiplexer, string) {
	t.Helper()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: newTerminalAPIServer(t).URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	server := httptest.NewServer(http.HandlerFunc(m.HandleClientWebSocket))
	t.Cleanup(server.Close)

	return m, "ws" + strings.TrimPrefix(server.URL, "http")
}

// TestTerminalUpstreamBreakIsReportedAsError checks that a terminal whose
// connection to the API server breaks while attached is reported as an error,
// which the client retries, while a stream that ends normally is reported as
// closed, which the client does not retry.
func TestTerminalUpstreamBreakIsReportedAsError(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	broken := newTerminalClient(t, url)
	broken.send("\x00hi")
	assert.True(t, broken.next().Binary)
	broken.send("\x00break")
	assert.Equal(t, "ERROR", broken.next().Type, "a broken upstream must be retried")

	ended := newTerminalClient(t, url)
	ended.send("\x00hi")
	assert.True(t, ended.next().Binary)
	ended.send("\x00exit")

	msg := ended.next()
	assert.Equal(t, "STATUS", msg.Type, "a stream that ended normally must not be retried")
	assert.Contains(t, msg.Data, `"closed"`)
}

// TestTerminalInputWriteFailureIsReportedAsError checks that a terminal whose input
// can't be written to the API server is reported as an error, which the client retries,
// rather than staying connected while its input is lost.
func TestTerminalInputWriteFailureIsReportedAsError(t *testing.T) {
	m, url := newTerminalMultiplexer(t)

	client := newTerminalClient(t, url)
	client.send("\x00hi")
	assert.True(t, client.next().Binary)

	m.mutex.RLock()
	require.Len(t, m.connections, 1)

	for _, conn := range m.connections {
		// Only writes fail, so the reader alone would never notice.
		conn.mu.Lock()
		conn.inputTimeout = -time.Second
		conn.mu.Unlock()
	}

	m.mutex.RUnlock()

	client.send("\x00hi")
	assert.Equal(t, "ERROR", client.next().Type, "a terminal that lost its input must be retried")
}

// TestDetachedTerminalUpstreamBreakIsReportedOnReattach checks that when the
// connection to the API server breaks while the client is away, the client
// reattaching gets the buffered output and then an error, so it attaches anew.
func TestDetachedTerminalUpstreamBreakIsReportedOnReattach(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	first := newTerminalClient(t, url)
	first.send("\x00hi")
	assert.True(t, first.next().Binary)
	// The output and the break both come after the client has gone. Input still
	// queued when a client disconnects is dropped, so it leaves once the input arrived.
	first.send("\x00late")
	<-terminalLateReceived
	require.NoError(t, first.conn.Close())
	time.Sleep(300 * time.Millisecond)

	second := newTerminalClient(t, url)

	output := second.next()
	require.True(t, output.Binary)

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00late output", string(data))
	assert.Equal(t, "ERROR", second.next().Type)
}

// TestTerminalReattachTakesOverFromOldClient checks that the owner reattaching
// takes the session over from a client that is still attached, which after a
// network drop may be dead without the backend knowing yet. The old client is
// told the session moved, and the new one that it is connected.
func TestTerminalReattachTakesOverFromOldClient(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	first := newTerminalClient(t, url)
	first.send("\x00hi")
	assert.True(t, first.next().Binary)

	second := newTerminalClient(t, url)

	moved := first.next()
	assert.Equal(t, "STATUS", moved.Type, "the old client must be told the session moved")
	assert.Contains(t, moved.Data, sessionMovedMessage)

	require.NoError(t, second.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var status Message
	require.NoError(t, second.conn.ReadJSON(&status))
	assert.Equal(t, "STATUS", status.Type)
	assert.Contains(t, status.Data, `"connected"`)

	second.send("\x00again")

	output := second.next()
	require.True(t, output.Binary)

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00again", string(data))
}

// TestTerminalTakeoverMovesSubscriptionToNewClient checks that a takeover moves the
// session's subscription from the replaced client's connection to the new one's, so
// the replaced client disconnecting, which closes all of its own streams, neither ends
// nor detaches the session, and a later drop of the new client detaches it.
func TestTerminalTakeoverMovesSubscriptionToNewClient(t *testing.T) {
	m, url := newTerminalMultiplexer(t)

	first := newTerminalClient(t, url)
	first.send("\x00hi")
	assert.True(t, first.next().Binary)

	second := newTerminalClient(t, url)
	assert.Contains(t, first.next().Data, sessionMovedMessage)

	second.send("\x00one")
	assert.True(t, second.next().Binary)

	require.NoError(t, first.conn.Close())

	// Once the old client's streams are closed, the session still answers the new one.
	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		return len(m.connections) == 1
	}, 5*time.Second, 10*time.Millisecond)

	second.send("\x00two")

	output := second.next()
	require.True(t, output.Binary, "the replaced client leaving must not end the session")

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00two", string(data))

	require.NoError(t, second.conn.Close())

	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		for _, session := range m.terminals {
			session.mu.RLock()
			detached := session.Client == nil && session.cleanupTimer != nil && !session.closed
			session.mu.RUnlock()

			return detached && len(m.connections) == 0
		}

		return false
	}, 5*time.Second, 10*time.Millisecond, "the new client leaving must detach the session")
}

// TestTerminalInputFromClientReplacedAfterItsCheckIsDropped checks that input whose
// sender was attached when it was checked, but was replaced by a takeover before the
// input was written, doesn't reach the shell the new client now uses.
func TestTerminalInputFromClientReplacedAfterItsCheckIsDropped(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: newTerminalAPIServer(t).URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	staleInput := base64.StdEncoding.EncodeToString([]byte("\x00stale"))
	paused := make(chan struct{})
	resume := make(chan struct{})
	// Set before the server starts, so the client read loops see it without a race.
	m.afterTerminalInputCheck = func(msg Message) {
		if msg.Data == staleInput {
			close(paused)
			<-resume
		}
	}

	server := httptest.NewServer(http.HandlerFunc(m.HandleClientWebSocket))
	t.Cleanup(server.Close)

	url := "ws" + strings.TrimPrefix(server.URL, "http")

	first := newTerminalClient(t, url)
	first.send("\x00hi")
	assert.True(t, first.next().Binary)

	first.send("\x00stale")
	<-paused

	// Another window takes the session over while the input waits to be written.
	second := newTerminalClient(t, url)

	require.NoError(t, second.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var status Message
	require.NoError(t, second.conn.ReadJSON(&status))
	require.Contains(t, status.Data, `"connected"`)

	close(resume)

	// The first client's requests are handled in order, so the answer to this one comes
	// after its input was written or dropped.
	barrier := first.msg
	barrier.ClusterID = "missing-cluster"
	require.NoError(t, first.conn.WriteJSON(barrier))

	for msg := first.next(); msg.ClusterID != "missing-cluster"; msg = first.next() {
	}

	second.send("\x00mine")

	output := second.next()
	require.True(t, output.Binary)

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00mine", string(data), "the replaced client's input reached the shell")
}

// TestTerminalInputFromReplacedClientDoesNotTakeOver checks that input the client
// a reattach replaced sent before it learned of that, which arrives after the
// takeover has ended, is dropped instead of taking the session back. Only a
// request without data opens or reattaches a session.
func TestTerminalInputFromReplacedClientDoesNotTakeOver(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	first := newTerminalClient(t, url)
	first.send("\x00hi")
	assert.True(t, first.next().Binary)

	second := newTerminalClient(t, url)
	assert.Contains(t, first.next().Data, sessionMovedMessage)

	require.NoError(t, second.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var status Message
	require.NoError(t, second.conn.ReadJSON(&status))
	require.Contains(t, status.Data, `"connected"`)

	// A keystroke the first client sent before it was told the session moved.
	first.send("\x00stale")
	time.Sleep(200 * time.Millisecond)

	second.send("\x00again")

	output := second.next()
	require.True(t, output.Binary, "the session must stay with the second client: %+v", output)

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00again", string(data), "the stale input must not reach the session")
}

// TestTerminalInputWithExpiredTokenFromReplacedClientIsDropped checks that input a
// replaced client queued is dropped quietly even once its token has expired. An
// ownership error would make it retry with the refreshed token and take the session
// back.
func TestTerminalInputWithExpiredTokenFromReplacedClientIsDropped(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	first := newTerminalClientWithToken(t, url, "alice-1")
	first.send("\x00hi")
	assert.True(t, first.next().Binary)

	second := newTerminalClientWithToken(t, url, "alice-2")
	assert.Contains(t, first.next().Data, sessionMovedMessage)

	expiredTerminalTokens.Store("alice-1", true)
	t.Cleanup(func() { expiredTerminalTokens.Delete("alice-1") })

	first.send("\x00stale")

	require.NoError(t, first.conn.SetReadDeadline(time.Now().Add(500*time.Millisecond)))

	var msg Message
	if err := first.conn.ReadJSON(&msg); err == nil {
		assert.NotEqual(t, "ERROR", msg.Type, "stale input must not get an error to retry on: %+v", msg)
	}

	second.send("\x00again")

	output := second.next()
	require.True(t, output.Binary, "the session must stay with the second client: %+v", output)
}

// newTakeoverConnection returns a cached terminal session that a new client is
// taking over: it is flushing, and Client is still the old client.
func newTakeoverConnection(t *testing.T, m *Multiplexer) (*Connection, *WSConnLock) {
	t.Helper()

	oldClient, oldServer := createTestWebSocketConnection()
	t.Cleanup(oldServer.Close)

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", oldClient, nil)
	conn.Status.State = StateConnected
	conn.isFlushing = true

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	return conn, oldClient
}

// TestTerminalReattachIsBusyDuringTakeover checks that while a new client drains
// a session it is taking over, a request from the old client, which is still the
// session's Client while the earlier buffer is flushed, does not start a second drain.
func TestTerminalReattachIsBusyDuringTakeover(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn, oldClient := newTakeoverConnection(t, m)
	conn.buffer = []bufferedMessage{{Type: websocket.BinaryMessage, Data: []byte("pending")}}

	assert.False(t, reattachTerminal(m, conn, oldClient), "the session must be busy")

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	assert.True(t, conn.isFlushing)
	assert.Equal(t, oldClient, conn.Client)
	assert.Len(t, conn.buffer, 1, "the buffer belongs to the drain in progress")
}

// TestTerminalUpstreamEndDuringTakeoverReachesNewClient checks that when the
// upstream stream ends while a new client is taking over the session, the
// session is kept until that client's drain tells it the stream is complete.
func TestTerminalUpstreamEndDuringTakeoverReachesNewClient(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn, _ := newTakeoverConnection(t, m)

	close(conn.Done)
	m.handleTerminalMessages(conn)
	require.False(t, conn.IsClosed(), "the session must be kept for the drain in progress")

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	require.True(t, drainTerminal(m, conn, newClient))
	require.NoError(t, newClient.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	for {
		var msg Message
		require.NoError(t, newClient.conn.ReadJSON(&msg))

		if msg.Type == "COMPLETE" {
			break
		}
	}

	assert.True(t, conn.IsClosed())
}

// TestTerminalDrainEndsWhileOutputKeepsArriving checks that a client draining a
// session attaches even while output keeps arriving faster than it is sent, so
// the drain, which runs in the client's read loop, cannot keep its requests, such
// as Ctrl+C or CLOSE, from being read.
func TestTerminalDrainEndsWhileOutputKeepsArriving(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true

	for range 50 {
		conn.buffer = append(conn.buffer, bufferedMessage{Type: websocket.BinaryMessage, Data: []byte("out")})
	}

	// For every frame the client receives, two more arrive from the cluster, which
	// are buffered while the session is still draining.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}

			conn.mu.Lock()
			if conn.isFlushing {
				conn.enforceBufferCaps([]bufferedMessage{
					{Type: websocket.BinaryMessage, Data: []byte("more")},
					{Type: websocket.BinaryMessage, Data: []byte("more")},
				}, false)
			}
			conn.mu.Unlock()
		}
	}))
	defer server.Close()

	ws, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	client := NewWSConnLock(ws)
	defer func() { _ = client.Close() }()

	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, client) }()

	select {
	case ok := <-attached:
		assert.True(t, ok)
	case <-time.After(5 * time.Second):
		t.Fatal("the drain did not end while output kept arriving")
	}

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	assert.Equal(t, client, conn.Client)
	assert.False(t, conn.isFlushing)
	assert.Nil(t, conn.drained, "the session must be free for a later takeover")
}

// TestTerminalDrainDoesNotHoldSessionLockWhileWriting checks that a client slow to
// read what a session drains to it does not hold the session's lock meanwhile, as
// other clients disconnecting take it while holding the multiplexer's lock.
func TestTerminalDrainDoesNotHoldSessionLockWhileWriting(t *testing.T) { //nolint:funlen // Slow client setup.
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true

	// More than the socket buffers hold, so the writes wait for the client to read.
	for range 5 {
		conn.buffer = append(conn.buffer,
			bufferedMessage{Type: websocket.BinaryMessage, Data: bytes.Repeat([]byte("x"), 1<<20)})
	}

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		time.Sleep(time.Second)

		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer server.Close()

	ws, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	client := NewWSConnLock(ws)
	defer func() { _ = client.Close() }()

	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, client) }()

	time.Sleep(200 * time.Millisecond)

	// Another client disconnecting looks at every session.
	closed := make(chan struct{})

	go func() {
		m.closeClientConnections(NewWSConnLock(nil))
		close(closed)
	}()

	select {
	case <-closed:
	case <-time.After(300 * time.Millisecond):
		t.Error("another client disconnecting waited for the drain")
	}

	select {
	case ok := <-attached:
		assert.True(t, ok)
	case <-time.After(10 * time.Second):
		t.Fatal("the drain did not end")
	}
}

// TestTerminalUpstreamBreakDuringDrainFollowsOutput checks that when the cluster
// stream breaks while a drain is still writing to the client, the client gets the
// error after all of the drained output, as it ends the session when it gets it.
func TestTerminalUpstreamBreakDuringDrainFollowsOutput(t *testing.T) { //nolint:funlen // Slow client setup.
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true

	// More than the socket buffers hold, so the writes wait for the client to read.
	for range 5 {
		conn.buffer = append(conn.buffer,
			bufferedMessage{Type: websocket.BinaryMessage, Data: bytes.Repeat([]byte("x"), 1<<20)})
	}

	received := make(chan []string, 1)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		time.Sleep(time.Second)

		var types []string

		for {
			_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))

			var msg Message

			if err := ws.ReadJSON(&msg); err != nil {
				received <- types
				return
			}

			types = append(types, msg.Type)
		}
	}))
	defer server.Close()

	ws, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	client := NewWSConnLock(ws)
	defer func() { _ = client.Close() }()

	go drainTerminal(m, conn, client)

	time.Sleep(200 * time.Millisecond)

	// The cluster stream breaks while the drain is still writing.
	conn.mu.Lock()
	conn.upstreamErr = errors.New("connection reset")
	conn.mu.Unlock()
	close(conn.Done)
	m.handleTerminalMessages(conn)

	var types []string
	select {
	case types = <-received:
	case <-time.After(10 * time.Second):
		t.Fatal("the client did not finish reading")
	}

	require.Contains(t, types, "ERROR")
	errorAt := slices.Index(types, "ERROR")
	assert.Equal(t, 5, strings.Count(strings.Join(types[:errorAt], ","), "DATA"),
		"the error must follow all of the drained output: %v", types)
}

// dialSlowReader returns a client that starts reading only once read is closed, so
// writes of more than the socket buffers hold wait for it meanwhile.
func dialSlowReader(t *testing.T, read <-chan struct{}) *WSConnLock {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = ws.Close() }()

		<-read

		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	t.Cleanup(server.Close)

	ws, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	client := NewWSConnLock(ws)

	t.Cleanup(func() { _ = client.Close() })

	return client
}

// TestTerminalDetachedDuringDrainExpires checks that a session whose client
// disconnects while the session is drained to it still expires: the grace timer
// that starts then finds the session draining and leaves it, so the drain starts
// another once it ends.
func TestTerminalDetachedDuringDrainExpires(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.terminalGracePeriod = 50 * time.Millisecond
	conn, _ := newTakeoverConnection(t, m)

	// Far more than the socket buffers hold, so the writes wait for the client to read.
	for range 32 {
		conn.buffer = append(conn.buffer,
			bufferedMessage{Type: websocket.BinaryMessage, Data: bytes.Repeat([]byte("x"), 1<<20)})
	}

	read := make(chan struct{})
	newClient := dialSlowReader(t, read)
	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, newClient) }()

	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.Client == newClient
	}, 5*time.Second, 10*time.Millisecond)

	m.mutex.Lock()
	m.detachTerminal(conn, newClient)
	m.mutex.Unlock()

	// The grace timer fires during the drain.
	time.Sleep(200 * time.Millisecond)
	require.False(t, conn.IsClosed())

	close(read)
	require.True(t, <-attached)

	assert.Eventually(t, conn.IsClosed, 5*time.Second, 10*time.Millisecond,
		"the session must expire after the drain")
}

// TestTerminalReattachIsBusyWhileDrainWrites checks that a session stays reserved
// while a client that took it over is still being sent the drained output, so a
// request from the client it replaced cannot take the session back meanwhile.
func TestTerminalReattachIsBusyWhileDrainWrites(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn, oldClient := newTakeoverConnection(t, m)

	// Far more than the socket buffers hold, so the writes wait for the client to read.
	for range 32 {
		conn.buffer = append(conn.buffer,
			bufferedMessage{Type: websocket.BinaryMessage, Data: bytes.Repeat([]byte("x"), 1<<20)})
	}

	read := make(chan struct{})
	newClient := dialSlowReader(t, read)
	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, newClient) }()

	time.Sleep(200 * time.Millisecond)

	reattached := make(chan bool, 1)

	go func() { reattached <- reattachTerminal(m, conn, oldClient) }()

	select {
	case ok := <-reattached:
		assert.False(t, ok, "the session must be busy until the drain ends")
	case <-time.After(5 * time.Second):
		t.Error("the reattach waited for the drain")
	}

	select {
	case <-attached:
		t.Fatal("the drain ended before the client read, so the test did not block it")
	default:
	}

	close(read)

	select {
	case ok := <-attached:
		assert.True(t, ok)
	case <-time.After(10 * time.Second):
		t.Fatal("the drain did not end")
	}

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	assert.Equal(t, newClient, conn.Client)
}

// TestTerminalHeartbeatFailureIsReportedAsError checks that an attached client is
// told when a terminal's heartbeat fails, by the error its cluster reader reports
// once the heartbeat closes the connection, so the client attaches again.
func TestTerminalHeartbeatFailureIsReportedAsError(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.heartbeatInterval = 10 * time.Millisecond

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", clientConn, nil)
	conn.WSConn = clusterConn.conn
	conn.Status.State = StateConnected

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	// Writes to the cluster fail, so the heartbeat does, while reads still wait.
	tcpConn, ok := clusterConn.conn.UnderlyingConn().(*net.TCPConn)
	require.True(t, ok)
	require.NoError(t, tcpConn.CloseWrite())

	go m.handleTerminalMessages(conn)
	go m.monitorConnection(conn)

	require.NoError(t, clientConn.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	for {
		var msg Message
		require.NoError(t, clientConn.ReadJSON(&msg))

		if msg.Type == "ERROR" {
			break
		}
	}
}

// TestTerminalHeartbeatFailureDuringDrainDoesNotHoldSessionLock checks that a
// failed heartbeat while a slow client is being drained to does not wait for the
// drain holding the session's lock, which another client disconnecting needs
// while it holds the multiplexer's lock, which opening any session needs.
func TestTerminalHeartbeatFailureDuringDrainDoesNotHoldSessionLock(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.heartbeatInterval = 10 * time.Millisecond
	conn, _ := newTakeoverConnection(t, m)

	// Far more than the socket buffers hold, so the writes wait for the client to read.
	for range 32 {
		conn.buffer = append(conn.buffer,
			bufferedMessage{Type: websocket.BinaryMessage, Data: bytes.Repeat([]byte("x"), 1<<20)})
	}

	// The link to the cluster is down, so the heartbeat fails.
	clusterConn, clusterServer := createTestWebSocketConnection()
	defer clusterServer.Close()

	conn.WSConn = clusterConn.conn
	require.NoError(t, conn.WSConn.Close())

	read := make(chan struct{})
	defer close(read)

	go drainTerminal(m, conn, dialSlowReader(t, read))

	time.Sleep(200 * time.Millisecond)

	go m.monitorConnection(conn)

	time.Sleep(200 * time.Millisecond)

	closed := make(chan struct{})

	go func() {
		m.closeClientConnections(NewWSConnLock(nil))
		close(closed)
	}()

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Error("another client disconnecting waited for the drain")
	}
}

// TestTerminalTakeoverDoesNotHoldSessionLockWhileOldWriteStalls checks that a
// takeover waiting for a write to the client it replaces, which may take until the
// write times out if that client stopped reading, does not hold the session's lock
// meanwhile, which another client disconnecting needs while it holds the
// multiplexer's lock, which opening any session needs.
func TestTerminalTakeoverDoesNotHoldSessionLockWhileOldWriteStalls(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn, _ := newTakeoverConnection(t, m)
	conn.isFlushing = false

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	// A write to the old client holds the write lock.
	conn.writeMu.Lock()

	reattached := make(chan bool, 1)

	go func() { reattached <- reattachTerminal(m, conn, newClient) }()

	time.Sleep(200 * time.Millisecond)

	closed := make(chan struct{})

	go func() {
		m.closeClientConnections(NewWSConnLock(nil))
		close(closed)
	}()

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Error("another client disconnecting waited for the write to the old client")
	}

	conn.writeMu.Unlock()

	select {
	case ok := <-reattached:
		assert.True(t, ok)
	case <-time.After(5 * time.Second):
		t.Fatal("the takeover did not end")
	}
}

// TestTerminalOutputDuringDrainFollowsDrainedOutput checks that output arriving
// while a drain waits for a write to the replaced client is sent after what the
// drain writes, although the drain waits for the write lock without the session's.
func TestTerminalOutputDuringDrainFollowsDrainedOutput(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true
	conn.buffer = []bufferedMessage{
		{Type: websocket.BinaryMessage, Data: []byte("first")},
		{Type: websocket.BinaryMessage, Data: []byte("second")},
	}

	client, server := createTestWebSocketConnection()
	defer server.Close()

	// The cluster reader's write to the replaced client holds the write lock.
	conn.writeMu.Lock()

	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, client) }()

	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.drained != nil
	}, 5*time.Second, time.Millisecond)

	time.Sleep(100 * time.Millisecond)

	// The cluster reader finishes that write and goes on to the next output.
	sent := make(chan struct{})

	go func() {
		conn.writeMu.Unlock()
		m.sendTerminalOutput(conn, websocket.BinaryMessage, []byte("later"))
		close(sent)
	}()

	require.True(t, <-attached)
	<-sent

	require.NoError(t, client.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var data []string

	for len(data) < 3 {
		var msg Message
		require.NoError(t, client.ReadJSON(&msg))

		if msg.Type == "DATA" {
			decoded, err := base64.StdEncoding.DecodeString(msg.Data)
			require.NoError(t, err)

			data = append(data, string(decoded))
		}
	}

	assert.Equal(t, []string{"first", "second", "later"}, data)
}

// TestTerminalUpstreamEndDuringDrainFollowsOutput checks that when the cluster
// stream ends normally while a drain waits for a write to the replaced client, the
// client is told the session closed only after the drained output, as it ends the
// session when it is told.
func TestTerminalUpstreamEndDuringDrainFollowsOutput(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true
	conn.buffer = []bufferedMessage{
		{Type: websocket.BinaryMessage, Data: []byte("first")},
		{Type: websocket.BinaryMessage, Data: []byte("second")},
	}

	client, server := createTestWebSocketConnection()
	defer server.Close()

	// The cluster reader's write to the replaced client holds the write lock.
	conn.writeMu.Lock()

	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, client) }()

	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.drained != nil
	}, 5*time.Second, time.Millisecond)

	time.Sleep(100 * time.Millisecond)

	// The cluster reader finishes that write, and the stream ends.
	ended := make(chan struct{})

	go func() {
		conn.writeMu.Unlock()
		close(conn.Done)
		m.handleTerminalMessages(conn)
		close(ended)
	}()

	require.True(t, <-attached)
	<-ended

	require.NoError(t, client.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var received []string

	for {
		var msg Message
		require.NoError(t, client.ReadJSON(&msg))

		if msg.Type == "DATA" {
			received = append(received, "DATA")
		} else if strings.Contains(msg.Data, `"closed"`) {
			break
		}
	}

	assert.Equal(t, []string{"DATA", "DATA"}, received,
		"the client must get the output before it is told the session closed")
}

// TestTerminalOutputForReplacedClientReachesNewClient checks that output the
// cluster reader picked a client for goes to the client that took the session
// over, if the takeover attached it before the output was written.
func TestTerminalOutputForReplacedClientReachesNewClient(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	conn, oldClient := newTakeoverConnection(t, m)
	conn.isFlushing = false

	// The cluster reader picks the attached client for a frame.
	attachment := conn.attachment.Load()

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	require.True(t, reattachTerminal(m, conn, newClient))

	m.writeTerminalOutput(conn, oldClient, attachment, websocket.BinaryMessage, []byte("out"))

	require.NoError(t, newClient.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	for {
		var msg Message
		require.NoError(t, newClient.ReadJSON(&msg))

		if msg.Type == "DATA" {
			data, err := base64.StdEncoding.DecodeString(msg.Data)
			require.NoError(t, err)
			assert.Equal(t, "out", string(data))

			break
		}
	}

	require.NoError(t, oldClient.conn.SetReadDeadline(time.Now().Add(500*time.Millisecond)))

	for {
		var msg Message
		if err := oldClient.ReadJSON(&msg); err != nil {
			break
		}

		assert.NotEqual(t, "DATA", msg.Type, "the replaced client must not get the output")
	}
}

// TestTerminalDrainFailureKeepsUnsentOutput checks that output a drain could not
// write to a client that is gone is kept for the next client to attach, ahead of
// output the cluster reader buffered after its own send to that client failed.
func TestTerminalDrainFailureKeepsUnsentOutput(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	frame := func(data string) bufferedMessage {
		return bufferedMessage{Type: websocket.BinaryMessage, Data: []byte(data)}
	}
	buffered := func(conn *Connection) []string {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		data := make([]string, 0, len(conn.buffer))
		for _, bm := range conn.buffer {
			data = append(data, string(bm.Data))
		}

		return data
	}

	client, server := createTestWebSocketConnection()
	server.Close()
	require.NoError(t, client.Close())

	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true
	conn.buffer = []bufferedMessage{frame("first"), frame("second")}

	assert.False(t, drainTerminal(m, conn, client))
	assert.Equal(t, []string{"first", "second"}, buffered(conn))

	conn.mu.RLock()
	assert.Nil(t, conn.Client)
	assert.Nil(t, conn.drained, "the session must be free for the next client")
	assert.NotNil(t, conn.cleanupTimer, "the session must expire if no client attaches")
	conn.mu.RUnlock()

	// The reader's send failed first and detached the client, buffering its frame.
	raced := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	raced.buffer = []bufferedMessage{frame("later")}

	m.handleTerminalDrainFailure(raced, []bufferedMessage{frame("first"), frame("second")})
	assert.Equal(t, []string{"first", "second", "later"}, buffered(raced))
}

// TestTerminalReattachAfterTokenRefresh checks that the owner can still reattach
// after their token was refreshed, as the API server identifies the new token as
// the same user, while another user still cannot.
func TestTerminalReattachAfterTokenRefresh(t *testing.T) {
	_, url := newTerminalMultiplexer(t)

	owner := newTerminalClientWithToken(t, url, "alice-1")
	owner.send("\x00hi")
	assert.True(t, owner.next().Binary)
	require.NoError(t, owner.conn.Close())

	other := newTerminalClientWithToken(t, url, "bob")
	assert.Equal(t, "ERROR", other.next().Type, "another user must not attach")

	refreshed := newTerminalClientWithToken(t, url, "alice-2")
	refreshed.send("\x00again")

	output := refreshed.next()
	require.True(t, output.Binary, "the owner must be able to reattach with a refreshed token")

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00again", string(data))
}

// TestClientWritesTimeOut checks that a write to a client that stopped reading,
// e.g. after its network dropped, fails after a while instead of blocking the
// session for as long as TCP takes to give up.
func TestClientWritesTimeOut(t *testing.T) {
	stop := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() { _ = c.Close() }()

		<-stop // Never read.
	}))

	defer server.Close()
	defer close(stop)

	conn, resp, err := newTestDialer().Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	// Close the socket itself, which unblocks a write still waiting, rather than through
	// the lock that write holds.
	defer func() { _ = conn.Close() }()

	client := NewWSConnLock(conn)
	client.writeTimeout = 200 * time.Millisecond

	failed := make(chan error, 1)

	go func() {
		chunk := make([]byte, 64*1024)

		for {
			if err := client.WriteMessage(websocket.BinaryMessage, chunk); err != nil {
				failed <- err
				return
			}
		}
	}()

	select {
	case err := <-failed:
		assert.Error(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("a write to a client that stopped reading must not block indefinitely")
	}

	// Writes cannot recover from a timeout, so the connection must be closed. That
	// ends its read loop, so the session is cleaned up and the client reconnects.
	readDone := make(chan error, 1)

	go func() {
		_, _, err := conn.ReadMessage()
		readDone <- err
	}()

	select {
	case err := <-readDone:
		assert.Error(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("a client whose write timed out must be closed")
	}

	// Closing the client after its failed write closed it reports that first close,
	// not a closed-socket error.
	assert.NoError(t, client.Close())
}

// TestTerminalSessionMovedFollowsOutputInFlight checks that the replaced client is
// told the session moved only after output already being written to it, as its
// terminal ends the stream on that status and would drop the output.
func TestTerminalSessionMovedFollowsOutputInFlight(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	client, server := createTestWebSocketConnection()
	defer server.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", client, nil)

	// The cluster reader's write, whose attachment check passed before the takeover,
	// holds the session's write lock.
	conn.writeMu.Lock()

	notified := make(chan struct{})

	go func() {
		m.notifySessionMoved(conn, client)
		close(notified)
	}()

	time.Sleep(100 * time.Millisecond)

	require.NoError(t, client.WriteJSON(m.createWrapperMessage(conn, websocket.BinaryMessage, []byte("output"))))
	conn.writeMu.Unlock()
	<-notified

	require.NoError(t, client.conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	var first, second Message

	require.NoError(t, client.ReadJSON(&first))
	require.NoError(t, client.ReadJSON(&second))
	assert.Equal(t, "DATA", first.Type, "the output must reach the client before the status")
	assert.Equal(t, "STATUS", second.Type)
}

// TestTerminalUpstreamEndDuringFailedDrainKeepsOutput checks that a terminal stream
// ending while a reattach drains to a client whose writes then fail keeps the session
// and the output that client did not get, so the next reattach can get it.
func TestTerminalUpstreamEndDuringFailedDrainKeepsOutput(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.isFlushing = true
	conn.buffer = []bufferedMessage{{Type: websocket.BinaryMessage, Data: []byte("output")}}
	connKey := terminalKey(m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, nil, conn.Query), conn.UserID)

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	client, server := createTestWebSocketConnection()
	server.Close()
	require.NoError(t, client.Close())

	// The cluster reader's write to the replaced client holds the write lock.
	conn.writeMu.Lock()

	attached := make(chan bool, 1)

	go func() { attached <- drainTerminal(m, conn, client) }()

	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.drained != nil
	}, 5*time.Second, time.Millisecond)

	// The stream ends while the drain waits to write.
	ended := make(chan struct{})

	go func() {
		m.endTerminalStream(conn)
		close(ended)
	}()

	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.upstreamClosed
	}, 5*time.Second, time.Millisecond)

	conn.writeMu.Unlock()

	assert.False(t, <-attached)
	<-ended

	m.mutex.RLock()
	assert.Same(t, conn, m.terminals[connKey], "the session must wait for the next reattach")
	m.mutex.RUnlock()

	assert.False(t, conn.IsClosed())

	conn.mu.Lock()
	assert.Len(t, conn.buffer, 1, "the output the client did not get must be kept")
	assert.NotNil(t, conn.cleanupTimer, "the session must still expire if no client attaches")
	conn.cleanupTimer.Stop()
	conn.mu.Unlock()
}

// TestDialWebSocketErrorIncludesHTTPStatus checks that a rejected dial says how the
// API server answered, which the terminals show, e.g. to tell a 403 from a 404.
func TestDialWebSocketErrorIncludesHTTPStatus(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "forbidden", http.StatusForbidden)
	}))
	defer server.Close()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	wsURL := "wss" + strings.TrimPrefix(server.URL, "https") + "/api/v1/namespaces/default/pods/test-pod/exec"

	_, err := m.dialWebSocket(wsURL, insecureTestConfig(server.URL), nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "HTTP 403 Forbidden")
}

// TestEnforceBufferCapsReleasesDroppedFrames checks that frames dropped to keep the
// buffer within its caps are not kept alive by the buffer's backing array.
func TestEnforceBufferCapsReleasesDroppedFrames(t *testing.T) {
	small := bufferedMessage{Type: websocket.BinaryMessage, Data: []byte("x")}

	t.Run("frame count", func(t *testing.T) {
		backing := make([]bufferedMessage, 1000, 1001)
		for i := range backing {
			backing[i] = small
		}

		conn := &Connection{buffer: backing, bufferBytes: len(backing)}
		conn.enforceBufferCaps([]bufferedMessage{small}, false)

		assert.Len(t, conn.buffer, 1000)
		assert.Nil(t, backing[0].Data)
	})

	t.Run("bytes", func(t *testing.T) {
		large := bufferedMessage{Type: websocket.BinaryMessage, Data: make([]byte, 6*1024*1024)}
		backing := make([]bufferedMessage, 1, 2)
		backing[0] = large

		conn := &Connection{buffer: backing, bufferBytes: len(large.Data)}
		conn.enforceBufferCaps([]bufferedMessage{small}, false)

		assert.Len(t, conn.buffer, 1)
		assert.Nil(t, backing[0].Data)
	})
}

// TestTerminalUpstreamEndAfterSessionEndedDoesNotKeepIt checks that the reader of a
// session its grace timer already ended does not keep the session, and its output,
// for another grace period when the stream the timer closed ends.
func TestTerminalUpstreamEndAfterSessionEndedDoesNotKeepIt(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", nil, nil)
	conn.buffer = []bufferedMessage{{Type: websocket.BinaryMessage, Data: []byte("output")}}

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	// The grace timer ends the detached session, closing its stream.
	m.removeTerminal(conn)
	m.endTerminalStream(conn)

	conn.mu.Lock()
	defer conn.mu.Unlock()

	if conn.cleanupTimer != nil {
		conn.cleanupTimer.Stop()
	}

	assert.Nil(t, conn.cleanupTimer, "an ended session must not get another grace period")
}

// TestTerminalTakeoverAfterUpstreamEndIsRefused checks that a takeover that found
// the session before its stream ended, and the session with it, is refused, so its
// client attaches anew, rather than attached to the closed session, where its drain
// could not tell it the session is over.
func TestTerminalTakeoverAfterUpstreamEndIsRefused(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	oldClient, oldServer := createTestWebSocketConnection()
	defer oldServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", oldClient, nil)
	conn.Status.State = StateConnected

	m.mutex.Lock()
	registerTerminal(m, conn)
	m.mutex.Unlock()

	m.endTerminalStream(conn)

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	assert.False(t, reattachTerminal(m, conn, newClient),
		"a takeover must not attach to a session that ended")
}

// TestFailedTerminalDialSendsNoIdentityReview checks that the owner's identity is
// only looked up once the dial succeeded, so the dials retried while a shell pod
// starts don't each send a review.
func TestFailedTerminalDialSendsNoIdentityReview(t *testing.T) {
	var reviews atomic.Int32

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "selfsubjectreviews") {
			reviews.Add(1)
		}

		w.WriteHeader(http.StatusForbidden)
	}))
	defer apiServer.Close()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "test-cluster", Cluster: &api.Cluster{Server: apiServer.URL},
	}))

	m := NewMultiplexer(store, false)
	token := "owner-token"

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	_, err := m.establishClusterConnectionContext(context.Background(),
		m.createConnectionKey("test-cluster", path, "test-user", nil), "test-user", "", "", "", &token)
	require.Error(t, err)

	assert.Never(t, func() bool { return reviews.Load() > 0 }, 300*time.Millisecond, 10*time.Millisecond,
		"a failed dial must not look up the owner's identity")
}

// TestTerminalReattachToClosedSessionIsRefused checks that a reattach that found the
// session before it closed, e.g. while another reattach drained its ended stream, is
// refused, as the closed session would never send the new client its status.
func TestTerminalReattachToClosedSessionIsRefused(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	oldClient, oldServer := createTestWebSocketConnection()
	defer oldServer.Close()

	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", oldClient, nil)
	conn.Status.State = StateConnected
	conn.safeClose()

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	assert.False(t, reattachTerminal(m, conn, newClient),
		"a reattach must not attach to a closed session")
}

// TestTerminalCloseFromReplacedClientLeavesSession checks that a CLOSE from a client
// a takeover replaced, which can close its terminal before it is told the session
// moved, does not end the session for the client that took it over.
func TestTerminalCloseFromReplacedClientLeavesSession(t *testing.T) {
	m := NewMultiplexer(kubeconfig.NewContextStore(), false)

	oldClient, oldServer := createTestWebSocketConnection()
	defer oldServer.Close()

	newClient, newServer := createTestWebSocketConnection()
	defer newServer.Close()

	token := "owner-token"
	path := "/api/v1/namespaces/default/pods/test-pod/attach"
	conn := m.createConnection("test-cluster", "test-user", path, "", newClient, nil)
	conn.ownerToken = &token
	conn.Status.State = StateConnected
	connKey := terminalKey(m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, nil, conn.Query), conn.UserID)
	oldKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, oldClient, conn.Query)

	m.mutex.Lock()
	registerTerminal(m, conn)
	// A takeover maps the replaced client's key to the session until the new client attaches.
	m.connections[oldKey] = conn
	m.mutex.Unlock()

	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)

	oldWork := m.newClientWork(r, oldClient)
	defer oldWork.cancel()

	oldWork.closeSubscription(oldKey)

	m.mutex.RLock()
	assert.Same(t, conn, m.terminals[connKey], "the replaced client must not close the session")
	m.mutex.RUnlock()
	assert.False(t, conn.IsClosed())

	newWork := m.newClientWork(r, newClient)
	defer newWork.cancel()

	newWork.closeSubscription(m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, newClient, conn.Query))
	assert.True(t, conn.IsClosed(), "the attached client must be able to close the session")

	m.mutex.RLock()
	assert.Nil(t, m.terminals[connKey], "a closed session must not be found to reattach to")
	m.mutex.RUnlock()
}

func TestIsTerminalPath(t *testing.T) {
	tests := map[string]bool{
		"/api/v1/namespaces/default/pods/web/exec":                  true,
		"/api/v1/namespaces/default/pods/web/attach":                true,
		"/k8s/clusters/c-1/api/v1/namespaces/default/pods/web/exec": true,
		"/api/v1/namespaces/default/pods/exec-runner/log":           false,
		"/api/v1/namespaces/default/pods/attach":                    false,
		"/api/v1/namespaces/default/pods/exec":                      false,
		"/apis/example.com/v1/namespaces/default/exec":              false,
		"/apis/example.com/v1/attach":                               false,
		"/apis/example.com/v1/namespaces/default/pods/web/exec":     false,
		"/api/v1/namespaces/default/services/web/exec":              false,
		"/api/v1/pods": false,
	}

	for path, want := range tests {
		assert.Equal(t, want, isTerminalPath(path), path)
	}
}

// registerTerminal registers conn as a terminal session attached to its client, as
// opening it through the multiplexer does.
func registerTerminal(m *Multiplexer, conn *Connection) {
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, conn.Client, conn.Query)
	if conn.Client != nil {
		m.connections[key] = conn
	}

	m.terminals[m.terminalKeyOf(conn)] = conn
}

// reattachTerminal handles a request from client that reattaches the terminal session conn.
func reattachTerminal(m *Multiplexer, conn *Connection, client *WSConnLock) bool {
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, client, conn.Query)

	return m.handleTerminalReconnect(context.Background(), conn, key, true)
}

// drainTerminal attaches client to the terminal session conn, draining its buffer.
func drainTerminal(m *Multiplexer, conn *Connection, client *WSConnLock) bool {
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, client, conn.Query)

	return m.drainBufferedMessages(context.Background(), conn, key)
}

// newOwnedTerminalMultiplexer returns the URL of a multiplexer like newTerminalMultiplexer's,
// which takes the owner session of each client WebSocket from its "owner" query
// parameter, as a shared deployment resolves it from the client's cookies.
func newOwnedTerminalMultiplexer(t *testing.T) string {
	t.Helper()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: newTerminalAPIServer(t).URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		owner := r.URL.Query().Get("owner")
		resolve := multiplexerOwnerResolver(func(string, string) (string, error) { return owner, nil })
		m.HandleClientWebSocket(w, r.WithContext(context.WithValue(r.Context(), multiplexerOwnerResolverKey{}, resolve)))
	}))
	t.Cleanup(server.Close)

	return "ws" + strings.TrimPrefix(server.URL, "http")
}

// assertNewTerminalSession checks that client got a new session rather than another
// one's buffered output: its input is echoed first.
func assertNewTerminalSession(t *testing.T, client *terminalClient) {
	t.Helper()

	client.send("\x00hi")
	output := client.next()
	require.True(t, output.Binary, "got %s %s", output.Type, output.Data)

	data, err := base64.StdEncoding.DecodeString(output.Data)
	require.NoError(t, err)
	assert.Equal(t, "\x00hi", string(data))
}

// TestTerminalIsNotReattachedFromAnotherOwner checks that a terminal session opened
// without a token, with the credentials of its context, is not found from another
// owner session with the same client routing ID, so that owner cannot read its output
// or send it input.
func TestTerminalIsNotReattachedFromAnotherOwner(t *testing.T) {
	url := newOwnedTerminalMultiplexer(t)

	first := newTerminalClient(t, url+"?owner=a")
	first.send("\x00late")
	<-terminalLateReceived
	require.NoError(t, first.conn.Close())
	time.Sleep(300 * time.Millisecond)

	assertNewTerminalSession(t, newTerminalClient(t, url+"?owner=b"))
}

// TestTerminalWithoutOwnerIsNotReattached checks that a terminal session opened without
// a token on a shared deployment's cluster, whose users have no owner session to tell
// them apart, is not reattached to by a client with the same routing ID.
func TestTerminalWithoutOwnerIsNotReattached(t *testing.T) {
	url := newOwnedTerminalMultiplexer(t)

	first := newTerminalClient(t, url)
	first.send("\x00late")
	<-terminalLateReceived
	require.NoError(t, first.conn.Close())
	time.Sleep(300 * time.Millisecond)

	assertNewTerminalSession(t, newTerminalClient(t, url))
}

// TestTerminalOfInvalidatedOwnerDoesNotBlockNewSession checks that a terminal session
// closed because the owner session of its client expired is not left to be reattached
// to, which would refuse every later request for that terminal.
func TestTerminalOfInvalidatedOwnerDoesNotBlockNewSession(t *testing.T) {
	m, url := newTerminalMultiplexer(t)

	first := newTerminalClientWithToken(t, url, "alice")
	first.send("\x00hi")
	require.True(t, first.next().Binary)

	m.mutex.RLock()

	var client *WSConnLock
	for key := range m.connections {
		client = key.client
	}

	m.mutex.RUnlock()
	require.NotNil(t, client)

	m.registerHandshakeOwner(client, "owner", time.Now().Add(time.Hour))
	m.invalidateExpiredHandshake(client, "owner")

	assertNewTerminalSession(t, newTerminalClientWithToken(t, url, "alice"))
}

// TestTerminalOwnerIsNotReviewedWhereTokenIsNotSent checks that a terminal of a shared
// dynamic cluster, which never receives the request's token, does not send it there in
// a SelfSubjectReview to look up the session's owner either.
func TestTerminalOwnerIsNotReviewedWhereTokenIsNotSent(t *testing.T) {
	var reviews atomic.Int32

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "selfsubjectreviews") {
			reviews.Add(1)
			serveSelfSubjectReview(w, r)

			return
		}

		upgrader := websocket.Upgrader{
			Subprotocols: []string{"v4.channel.k8s.io"},
			CheckOrigin:  func(*http.Request) bool { return true },
		}

		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		_ = c.Close()
	}))
	t.Cleanup(server.Close)

	dynamic := &kubeconfig.Context{
		Name: "dynamic", Source: kubeconfig.DynamicCluster, SharedDynamicCluster: true, Internal: true,
		KubeContext: &api.Context{Cluster: "dynamic", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{Token: "connection-token"},
	}
	require.NoError(t, dynamic.ConfigureSharedDynamic(networkpolicy.Allowances{
		Networks: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
		Ports:    []networkpolicy.PortRange{{First: 1, Last: 65535}},
	}))
	require.False(t, dynamic.ForwardRequestCredentials)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(dynamic))

	m := NewMultiplexer(store, false)
	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)

	token := "user-secret"
	conn, err := m.establishClusterConnectionContext(t.Context(),
		m.createConnectionKey("dynamic", "/api/v1/namespaces/default/pods/p/attach", "owner", client, "container=c"),
		"owner", "container=c", "container=c", "", &token)
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.WSConn.Close() })

	assert.Nil(t, conn.ownerIdentityReady, "no owner review is started")
	assert.False(t, m.ownsTerminal(conn, new(string)), "another token is not reviewed either")
	assert.Zero(t, reviews.Load())
}

// TestTerminalOfInvalidatedOwnerIsClosedWhileDetached checks that invalidating an owner
// closes that owner's detached terminal sessions, so they can no longer be reattached to.
func TestTerminalOfInvalidatedOwnerIsClosedWhileDetached(t *testing.T) {
	store := kubeconfig.NewContextStore()
	capability := "connection-" + strings.Repeat("a", 64)
	require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name: "dyn", Source: kubeconfig.DynamicCluster, SharedDynamicCluster: true, OwnerID: "acct",
		Cluster: &api.Cluster{Server: "https://example.invalid"},
	}, statelessContextKey("dyn", capability), time.Hour))

	m := NewMultiplexer(store, false)
	conn := m.createConnection("dyn", "uid", "/api/v1/namespaces/default/pods/p/attach", "", nil, nil)
	conn.OwnerID = capability

	m.mutex.Lock()
	m.terminals[m.terminalKeyOf(conn)] = conn
	m.mutex.Unlock()

	m.InvalidateStatelessConnections("acct")

	m.mutex.RLock()
	defer m.mutex.RUnlock()

	assert.Empty(t, m.terminals)
	assert.True(t, conn.IsClosed())
}

// TestDetachedTerminalOfInvalidatedHandshakeOwnerIsClosed checks that invalidating an
// owner, e.g. on logout or an account switch, closes a terminal session on a configured
// cluster that the owner's socket opened, also once that socket has disconnected. The
// session has no stateless owner to be found by, and the socket's owner is forgotten
// when it disconnects.
func TestDetachedTerminalOfInvalidatedHandshakeOwnerIsClosed(t *testing.T) {
	const generation = "detached-terminal-owner"

	activateDynamicOwnerGeneration(generation, "auth-alice", 3600)
	t.Cleanup(func() { activeDynamicOwnerGenerations.remove(generation) })

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test-cluster",
		Cluster: &api.Cluster{Server: newTerminalAPIServer(t).URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	// A shared deployment uses a configured cluster's own context, without an owner.
	resolve := multiplexerOwnerResolver(func(string, string) (string, error) { return "", nil })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.HandleClientWebSocket(w, r.WithContext(context.WithValue(r.Context(), multiplexerOwnerResolverKey{}, resolve)))
	}))
	t.Cleanup(server.Close)

	session := dynamicOwnerSessions.issueWithGeneration("auth-alice", generation, time.Now().Add(time.Hour))
	client := newTerminalClientWithHeader(t, "ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Cookie": {
		"headlamp-auth-test-cluster.0=alice; headlamp-dynamic-owner=" + session +
			"; headlamp-dynamic-owner-generation=" + generation,
	}})
	client.send("\x00hi")
	require.True(t, client.next().Binary)

	var (
		conn      *Connection
		terminals int
	)

	m.mutex.RLock()

	for _, terminal := range m.terminals {
		conn = terminal
		terminals++
	}

	m.mutex.RUnlock()
	require.Equal(t, 1, terminals)
	require.NoError(t, client.conn.Close())
	require.Eventually(t, func() bool {
		conn.mu.RLock()
		defer conn.mu.RUnlock()

		return conn.Client == nil
	}, 2*time.Second, 10*time.Millisecond, "the session must be detached")

	m.InvalidateStatelessConnections("auth-alice")

	m.mutex.RLock()
	defer m.mutex.RUnlock()

	assert.Empty(t, m.terminals, "the session must not be found to reattach to")
	assert.True(t, conn.IsClosed())
}
