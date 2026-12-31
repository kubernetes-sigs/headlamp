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

package plugins

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

const (
	// ReloadProtocol is the WebSocket subprotocol of the plugin reload endpoint.
	ReloadProtocol = "plugin-reload.headlamp.dev"

	// ReloadDelay is how long plugin files must stay unchanged before pages are
	// told to reload, so that they do not load a half-written build.
	ReloadDelay = 500 * time.Millisecond

	reloadMessage      = "reload"
	reloadWriteTimeout = 5 * time.Second
	reloadReadLimit    = 512
)

// ReloadNotifier tells connected pages to reload when plugins change. It covers
// pages that make no cluster requests, which HandlePluginReload cannot reach.
type ReloadNotifier struct {
	cache cache.Cache[interface{}]
	delay time.Duration

	mu    sync.Mutex
	timer *time.Timer
	// scheduled identifies the latest timer, so that send ignores replaced ones.
	scheduled int
	// changed is whether plugins changed since the last send.
	changed bool
	// version counts plugin changes. A page that reconnects compares it with the
	// one it saw before, to notice a change it missed.
	version int
	pages   map[chan struct{}]struct{}
}

// NewReloadNotifier returns a notifier that waits for delay without plugin
// changes before it tells pages to reload.
func NewReloadNotifier(cache cache.Cache[interface{}], delay time.Duration) *ReloadNotifier {
	return &ReloadNotifier{cache: cache, delay: delay, pages: make(map[chan struct{}]struct{})}
}

// Notify schedules a reload after a plugin change. Calling it again before the
// delay ends restarts the delay.
func (n *ReloadNotifier) Notify() {
	n.mu.Lock()
	defer n.mu.Unlock()

	n.changed = true
	n.schedule()
}

// schedule restarts the delay before send. The caller must hold mu.
func (n *ReloadNotifier) schedule() {
	if n.timer != nil {
		n.timer.Stop()
	}

	n.scheduled++
	scheduled := n.scheduled
	n.timer = time.AfterFunc(n.delay, func() { n.send(scheduled) })
}

// send tells all connected pages to reload. Without pages it leaves the refresh
// key set, for the next cluster request or the next page that connects.
func (n *ReloadNotifier) send(scheduled int) {
	n.mu.Lock()
	defer n.mu.Unlock()

	// Stopping a timer does not stop a send that already waits for the lock.
	if scheduled != n.scheduled {
		return
	}

	changed := n.changed
	n.changed = false

	if changed {
		n.version++
	}

	if len(n.pages) == 0 {
		return
	}

	// A cluster response may have taken the refresh before these pages connected.
	if !takeRefresh(n.cache) && !changed {
		return
	}

	for page := range n.pages {
		select {
		case page <- struct{}{}:
		default:
		}
	}
}

// HandleReload adds the reload header to a cluster response, for when no page is
// connected. Connected pages all hear from send instead. The header clears the
// refresh key, so one page's request would keep the others from being told.
func (n *ReloadNotifier) HandleReload(w http.ResponseWriter) {
	n.mu.Lock()
	defer n.mu.Unlock()

	if len(n.pages) == 0 {
		HandlePluginReload(n.cache, w)
	}
}

// takeRefresh reports whether a refresh is pending and clears it, so that
// HandlePluginReload does not reload the same page again.
func takeRefresh(c cache.Cache[interface{}]) bool {
	value, err := c.Get(context.Background(), PluginRefreshKey)
	if err != nil {
		return false
	}

	if pending, ok := value.(bool); !ok || !pending {
		return false
	}

	if err := c.Set(context.Background(), PluginRefreshKey, false); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginRefreshKey},
			err, "clearing plugin refresh key")
	}

	return true
}

// addPage registers a page and returns its channel and the current version.
func (n *ReloadNotifier) addPage() (chan struct{}, int) {
	page := make(chan struct{}, 1)

	n.mu.Lock()
	defer n.mu.Unlock()

	n.pages[page] = struct{}{}

	// Plugins may have changed while no page was connected.
	n.schedule()

	return page, n.version
}

func (n *ReloadNotifier) removePage(page chan struct{}) {
	n.mu.Lock()
	defer n.mu.Unlock()

	delete(n.pages, page)
}

func writeReloadMessage(conn *websocket.Conn, message string) error {
	if err := conn.SetWriteDeadline(time.Now().Add(reloadWriteTimeout)); err != nil {
		return err
	}

	return conn.WriteMessage(websocket.TextMessage, []byte(message))
}

// Handler returns the WebSocket endpoint that pages connect to.
func (n *ReloadNotifier) Handler(checkOrigin func(*http.Request) bool) http.Handler {
	upgrader := websocket.Upgrader{Subprotocols: []string{ReloadProtocol}, CheckOrigin: checkOrigin}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "upgrading plugin reload connection")

			return
		}

		defer func() { _ = conn.Close() }()

		page, version := n.addPage()
		defer n.removePage(page)

		if err := writeReloadMessage(conn, strconv.Itoa(version)); err != nil {
			return
		}

		closed := make(chan struct{})

		// Pages send nothing. Reading is how a closed connection is noticed.
		go func() {
			defer close(closed)

			conn.SetReadLimit(reloadReadLimit)

			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()

		for {
			select {
			case <-closed:
				return
			case <-page:
				if err := writeReloadMessage(conn, reloadMessage); err != nil {
					return
				}
			}
		}
	})
}
