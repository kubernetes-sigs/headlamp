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

package portforward

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"
)

const lostConnectionCluster = "lost-connection"

// forwardingAPIServer is an API server whose pod keeps running, and whose
// port-forward connections the test can drop.
type forwardingAPIServer struct {
	*httptest.Server

	mu          sync.Mutex
	connections []httpstream.Connection
	opened      int
	nextSuffix  string
	next        http.HandlerFunc
}

// onNext makes handle serve the next request whose path ends in suffix.
func (s *forwardingAPIServer) onNext(suffix string, handle http.HandlerFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.nextSuffix, s.next = suffix, handle
}

func (s *forwardingAPIServer) takeNext(path string) http.HandlerFunc {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.next == nil || !strings.HasSuffix(path, s.nextSuffix) {
		return nil
	}

	handle := s.next
	s.next = nil

	return handle
}

func newForwardingAPIServer(t *testing.T) *forwardingAPIServer {
	t.Helper()

	server := &forwardingAPIServer{}
	server.Server = httptest.NewServer(http.HandlerFunc(server.serve))

	t.Cleanup(func() {
		server.drop()
		server.Close()
	})

	return server
}

func (s *forwardingAPIServer) serve(w http.ResponseWriter, r *http.Request) {
	if handle := s.takeNext(r.URL.Path); handle != nil {
		handle(w, r)

		return
	}

	switch {
	case strings.HasSuffix(r.URL.Path, "/portforward"):
		s.forward(w, r)
	case strings.Contains(r.URL.Path, "selfsubjectaccessreviews"):
		writeJSON(w, http.StatusCreated, &authv1.SelfSubjectAccessReview{
			TypeMeta: metav1.TypeMeta{APIVersion: "authorization.k8s.io/v1", Kind: "SelfSubjectAccessReview"},
			Status:   authv1.SubjectAccessReviewStatus{Allowed: true},
		})
	case strings.HasSuffix(r.URL.Path, "/endpointslices"):
		writeJSON(w, http.StatusOK, &discoveryv1.EndpointSliceList{
			TypeMeta: metav1.TypeMeta{APIVersion: "discovery.k8s.io/v1", Kind: "EndpointSliceList"},
			Items: []discoveryv1.EndpointSlice{{
				Endpoints: []discoveryv1.Endpoint{{
					TargetRef: &corev1.ObjectReference{Kind: "Pod", Name: "web", Namespace: "default"},
				}},
			}},
		})
	default:
		writeJSON(w, http.StatusOK, &corev1.Pod{
			TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		})
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *forwardingAPIServer) forward(w http.ResponseWriter, r *http.Request) {
	if _, err := httpstream.Handshake(r, w, []string{"portforward.k8s.io"}); err != nil {
		return
	}

	connection := spdy.NewResponseUpgrader().UpgradeResponse(w, r,
		func(httpstream.Stream, <-chan struct{}) error { return nil })
	if connection == nil {
		return
	}

	s.mu.Lock()
	s.connections = append(s.connections, connection)
	s.opened++
	s.mu.Unlock()

	<-connection.CloseChan()
}

// drop closes the port-forward connections, leaving the API server reachable.
func (s *forwardingAPIServer) drop() {
	s.mu.Lock()
	defer s.mu.Unlock()

	for _, connection := range s.connections {
		_ = connection.Close()
	}

	s.connections = nil
}

func (s *forwardingAPIServer) openedConnections() int {
	s.mu.Lock()
	defer s.mu.Unlock()

	return s.opened
}

// requireOpened waits for the server to hold the nth connection. The client can
// be ready before that, and drop would then miss the connection.
func (s *forwardingAPIServer) requireOpened(t *testing.T, n int) {
	t.Helper()

	require.Eventually(t, func() bool { return s.openedConnections() == n },
		5*time.Second, 10*time.Millisecond, "connection %d never opened", n)
}

// startTestPortForward starts a port-forward through server and returns its
// session cache and local port. It is deleted when the test ends.
func startTestPortForward(
	t *testing.T, server *forwardingAPIServer, service string,
) (cache.Cache[interface{}], string) {
	t.Helper()

	port, err := getFreePort()
	require.NoError(t, err)

	sessions := cache.New[interface{}]()
	request := portForwardRequest{
		ID: "forward", Namespace: "default", Pod: "web", TargetPort: "80", Port: strconv.Itoa(port),
	}

	if service != "" {
		request.Service, request.ServiceNamespace = service, "default"
	}

	kContext := &kubeconfig.Context{
		Name:     lostConnectionCluster,
		Cluster:  &api.Cluster{Server: server.URL},
		AuthInfo: &api.AuthInfo{},
	}
	require.NoError(t, startPortForward(kContext, sessions, request, "",
		lostConnectionCluster, lostConnectionCluster))

	t.Cleanup(func() {
		_ = stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", false)
	})

	requireStatus(t, sessions, RUNNING, time.Second)
	server.requireOpened(t, 1)
	require.True(t, isListening(t, request.Port))

	return sessions, request.Port
}

func requireStatus(t *testing.T, sessions cache.Cache[interface{}], status string, within time.Duration) portForward {
	t.Helper()

	var current portForward

	require.Eventually(t, func() bool {
		var err error

		current, err = getPortForwardByID(sessions, lostConnectionCluster, "forward")

		return err == nil && current.Status == status
	}, within, 10*time.Millisecond, "port-forward never became %s", status)

	return current
}

// isListening reports whether the local port is taken. It binds the port rather
// than connecting to it, as client-go's forwarder races on parallel connections.
func isListening(t *testing.T, port string) bool {
	t.Helper()

	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:"+port)
	if err != nil {
		return true
	}

	require.NoError(t, listener.Close())

	return false
}

func TestLostConnectionStopsDirectPortForward(t *testing.T) {
	server := newForwardingAPIServer(t)
	sessions, port := startTestPortForward(t, server, "")

	server.drop()

	// Well within the pod check interval, which would not notice this anyway.
	stopped := requireStatus(t, sessions, STOPPED, 2*time.Second)
	assert.Contains(t, stopped.Error, "lost connection to pod")
	assert.False(t, isListening(t, port))
}

func TestLostConnectionReconnectsServicePortForward(t *testing.T) {
	server := newForwardingAPIServer(t)
	sessions, port := startTestPortForward(t, server, "web")

	server.drop()

	requireStatus(t, sessions, RECONNECTING, 2*time.Second)
	reconnected := requireStatus(t, sessions, RUNNING, 15*time.Second)
	assert.Empty(t, reconnected.Error)
	server.requireOpened(t, 2)
	assert.True(t, isListening(t, port))

	// The reconnected forwarder is watched too.
	server.drop()
	requireStatus(t, sessions, RECONNECTING, 2*time.Second)
}

func TestStopAfterReadyKeepsUserState(t *testing.T) {
	server := newForwardingAPIServer(t)
	sessions, port := startTestPortForward(t, server, "web")

	require.NoError(t, stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", true))

	require.Eventually(t, func() bool { return !isListening(t, port) }, 2*time.Second, 10*time.Millisecond)
	// Stopping ends the forwarder too, which must not be taken for a lost connection.
	assert.Never(t, func() bool {
		current, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")

		return err != nil || current.Status != STOPPED || current.Error != ""
	}, 500*time.Millisecond, 10*time.Millisecond)
}

func TestDeleteDuringAFailingPodCheckIsNotUndone(t *testing.T) {
	for name, service := range map[string]string{"direct": "", "service": "web"} {
		t.Run(name, func(t *testing.T) {
			sessions := cache.New[interface{}]()
			details := &portForward{
				mu: &sync.Mutex{}, ID: "forward", Pod: "web", Namespace: "default", Service: service,
				cacheKey: lostConnectionCluster, Status: RUNNING, closeChan: make(chan struct{}),
			}
			portforwardstore(sessions, *details)

			// The user deletes the port-forward while the pod request is in flight.
			clientset := newMockPodClientset(t, func(w http.ResponseWriter, _ *http.Request) {
				assert.NoError(t, stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", false))
				writeJSON(w, http.StatusOK, &corev1.Pod{
					TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
					Status:   corev1.PodStatus{Phase: corev1.PodFailed},
				})
			})

			assert.True(t, handlePodCheck(clientset, sessions, details, map[string]string{}))

			_, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")
			assert.ErrorIs(t, err, cache.ErrNotFound)
		})
	}
}

func TestStopOrDeleteCancelsReconnectAfterLostConnection(t *testing.T) {
	for name, isStop := range map[string]bool{"stop": true, "delete": false} {
		t.Run(name, func(t *testing.T) {
			server := newForwardingAPIServer(t)
			sessions, port := startTestPortForward(t, server, "web")

			server.drop()
			requireStatus(t, sessions, RECONNECTING, 2*time.Second)
			require.NoError(t, stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", isStop))

			// Longer than the first reconnect delay.
			assert.Never(t, func() bool {
				current, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")
				if !isStop {
					return err == nil
				}

				return err != nil || current.Status != STOPPED || current.Error != ""
			}, 6*time.Second, 50*time.Millisecond)
			assert.Equal(t, 1, server.openedConnections())
			assert.False(t, isListening(t, port))
		})
	}
}

// writeBarrierCache runs before once, between the monitor deciding to store a
// port-forward with the status at and that write reaching the cache.
type writeBarrierCache struct {
	cache.Cache[interface{}]
	once   sync.Once
	at     string
	before func()
}

func (c *writeBarrierCache) wait(value interface{}) {
	if p, ok := value.(portForward); ok && p.Status == c.at {
		c.once.Do(c.before)
	}
}

func (c *writeBarrierCache) Set(ctx context.Context, key string, value interface{}) error {
	c.wait(value)

	return c.Cache.Set(ctx, key, value)
}

func (c *writeBarrierCache) UpdateIf(
	ctx context.Context, key string, value interface{}, matches func(interface{}) bool,
) error {
	c.wait(value)

	return c.Cache.UpdateIf(ctx, key, value, matches)
}

// endBackoff does the first half of a stop or delete, closing the channel. The
// cache changes only at the barrier.
func endBackoff(t *testing.T, sessions cache.Cache[interface{}]) {
	t.Helper()

	require.Eventually(t, func() bool {
		stored, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")
		if err != nil || stored.Status != RECONNECTING {
			return false
		}

		safeCloseChan(stored.closeChan)

		return true
	}, 5*time.Second, 5*time.Millisecond)
}

func TestStopOrDeleteJustBeforeAMonitorWriteIsNotUndone(t *testing.T) {
	for name, test := range map[string]struct {
		service string
		at      string
		isStop  bool
	}{
		"direct stop":         {at: STOPPED, isStop: true},
		"direct delete":       {at: STOPPED},
		"backoff stop":        {service: "web", at: STOPPED, isStop: true},
		"backoff delete":      {service: "web", at: STOPPED},
		"reconnecting stop":   {service: "web", at: RECONNECTING, isStop: true},
		"reconnecting delete": {service: "web", at: RECONNECTING},
	} {
		t.Run(name, func(t *testing.T) {
			sessions := cache.New[interface{}]()
			details := &portForward{
				mu: &sync.Mutex{}, ID: "forward", Pod: "web", Namespace: "default", Service: test.service,
				cacheKey: lostConnectionCluster, Status: RUNNING, closeChan: make(chan struct{}),
			}
			portforwardstore(sessions, *details)

			stopped := make(chan struct{})
			stop := func() {
				defer close(stopped)

				assert.NoError(t, stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", test.isStop))
			}

			before := stop
			if test.at == RECONNECTING {
				// The monitor holds stopChanMu here, so the stop waits for it.
				before = func() { go stop() }
			}

			barrier := &writeBarrierCache{Cache: sessions, at: test.at, before: before}

			done := make(chan struct{})

			go func() {
				defer close(done)

				reconnectOrStop(nil, barrier, details, map[string]string{}, "check failed", assert.AnError)
			}()

			if test.service != "" && test.at == STOPPED {
				endBackoff(t, sessions)
			}

			requireClosed(t, done, "the port-forward was not handled")
			requireClosed(t, stopped, "the port-forward was not stopped")
			requireStoppedOrDeleted(t, sessions, test.isStop)
		})
	}
}

func requireClosed(t *testing.T, done <-chan struct{}, message string) {
	t.Helper()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal(message)
	}
}

// requireStoppedOrDeleted checks that a stop or delete was not undone.
func requireStoppedOrDeleted(t *testing.T, sessions cache.Cache[interface{}], isStop bool) {
	t.Helper()

	stored, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")
	if !isStop {
		assert.ErrorIs(t, err, cache.ErrNotFound)

		return
	}

	require.NoError(t, err)
	assert.Equal(t, STOPPED, stored.Status)
	assert.Empty(t, stored.Error)
}

// pausingReadCache runs paused once, after a port-forward has been read and
// before the reader gets it.
type pausingReadCache struct {
	cache.Cache[interface{}]
	once   sync.Once
	paused func()
}

func (c *pausingReadCache) Get(ctx context.Context, key string) (interface{}, error) {
	value, err := c.Cache.Get(ctx, key)
	c.once.Do(c.paused)

	return value, err
}

func TestStopOrDeletePausedAfterItsReadEndsTheReconnect(t *testing.T) {
	for name, isStop := range map[string]bool{"stop": true, "delete": false} {
		t.Run(name, func(t *testing.T) {
			sessions := cache.New[interface{}]()
			details := &portForward{
				mu: &sync.Mutex{}, ID: "forward", Pod: "web", Namespace: "default", Service: "web",
				cacheKey: lostConnectionCluster, Status: RUNNING, closeChan: make(chan struct{}),
			}
			portforwardstore(sessions, *details)

			done := make(chan struct{})
			paused := &pausingReadCache{Cache: sessions, paused: func() {
				go func() {
					defer close(done)

					reconnectOrStop(nil, sessions, details, map[string]string{}, "check failed", assert.AnError)
				}()

				// Time for the monitor to reach its backoff, were it not made to wait.
				time.Sleep(200 * time.Millisecond)
			}}

			require.NoError(t, stopOrDeletePortForward(paused, lostConnectionCluster, "forward", isStop))

			// A reconnect that missed the stop would still be in its first backoff.
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Error("the reconnect was not ended")
				<-done
			}

			requireStoppedOrDeleted(t, sessions, isStop)
		})
	}
}

// The reconnect is past its backoff here, looking up the pod or dialling it.
func TestStopOrDeleteDuringAReconnectIsNotUndone(t *testing.T) {
	t.Parallel()

	for name, test := range map[string]struct {
		during string
		fails  bool
		isStop bool
	}{
		"pod lookup, stop":           {during: "/endpointslices", isStop: true},
		"pod lookup, delete":         {during: "/endpointslices"},
		"failing pod lookup, stop":   {during: "/endpointslices", fails: true, isStop: true},
		"failing pod lookup, delete": {during: "/endpointslices", fails: true},
		"dial, stop":                 {during: "/portforward", isStop: true},
		"dial, delete":               {during: "/portforward"},
		"failing dial, stop":         {during: "/portforward", fails: true, isStop: true},
		"failing dial, delete":       {during: "/portforward", fails: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			server := newForwardingAPIServer(t)
			sessions, port := startTestPortForward(t, server, "web")
			ended := make(chan struct{})

			// A failed websocket dial is tried again over SPDY, so that fails too.
			var fail http.HandlerFunc

			fail = func(w http.ResponseWriter, _ *http.Request) {
				if test.during == "/portforward" {
					server.onNext(test.during, fail)
				}

				http.Error(w, "unavailable", http.StatusInternalServerError)
			}

			server.onNext(test.during, func(w http.ResponseWriter, r *http.Request) {
				assert.NoError(t, stopOrDeletePortForward(sessions, lostConnectionCluster, "forward", test.isStop))
				close(ended)

				if test.fails {
					fail(w, r)

					return
				}

				server.serve(w, r)
			})
			server.drop()

			requireClosed(t, ended, "the reconnect never got that far")
			assert.Never(t, func() bool {
				current, err := getPortForwardByID(sessions, lostConnectionCluster, "forward")
				if !test.isStop {
					return err == nil
				}

				return err != nil || current.Status != STOPPED || current.Error != ""
			}, 2*time.Second, 20*time.Millisecond)
			assert.False(t, isListening(t, port))
		})
	}
}
