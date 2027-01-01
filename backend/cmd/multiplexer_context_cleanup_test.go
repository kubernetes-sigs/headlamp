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
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newClosingWatchServer(t *testing.T, closed chan<- struct{}, dials *atomic.Int32) *httptest.Server {
	t.Helper()

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dials.Add(1)

		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}

		defer func() {
			_ = ws.Close()
		}()

		for {
			msgType, payload, readErr := ws.ReadMessage()
			if readErr != nil {
				if r.URL.Query().Get("watch") == "1" {
					select {
					case closed <- struct{}{}:
					default:
					}
				}

				return
			}

			if writeErr := ws.WriteMessage(msgType, payload); writeErr != nil {
				return
			}
		}
	}))
	t.Cleanup(server.Close)

	return server
}

//nolint:funlen // Verifies active, completed, updated, kept, and stateless subscriptions in one watcher trace.
func TestMultiplexerContextRemovalCleanup(t *testing.T) {
	tempClosed := make(chan struct{}, 1)

	var tempDials atomic.Int32

	tempUpstream := newClosingWatchServer(t, tempClosed, &tempDials)

	keptUpstream := createMockKubeAPIServer()
	t.Cleanup(keptUpstream.Close)

	statelessUpstream := createMockKubeAPIServer()
	t.Cleanup(statelessUpstream.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "temp-cluster",
		Cluster: &api.Cluster{Server: tempUpstream.URL, InsecureSkipTLSVerify: true},
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "kept-cluster",
		Cluster: &api.Cluster{Server: keptUpstream.URL, InsecureSkipTLSVerify: true},
	}))
	require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Cluster:  &api.Cluster{Server: statelessUpstream.URL, InsecureSkipTLSVerify: true},
		Internal: true,
	}, statelessContextKey("temp-cluster", "stateless-user"), time.Hour))

	authCache := k8cache.NewClientsetCache()
	m := NewMultiplexer(store, false)
	t.Cleanup(m.cleanupConnections)
	setupKubeConfigStoreWatcher(store, authCache, m)

	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })
	messages := pumpMultiplexerFrames(t, client.conn)

	tempReq := Message{
		ClusterID: "temp-cluster", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}
	keptReq := Message{
		ClusterID: "kept-cluster", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}
	statelessReq := Message{
		ClusterID: "temp-cluster", UserID: "stateless-user", Path: "/api/v1/pods", Query: "watch=1",
	}
	completedReq := Message{
		ClusterID: "temp-cluster", UserID: "desktop-user", Path: "/api/v1/pods/p/log", Query: "tailLines=10",
	}

	tempConn, err := m.getOrCreateConnection(tempReq, client, nil)
	require.NoError(t, err)

	keptConn, err := m.getOrCreateConnection(keptReq, client, nil)
	require.NoError(t, err)

	statelessConn, err := m.getOrCreateConnection(statelessReq, client, nil)
	require.NoError(t, err)

	completedConn, err := m.getOrCreateConnection(completedReq, client, nil)
	require.NoError(t, err)
	m.finishClusterReader(completedConn)

	tempKey := m.createConnectionKey(tempReq.ClusterID, tempReq.Path, tempReq.UserID, client, tempReq.Query)
	keptKey := m.createConnectionKey(keptReq.ClusterID, keptReq.Path, keptReq.UserID, client, keptReq.Query)
	statelessKey := m.createConnectionKey(
		statelessReq.ClusterID, statelessReq.Path, statelessReq.UserID, client, statelessReq.Query,
	)
	completedKey := m.createConnectionKey(
		completedReq.ClusterID, completedReq.Path, completedReq.UserID, client, completedReq.Query,
	)

	m.mutex.RLock()
	_, hasCompleted := m.completed[client][completedKey]
	m.mutex.RUnlock()
	require.True(t, hasCompleted, "completed finite subscription should be indexed before removal")

	// Ordinary updates to an active stored context must preserve its subscription.
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "kept-cluster",
		Cluster: &api.Cluster{Server: keptUpstream.URL, InsecureSkipTLSVerify: true},
	}))
	time.Sleep(700 * time.Millisecond)
	require.False(t, keptConn.IsClosed())
	require.NoError(t, m.writeMessageToCluster(keptConn, []byte("kept-after-update")))
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "DATA" && frame.ClusterID == "kept-cluster" && frame.Data == "kept-after-update"
	})

	require.NoError(t, store.RemoveContext("temp-cluster"))

	require.Eventually(t, func() bool {
		m.mutex.RLock()
		defer m.mutex.RUnlock()

		_, hasTemp := m.connections[tempKey]
		_, hasCompletedConn := m.connections[completedKey]
		_, hasCompletedEntry := m.completed[client][completedKey]

		return !hasTemp && !hasCompletedConn && !hasCompletedEntry && tempConn.IsClosed()
	}, 3*time.Second, 20*time.Millisecond, "removed stored context subscriptions should be cleaned up")

	awaitMultiplexerSignal(t, tempConn.Done, "removed context Done channel did not close")
	awaitMultiplexerSignal(t, tempClosed, "removed context upstream stream did not close")
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "STATUS" &&
			frame.ClusterID == "temp-cluster" &&
			frame.UserID == "desktop-user" &&
			frame.Query == "watch=1" &&
			strings.Contains(frame.Data, `"state":"closed"`)
	})

	require.EqualValues(t, 2, tempDials.Load(), "removed context must not trigger reconnect dials")

	m.mutex.RLock()
	_, hasKept := m.connections[keptKey]
	_, hasStateless := m.connections[statelessKey]
	m.mutex.RUnlock()
	require.True(t, hasKept, "other active stored context subscription must remain registered")
	require.True(t, hasStateless, "stateless subscription must remain registered")
	require.False(t, keptConn.IsClosed())
	require.False(t, statelessConn.IsClosed())

	require.NoError(t, m.writeMessageToCluster(keptConn, []byte("kept-still-open")))
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "DATA" && frame.ClusterID == "kept-cluster" && frame.Data == "kept-still-open"
	})

	require.NoError(t, m.writeMessageToCluster(statelessConn, []byte("stateless-still-open")))
	awaitMultiplexerFrame(t, messages, func(frame Message) bool {
		return frame.Type == "DATA" &&
			frame.ClusterID == "temp-cluster" &&
			frame.UserID == "stateless-user" &&
			frame.Data == "stateless-still-open"
	})
}

