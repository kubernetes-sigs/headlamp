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

package plugins_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/plugins"
	"github.com/stretchr/testify/require"
)

const reloadTestDelay = 50 * time.Millisecond

// startReloadServer handles plugin events the way the server does, and returns
// the channel for sending them and the URL of the reload WebSocket.
func startReloadServer(t *testing.T) (chan<- string, string, *plugins.ReloadNotifier) {
	t.Helper()

	ch := cache.New[interface{}]()
	require.NoError(t, ch.Set(context.Background(), plugins.PluginRefreshKey, false))
	require.NoError(t, ch.Set(context.Background(), plugins.PluginCanSendRefreshKey, true))

	notifier := plugins.NewReloadNotifier(ch, reloadTestDelay)
	events := make(chan string)

	t.Cleanup(func() { close(events) })

	go plugins.HandlePluginEvents("", "", t.TempDir(), events, ch, notifier.Notify)

	server := httptest.NewServer(notifier.Handler(func(*http.Request) bool { return true }))
	t.Cleanup(server.Close)

	return events, "ws" + strings.TrimPrefix(server.URL, "http"), notifier
}

func dialReload(t *testing.T, url string) *websocket.Conn {
	t.Helper()

	conn, _ := dialReloadVersion(t, url)

	return conn
}

// dialReloadVersion connects a page and returns the version it is sent first.
func dialReloadVersion(t *testing.T, url string) (*websocket.Conn, string) {
	t.Helper()

	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())
	t.Cleanup(func() { _ = conn.Close() })

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	_, version, err := conn.ReadMessage()
	require.NoError(t, err)

	return conn, string(version)
}

func requireReload(t *testing.T, conn *websocket.Conn) {
	t.Helper()

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	_, message, err := conn.ReadMessage()
	require.NoError(t, err)
	require.Equal(t, "reload", string(message))
}

func requireNoReload(t *testing.T, conn *websocket.Conn) {
	t.Helper()

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(6*reloadTestDelay)))

	_, _, err := conn.ReadMessage()
	require.Error(t, err, "unexpected reload message")
}

func TestReloadNotifierTellsEveryPageOnce(t *testing.T) {
	events, url, notifier := startReloadServer(t)
	first, second := dialReload(t, url), dialReload(t, url)

	// A plugin build writes several files in a row.
	for range 3 {
		events <- "plugin/main.js:WRITE"
	}

	requireReload(t, first)
	requireReload(t, second)
	requireNoReload(t, first)

	// The next cluster request must not reload the page a second time.
	w := httptest.NewRecorder()
	notifier.HandleReload(w)
	require.Empty(t, w.Header().Get("X-Reload"))
}

func TestReloadNotifierWithoutPagesKeepsHeaderReload(t *testing.T) {
	events, _, notifier := startReloadServer(t)

	events <- "plugin/main.js:WRITE"

	time.Sleep(4 * reloadTestDelay)

	w := httptest.NewRecorder()
	notifier.HandleReload(w)
	require.Equal(t, "reload", w.Header().Get("X-Reload"))
}

func TestReloadNotifierTellsPageThatConnectsLate(t *testing.T) {
	events, url, _ := startReloadServer(t)

	events <- "plugin/main.js:WRITE"

	time.Sleep(4 * reloadTestDelay)

	requireReload(t, dialReload(t, url))
}

func TestReloadNotifierTellsEveryPageDespiteClusterRequests(t *testing.T) {
	events, url, notifier := startReloadServer(t)
	first, second := dialReload(t, url), dialReload(t, url)

	events <- "plugin/main.js:WRITE"

	// One page keeps making cluster requests while the reload is pending.
	for deadline := time.Now().Add(3 * reloadTestDelay); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		w := httptest.NewRecorder()
		notifier.HandleReload(w)
		require.Empty(t, w.Header().Get("X-Reload"))
	}

	requireReload(t, first)
	requireReload(t, second)
	requireNoReload(t, first)
}

func TestReloadNotifierVersionShowsChangeMissedWhileDisconnected(t *testing.T) {
	events, url, _ := startReloadServer(t)
	connected := dialReload(t, url)
	disconnected, before := dialReloadVersion(t, url)

	require.NoError(t, disconnected.Close())

	events <- "plugin/main.js:WRITE"

	requireReload(t, connected)

	_, after := dialReloadVersion(t, url)
	require.Equal(t, "0", before)
	require.Equal(t, "1", after)

	// Connecting is not a plugin change.
	time.Sleep(4 * reloadTestDelay)

	_, again := dialReloadVersion(t, url)
	require.Equal(t, after, again)
}
