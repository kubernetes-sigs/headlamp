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

package portforward

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
)

// newServiceReconnectServer serves a failed pod p1 and an EndpointSlice for
// service my-svc whose ready endpoint is pod p2. It counts EndpointSlice lists,
// which only a reconnect attempt makes.
func newServiceReconnectServer(t *testing.T) (http.HandlerFunc, *atomic.Int32) {
	t.Helper()

	var sliceLists atomic.Int32

	ready := true

	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if strings.Contains(r.URL.Path, "/endpointslices") {
			sliceLists.Add(1)

			_ = json.NewEncoder(w).Encode(&discoveryv1.EndpointSliceList{
				Items: []discoveryv1.EndpointSlice{{
					Endpoints: []discoveryv1.Endpoint{{
						Conditions: discoveryv1.EndpointConditions{Ready: &ready},
						TargetRef:  &corev1.ObjectReference{Kind: "Pod", Name: "p2", Namespace: "default"},
					}},
				}},
			})

			return
		}

		_ = json.NewEncoder(w).Encode(&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodFailed},
		})
	}, &sliceLists
}

func newServicePortForward() *portForward {
	return &portForward{
		mu:               &sync.Mutex{},
		ID:               "pf-svc",
		Pod:              "p1",
		Namespace:        "default",
		Service:          "my-svc",
		ServiceNamespace: "default",
		Port:             "18080",
		TargetPort:       "80",
		cacheKey:         "c1",
		Status:           RUNNING,
		closeChan:        make(chan struct{}),
		userStop:         new(userStopState),
	}
}

// A stop or delete request sent while a service port forward shows
// Reconnecting must end the reconnect, not be undone by it.
func TestStopOrDeleteWhileReconnecting(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop bool
	}{
		{name: "stop", stop: true},
		{name: "delete", stop: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler, sliceLists := newServiceReconnectServer(t)
			cs := newMockPodClientset(t, handler)
			c := cache.New[interface{}]()
			pf := newServicePortForward()
			portforwardstore(c, *pf)

			done := make(chan bool, 1)

			go func() {
				done <- handlePodCheck(cs, c, pf, map[string]string{"id": pf.ID})
			}()

			// Wait until the stored entry shows Reconnecting, as the UI sees it.
			require.Eventually(t, func() bool {
				stored, err := getPortForwardByID(c, "c1", pf.ID)
				return err == nil && stored.Status == RECONNECTING
			}, 5*time.Second, 5*time.Millisecond)

			require.NoError(t, stopOrDeletePortForward(c, "c1", pf.ID, tc.stop))

			// The first reconnect attempt waits 5 seconds; the request must
			// end the wait instead of letting the attempt run.
			select {
			case res := <-done:
				assert.True(t, res)
			case <-time.After(2 * time.Second):
				t.Fatal("the reconnect did not stop on the request")
			}

			assert.Zero(t, sliceLists.Load(), "no reconnect attempt after the request")

			stored, err := getPortForwardByID(c, "c1", pf.ID)
			if tc.stop {
				require.NoError(t, err)
				assert.Equal(t, STOPPED, stored.Status)
			} else {
				assert.ErrorIs(t, err, cache.ErrNotFound, "a deleted port forward must not come back")
			}
		})
	}
}

// A stop request that arrives while tryReconnectOnce prepares the new
// forwarder must stop it before it starts.
func TestTryReconnectOnceAfterStopRequest(t *testing.T) {
	handler, _ := newServiceReconnectServer(t)
	cs := newMockPodClientset(t, handler)
	c := cache.New[interface{}]()

	pf := newServicePortForward()
	pf.Status = RECONNECTING
	pf.rConf = &rest.Config{Host: "http://127.0.0.1:1"}
	pf.userStop.Store(userStopStopped)

	ok, abort := tryReconnectOnce(cs, c, pf, map[string]string{"id": pf.ID})
	assert.False(t, ok)
	assert.True(t, abort)

	pf.mu.Lock()
	stopChan := pf.closeChan
	pf.mu.Unlock()

	select {
	case <-stopChan:
	default:
		t.Fatal("the new forwarder's stop channel must be closed")
	}

	stored, err := getPortForwardByID(c, "c1", pf.ID)
	require.NoError(t, err)
	assert.Equal(t, STOPPED, stored.Status)
}

// pauseFirstStoreWrite makes the first store write close paused and then wait
// until resume is closed.
func pauseFirstStoreWrite(t *testing.T) (paused, resume chan struct{}) {
	t.Helper()

	paused = make(chan struct{})
	resume = make(chan struct{})

	var once sync.Once

	beforeStoreWrite = func() {
		once.Do(func() {
			close(paused)
			<-resume
		})
	}

	t.Cleanup(func() { beforeStoreWrite = nil })

	return paused, resume
}

// A store that checked the stop request before a stop or delete must not write
// its stale snapshot after that request has stored or removed the entry.
func TestStoreDoesNotUndoStopOrDelete(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop bool
	}{
		{name: "stop", stop: true},
		{name: "delete", stop: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := cache.New[interface{}]()
			pf := newServicePortForward()
			portforwardstore(c, *pf)

			paused, resume := pauseFirstStoreWrite(t)

			reconnecting := *pf
			reconnecting.Status = RECONNECTING

			stored := make(chan struct{})

			go func() {
				portforwardstore(c, reconnecting)
				close(stored)
			}()

			<-paused

			stopped := make(chan error, 1)

			go func() {
				stopped <- stopOrDeletePortForward(c, "c1", pf.ID, tc.stop)
			}()

			// The request has to wait for the paused store to finish.
			select {
			case err := <-stopped:
				t.Fatalf("the request finished while a store was paused: %v", err)
			case <-time.After(100 * time.Millisecond):
			}

			close(resume)
			<-stored
			require.NoError(t, <-stopped)

			got, err := getPortForwardByID(c, "c1", pf.ID)
			if tc.stop {
				require.NoError(t, err)
				assert.Equal(t, STOPPED, got.Status)
			} else {
				assert.ErrorIs(t, err, cache.ErrNotFound, "a deleted port forward must not come back")
			}
		})
	}
}