func TestMultiplexerContextRemovalCancelsInFlightDial(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		http.Error(w, "blocked dial released", http.StatusServiceUnavailable)
	}))
	t.Cleanup(upstream.Close)
	t.Cleanup(unblock)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "temp-cluster",
		Cluster: &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
	}))

	authCache := k8cache.NewClientsetCache()
	m := NewMultiplexer(store, false)
	t.Cleanup(m.cleanupConnections)
	setupKubeConfigStoreWatcher(store, authCache, m)

	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	dialErr := make(chan error, 1)

	go func() {
		_, err := m.getOrCreateConnection(Message{
			ClusterID: "temp-cluster", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
		}, client, nil)
		dialErr <- err
	}()

	awaitMultiplexerSignal(t, started, "initial dial did not reach upstream server")
	require.NoError(t, store.RemoveContext("temp-cluster"))

	select {
	case err := <-dialErr:
		require.ErrorIs(t, err, errSubscriptionInactive)
	case <-time.After(3 * time.Second):
		t.Fatal("removing stored context did not cancel in-flight dial")
	}

	m.mutex.RLock()
	remainingConns := len(m.connections)
	remainingInFlight := len(m.inFlight)
	m.mutex.RUnlock()
	require.Zero(t, remainingConns)
	require.Zero(t, remainingInFlight)
}

func TestMultiplexerMonitorStopsOnRemovedStoredContextBeforeDebounce(t *testing.T) {
	upstream := createMockKubeAPIServer()
	t.Cleanup(upstream.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "temp-cluster",
		Cluster: &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	t.Cleanup(m.cleanupConnections)

	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	req := Message{
		ClusterID: "temp-cluster", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}
	conn, err := m.getOrCreateConnection(req, client, nil)
	require.NoError(t, err)

	// Force the next heartbeat tick to attempt a reconnect against the removed context.
	require.NoError(t, conn.WSConn.Close())
	require.NoError(t, store.RemoveContext("temp-cluster"))

	ticks := make(chan time.Time)
	done := make(chan struct{})

	go func() {
		m.monitorConnectionWithHeartbeat(conn, ticks)
		close(done)
	}()

	sendMultiplexerTick(t, ticks)
	awaitMultiplexerSignal(t, done, "monitor did not stop after stored context lookup returned not found")
	require.True(t, conn.IsClosed())

	m.mutex.RLock()
	remaining := len(m.connections)
	m.mutex.RUnlock()
	require.Zero(t, remaining)
}

func TestMultiplexerCleanupRevalidatesConcurrentlyAddedContext(t *testing.T) {
	upstream := createMockKubeAPIServer()
	t.Cleanup(upstream.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "added-cluster",
		Cluster: &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	t.Cleanup(m.cleanupConnections)

	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	activeReq := Message{
		ClusterID: "added-cluster", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}
	activeConn, err := m.getOrCreateConnection(activeReq, client, nil)
	require.NoError(t, err)

	completedReq := Message{
		ClusterID: "added-cluster", UserID: "desktop-user", Path: "/api/v1/services", Query: "watch=1",
	}
	completedConn, err := m.getOrCreateConnection(completedReq, client, nil)
	require.NoError(t, err)

	activeKey := m.createConnectionKey(
		activeReq.ClusterID, activeReq.Path, activeReq.UserID, client, activeReq.Query,
	)
	completedKey := m.createConnectionKey(
		completedReq.ClusterID, completedReq.Path, completedReq.UserID, client, completedReq.Query,
	)
	m.finishClusterReader(completedConn)

	// Simulate a stale watcher snapshot that predates adding "added-cluster".
	m.cleanupRemovedContexts(map[string]struct{}{})

	m.mutex.RLock()
	_, stillActive := m.connections[activeKey]
	_, stillCompleted := m.completed[client][completedKey]
	m.mutex.RUnlock()
	require.True(t, stillActive, "live context subscription must not be removed by stale snapshot")
	require.True(t, stillCompleted, "completed entry for live context must be retained")
	require.False(t, activeConn.IsClosed())
}

func TestMultiplexerCleanupClosesAllTransportsBeforeWritingStatus(t *testing.T) {
	firstClosed := make(chan struct{}, 1)
	secondClosed := make(chan struct{}, 1)

	var dials atomic.Int32

	firstUpstream := newClosingWatchServer(t, firstClosed, &dials)
	secondUpstream := newClosingWatchServer(t, secondClosed, &dials)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "cluster-one",
		Cluster: &api.Cluster{Server: firstUpstream.URL, InsecureSkipTLSVerify: true},
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "cluster-two",
		Cluster: &api.Cluster{Server: secondUpstream.URL, InsecureSkipTLSVerify: true},
	}))

	m := NewMultiplexer(store, false)
	t.Cleanup(m.cleanupConnections)

	client, clientServer := createTestWebSocketConnection()
	t.Cleanup(clientServer.Close)
	t.Cleanup(func() { _ = client.Close() })

	firstConn, err := m.getOrCreateConnection(Message{
		ClusterID: "cluster-one", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}, client, nil)
	require.NoError(t, err)

	secondConn, err := m.getOrCreateConnection(Message{
		ClusterID: "cluster-two", UserID: "desktop-user", Path: "/api/v1/pods", Query: "watch=1",
	}, client, nil)
	require.NoError(t, err)

	require.NoError(t, store.RemoveContext("cluster-one"))
	require.NoError(t, store.RemoveContext("cluster-two"))

	// Block status writes so the first writeStatus cannot return until released.
	client.writeMu.Lock()
	cleanupDone := make(chan struct{})

	go func() {
		m.cleanupRemovedContexts(map[string]struct{}{})
		close(cleanupDone)
	}()

	awaitMultiplexerSignal(t, firstConn.Done, "first removed context Done channel did not close")
	awaitMultiplexerSignal(t, secondConn.Done, "second removed context Done channel did not close")
	awaitMultiplexerSignal(t, firstClosed, "first removed context upstream did not close")
	awaitMultiplexerSignal(t, secondClosed, "second removed context upstream did not close")

	client.writeMu.Unlock()
	awaitMultiplexerSignal(t, cleanupDone, "cleanupRemovedContexts did not finish after writer unblocked")
}
