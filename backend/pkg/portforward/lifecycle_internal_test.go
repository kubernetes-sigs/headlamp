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
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/iotest"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/net/http2"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newMockPodClientset(t *testing.T, handler http.HandlerFunc) *kubernetes.Clientset {
	t.Helper()

	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	require.NoError(t, err)

	return cs
}

func TestHandlePodCheckStates(t *testing.T) {
	t.Run("running pod returns false", func(t *testing.T) {
		cs := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
				Status:     corev1.PodStatus{Phase: corev1.PodRunning},
			})
		})

		pf := &portForward{mu: &sync.Mutex{}, ID: "pf1", Pod: "p1", Namespace: "default", closeChan: make(chan struct{})}
		assert.False(t, handlePodCheck(cs, cache.New[interface{}](), pf, map[string]string{"id": "pf1"}))
	})

	t.Run("ECONNREFUSED continues monitoring", func(t *testing.T) {
		cs, err := kubernetes.NewForConfig(&rest.Config{
			Host:      "http://127.0.0.1:1",
			Transport: roundTripperFunc(func(*http.Request) (*http.Response, error) { return nil, syscall.ECONNREFUSED }),
		})
		require.NoError(t, err)

		pf := &portForward{mu: &sync.Mutex{}, ID: "pf1", Pod: "p1", Namespace: "default", closeChan: make(chan struct{})}
		assert.False(t, handlePodCheck(cs, cache.New[interface{}](), pf, map[string]string{"id": "pf1"}))
	})
}

func TestIsTransientPodCheckError(t *testing.T) {
	pods := schema.GroupResource{Resource: "pods"}
	for _, tc := range []struct {
		name      string
		err       error
		transient bool
	}{
		{name: "connection refused", err: syscall.ECONNREFUSED, transient: true},
		{name: "connection reset", err: syscall.ECONNRESET, transient: true},
		{name: "deadline exceeded", err: context.DeadlineExceeded, transient: true},
		{name: "unexpected EOF", err: io.ErrUnexpectedEOF, transient: true},
		{name: "wrapped EOF", err: fmt.Errorf("reading pod status: %w", io.EOF), transient: true},
		{
			name: "wrapped HTTP/2 protocol error",
			err:  fmt.Errorf("reading pod status: %w", http2.StreamError{Code: http2.ErrCodeProtocol}),
		},
		{name: "canceled context", err: context.Canceled},
		{name: "not found", err: apierrors.NewNotFound(pods, "p1")},
		{name: "unauthorized", err: apierrors.NewUnauthorized("invalid token")},
		{name: "forbidden", err: apierrors.NewForbidden(pods, "p1", errors.New("access denied"))},
		{name: "terminated", err: errors.New("pod is terminating")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The HTTP client wraps transport failures in a URL error.
			err := &url.Error{Op: "Get", URL: "https://example.test/api/v1/pods/p1", Err: tc.err}
			assert.Equal(t, tc.transient, isTransientPodCheckError(err))
		})
	}
}

func TestHandlePodCheckTransientAPIFailures(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		service string
	}{
		{name: "service unavailable", status: http.StatusServiceUnavailable},
		{name: "service backed", status: http.StatusServiceUnavailable, service: "my-svc"},
		{name: "internal error", status: http.StatusInternalServerError},
		{name: "too many requests", status: http.StatusTooManyRequests},
		{name: "bad gateway", status: http.StatusBadGateway},
		{name: "gateway timeout", status: http.StatusGatewayTimeout},
		{name: "request timeout", status: http.StatusRequestTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var requests atomic.Int32

			cs := newMockPodClientset(t, func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")

				if requests.Add(1) == 2 {
					w.WriteHeader(tc.status)
					_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","code":%d}`, tc.status)

					return
				}

				_ = json.NewEncoder(w).Encode(&corev1.Pod{
					ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
					Status:     corev1.PodStatus{Phase: corev1.PodRunning},
				})
			})
			stop := make(chan struct{})
			pf := &portForward{
				mu: &sync.Mutex{}, ID: "pf1", Pod: "p1", Namespace: "default",
				Service: tc.service, cacheKey: "c1", Status: RUNNING, closeChan: stop,
			}
			c := cache.New[interface{}]()

			t.Cleanup(func() { require.NoError(t, c.Close()) })
			portforwardstore(c, *pf)

			for i := 0; i < 3; i++ {
				require.False(t, handlePodCheck(cs, c, pf, nil), "check %d must keep monitoring", i+1)
				stored, err := getPortForwardByID(c, "c1", pf.ID)
				require.NoError(t, err)
				require.Equal(t, RUNNING, stored.Status)
				require.Empty(t, stored.Error)
				require.Equal(t, stop, pf.closeChan)

				select {
				case <-stop:
					t.Fatal("transient lookup failure closed an active port-forward")
				default:
				}
			}

			require.EqualValues(t, 3, requests.Load())
		})
	}
}

func TestHandlePodCheckTransientResponseBodyFailures(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{name: "truncated response", err: io.ErrUnexpectedEOF},
		{name: "HTTP/2 stream reset", err: http2.StreamError{Code: http2.ErrCodeInternal}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const runningPod = `{"kind":"Pod","apiVersion":"v1","status":{"phase":"Running"}}`

			var requests int

			cs, err := kubernetes.NewForConfig(&rest.Config{
				Host: "http://example.test",
				Transport: roundTripperFunc(func(*http.Request) (*http.Response, error) {
					var body io.Reader = strings.NewReader(runningPod)

					requests++
					if requests == 1 {
						// Return headers normally and fail only when client-go reads the body.
						body = iotest.ErrReader(tc.err)
					}

					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(body),
					}, nil
				}),
			})
			require.NoError(t, err)

			stop := make(chan struct{})
			pf := &portForward{
				mu: &sync.Mutex{}, ID: "pf1", Pod: "p1", Namespace: "default",
				cacheKey: "c1", Status: RUNNING, closeChan: stop,
			}
			c := cache.New[interface{}]()

			t.Cleanup(func() { require.NoError(t, c.Close()) })
			portforwardstore(c, *pf)

			for i := 0; i < 2; i++ {
				require.False(t, handlePodCheck(cs, c, pf, nil), "check %d must keep monitoring", i+1)
			}

			stored, err := getPortForwardByID(c, "c1", pf.ID)
			require.NoError(t, err)
			require.Equal(t, RUNNING, stored.Status)
			require.Empty(t, stored.Error)
			require.Equal(t, stop, pf.closeChan)
			require.Equal(t, 2, requests)

			select {
			case <-stop:
				t.Fatal("response-body error closed an active port-forward")
			default:
			}
		})
	}
}

func TestHandlePodCheckStopAndReconnect(t *testing.T) {
	t.Run("terminating pod without service stops port-forward", func(t *testing.T) {
		now := metav1.Now()
		cs := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default", DeletionTimestamp: &now},
				Status:     corev1.PodStatus{Phase: corev1.PodRunning},
			})
		})

		pf := &portForward{
			mu:        &sync.Mutex{},
			ID:        "pf1",
			Pod:       "p1",
			Namespace: "default",
			cacheKey:  "c1",
			closeChan: make(chan struct{}),
		}
		c := cache.New[interface{}]()
		assert.True(t, handlePodCheck(cs, c, pf, map[string]string{"id": "pf1"}))
		assert.Equal(t, STOPPED, pf.Status)
		assert.Contains(t, pf.Error, "pod is terminating")
	})
}

func TestHandlePodCheckServiceReconnect(t *testing.T) {
	t.Run("non-running pod with service attempts reconnect and stops on user cancel", func(t *testing.T) {
		cs := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
				Status:     corev1.PodStatus{Phase: corev1.PodFailed},
			})
		})

		pf := &portForward{
			mu:               &sync.Mutex{},
			ID:               "pf-svc",
			Pod:              "p1",
			Namespace:        "default",
			Service:          "my-svc",
			ServiceNamespace: "default",
			cacheKey:         "c1",
			closeChan:        make(chan struct{}),
		}

		origCh := pf.closeChan
		c := cache.New[interface{}]()
		done := make(chan bool, 1)

		go func() {
			done <- handlePodCheck(cs, c, pf, map[string]string{"id": "pf-svc"})
		}()

		require.Eventually(t, func() bool {
			pf.mu.Lock()
			status := pf.Status
			ch := pf.closeChan
			pf.mu.Unlock()

			if status == RECONNECTING && ch != origCh {
				safeCloseChan(ch)
				return true
			}

			return false
		}, 5*time.Second, 5*time.Millisecond)

		select {
		case res := <-done:
			assert.True(t, res)
		case <-time.After(5 * time.Second):
			t.Fatal("handlePodCheck did not finish in time")
		}

		pf.mu.Lock()
		assert.Equal(t, STOPPED, pf.Status)
		pf.mu.Unlock()
	})
}

func TestMonitorPodAndManagePortForwardCloseChan(t *testing.T) {
	cs := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	pf := &portForward{
		mu:        &sync.Mutex{},
		ID:        "pf-close",
		Pod:       "p1",
		Namespace: "default",
		closeChan: make(chan struct{}),
	}

	done := make(chan struct{})

	go func() {
		monitorPodAndManagePortForward(cs, cache.New[interface{}](), pf)
		close(done)
	}()

	close(pf.closeChan)
	<-done
}

func TestStopAndGetPortForwardsHandlers(t *testing.T) {
	c := cache.New[interface{}]()

	t.Run("StopOrDeletePortForward validation and not found", func(t *testing.T) {
		reqBad := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/", bytes.NewBufferString("{bad"))
		recBad := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recBad, reqBad)
		assert.Equal(t, http.StatusBadRequest, recBad.Code)

		reqEmpty := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/", bytes.NewBufferString(`{}`))
		recEmpty := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recEmpty, reqEmpty)
		assert.Equal(t, http.StatusBadRequest, recEmpty.Code)

		reqMissing := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodDelete,
			"/",
			bytes.NewBufferString(`{"id":"missing-id","stopOrDelete":true}`),
		)
		recMissing := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recMissing, reqMissing)
		assert.Equal(t, http.StatusNotFound, recMissing.Code)
	})

	t.Run("GetPortForwards missing cluster returns 400", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward/list", nil)
		rec := httptest.NewRecorder()
		GetPortForwards(c, "ctx1", rec, req)
		assert.Equal(t, http.StatusBadRequest, rec.Code)
	})

	t.Run("GetPortForwardByID error paths", func(t *testing.T) {
		reqNoCluster := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward", nil)
		recNoCluster := httptest.NewRecorder()
		GetPortForwardByID(c, "ctx1", recNoCluster, reqNoCluster)
		assert.Equal(t, http.StatusBadRequest, recNoCluster.Code)

		reqNoID := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward", nil),
			map[string]string{"clusterName": "c1"},
		)
		recNoID := httptest.NewRecorder()
		GetPortForwardByID(c, "ctx1", recNoID, reqNoID)
		assert.Equal(t, http.StatusBadRequest, recNoID.Code)

		reqNotFound := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?id=missing", nil),
			map[string]string{"clusterName": "c1"},
		)
		recNotFound := httptest.NewRecorder()
		GetPortForwardByID(c, "ctx1", recNotFound, reqNotFound)
		assert.Equal(t, http.StatusNotFound, recNotFound.Code)
	})
}

func TestStoredPortForwardCRUD(t *testing.T) {
	c := cache.New[interface{}]()

	t.Run("GetPortForwards, GetPortForwardByID, and StopOrDeletePortForward succeed for stored entry", func(t *testing.T) {
		pf := portForward{
			ID: "pf-stored", Pod: "p1", Cluster: "c1", cacheKey: "ctx1",
			Namespace: "default", TargetPort: "80", Port: "8080", Status: RUNNING,
			closeChan: make(chan struct{}), mu: &sync.Mutex{},
		}
		portforwardstore(c, pf)

		reqList := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward/list", nil),
			map[string]string{"clusterName": "c1"},
		)
		recList := httptest.NewRecorder()
		GetPortForwards(c, "ctx1", recList, reqList)
		assert.Equal(t, http.StatusOK, recList.Code)

		reqGet := mux.SetURLVars(
			httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?id=pf-stored", nil),
			map[string]string{"clusterName": "c1"},
		)
		recGet := httptest.NewRecorder()
		GetPortForwardByID(c, "ctx1", recGet, reqGet)
		assert.Equal(t, http.StatusOK, recGet.Code)

		reqStop := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodDelete,
			"/portforward",
			bytes.NewBufferString(`{"id":"pf-stored","stopOrDelete":true}`),
		)
		recStop := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recStop, reqStop)
		assert.Equal(t, http.StatusOK, recStop.Code)
	})
}

func TestStoredPortForwardStopAndDelete(t *testing.T) {
	c := cache.New[interface{}]()

	t.Run("stopOrDelete true stops without deleting", func(t *testing.T) {
		stopChan := make(chan struct{})
		pfStop := portForward{
			ID: "pf-stop-only", Pod: "p1", Cluster: "c1", cacheKey: "ctx1",
			Namespace: "default", TargetPort: "80", Port: "8081", Status: RUNNING,
			closeChan: stopChan, mu: &sync.Mutex{},
		}
		portforwardstore(c, pfStop)

		reqStopOnly := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodDelete,
			"/portforward",
			bytes.NewBufferString(`{"id":"pf-stop-only","stopOrDelete":true}`),
		)
		recStopOnly := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recStopOnly, reqStopOnly)
		assert.Equal(t, http.StatusOK, recStopOnly.Code)

		select {
		case <-stopChan:
		default:
			t.Fatal("expected stop channel to be closed")
		}

		got, err := getPortForwardByID(c, "ctx1", "pf-stop-only")
		require.NoError(t, err)
		assert.Equal(t, STOPPED, got.Status)
	})

	t.Run("stopOrDelete false deletes entry", func(t *testing.T) {
		delChan := make(chan struct{})
		pfDel := portForward{
			ID: "pf-delete", Pod: "p1", Cluster: "c1", cacheKey: "ctx1",
			Namespace: "default", TargetPort: "80", Port: "8082", Status: RUNNING,
			closeChan: delChan, mu: &sync.Mutex{},
		}
		portforwardstore(c, pfDel)

		reqDelete := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodDelete,
			"/portforward",
			bytes.NewBufferString(`{"id":"pf-delete","stopOrDelete":false}`),
		)
		recDelete := httptest.NewRecorder()
		StopOrDeletePortForward(c, "ctx1", recDelete, reqDelete)
		assert.Equal(t, http.StatusOK, recDelete.Code)

		select {
		case <-delChan:
		default:
			t.Fatal("expected delete channel to be closed")
		}

		_, err := getPortForwardByID(c, "ctx1", "pf-delete")
		require.Error(t, err)
	})
}

func TestStoredPortForwardReconnect(t *testing.T) {
	c := cache.New[interface{}]()

	t.Run("tryReconnectOnce fails when no ready endpoints exist", func(t *testing.T) {
		cs := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"kind":"EndpointSliceList","apiVersion":"discovery.k8s.io/v1","items":[]}`))
		})
		pf := &portForward{
			mu: &sync.Mutex{}, ID: "pf-rec", Pod: "p1", Namespace: "default",
			Service: "svc1", ServiceNamespace: "default", closeChan: make(chan struct{}),
		}
		ok, abort := tryReconnectOnce(cs, c, pf, map[string]string{"id": "pf-rec"})
		assert.False(t, ok)
		assert.False(t, abort)

		csReady := newMockPodClientset(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")

			body := `{"kind":"EndpointSliceList","apiVersion":"discovery.k8s.io/v1","items":` +
				`[{"endpoints":[{"conditions":{"ready":true},"targetRef":{"kind":"Pod","name":"pod-1","namespace":"ns-1"}}]}]}`
			_, _ = w.Write([]byte(body))
		})
		podName, podNS, err := resolveServicePod(csReady, "default", "svc1")
		require.NoError(t, err)
		assert.Equal(t, "pod-1", podName)
		assert.Equal(t, "ns-1", podNS)
	})
}

func TestStartPortForwardAndRequestHandlerErrors(t *testing.T) {
	t.Run("startPortForward fails on invalid config", func(t *testing.T) {
		kCtx := &kubeconfig.Context{
			Name:        "c1",
			KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
			Cluster:     &api.Cluster{Server: ""},
		}
		err := startPortForward(kCtx, cache.New[interface{}](), portForwardRequest{
			ID:         "pf1",
			Namespace:  "default",
			Pod:        "pod1",
			Port:       "8080",
			TargetPort: "80",
		}, "", "c1", "c1")
		require.Error(t, err)
	})

	t.Run("RequestHandler missing context returns 404", func(t *testing.T) {
		store := kubeconfig.NewContextStore()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/portforward", nil)
		rec := httptest.NewRecorder()
		RequestHandler(store, cache.New[interface{}](), false, false, "missing", rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})
}

func TestStartPortForwardForOwnerErrors(t *testing.T) {
	t.Run("duplicate in-flight returns 409 and RBAC denial returns 500", func(t *testing.T) {
		k8sSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":{"allowed":false}}`))
		}))
		defer k8sSrv.Close()

		kCtx := &kubeconfig.Context{
			Name:        "c1",
			KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
			Cluster:     &api.Cluster{Server: k8sSrv.URL},
			AuthInfo:    &api.AuthInfo{Token: "tok"},
		}
		body := `{"id":"dup-id","namespace":"default","pod":"pod1","targetPort":"80"}`

		inFlightPortForwards.Store("c1\x00dup-id", struct{}{})

		recDup := httptest.NewRecorder()
		reqDup := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodPost,
			"/portforward",
			bytes.NewBufferString(body),
		)
		startPortForwardForOwner(kCtx, cache.New[interface{}](), false, "c1", "c1", recDup, reqDup)
		assert.Equal(t, http.StatusConflict, recDup.Code)
		inFlightPortForwards.Delete("c1\x00dup-id")

		recRBAC := httptest.NewRecorder()
		reqRBAC := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodPost,
			"/portforward",
			bytes.NewBufferString(body),
		)
		startPortForwardForOwner(kCtx, cache.New[interface{}](), false, "c1", "c1", recRBAC, reqRBAC)
		assert.Equal(t, http.StatusInternalServerError, recRBAC.Code)

		recUnauth := httptest.NewRecorder()
		reqUnauth := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodPost,
			"/portforward",
			bytes.NewBufferString(body),
		)
		reqUnauth.Header.Set("Authorization", "Bearer ")
		startPortForwardForOwner(kCtx, cache.New[interface{}](), false, "c1", "c1", recUnauth, reqUnauth)
		assert.Equal(t, http.StatusUnauthorized, recUnauth.Code)
	})
}

func startTestTCPListener(t *testing.T, stopChan <-chan struct{}) (string, <-chan struct{}) {
	t.Helper()

	var lc net.ListenConfig

	ln, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	listenerClosed := make(chan struct{})

	go func() {
		defer close(listenerClosed)

		<-stopChan

		_ = ln.Close()
	}()

	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}

			_ = conn.Close()
		}
	}()

	t.Cleanup(func() { _ = ln.Close() })

	return ln.Addr().String(), listenerClosed
}

func requirePortForwardPreserved(
	t *testing.T,
	sessions cache.Cache[interface{}],
	owner, id, addr string,
	stopChan <-chan struct{},
) {
	t.Helper()

	entry, err := getPortForwardByID(sessions, owner, id)
	require.NoError(t, err)
	assert.Equal(t, id, entry.ID)

	select {
	case <-stopChan:
		t.Fatalf("%s stop channel should remain open", id)
	default:
	}

	var dialer net.Dialer

	conn, err := dialer.DialContext(t.Context(), "tcp", addr)
	require.NoError(t, err)

	_ = conn.Close()
}

func TestSyncStoredContextsLifecycle(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	removedStop := make(chan struct{})
	keptStop := make(chan struct{})
	statelessStop := make(chan struct{})

	t.Cleanup(func() {
		safeCloseChan(removedStop)
		safeCloseChan(keptStop)
		safeCloseChan(statelessStop)
	})

	removedAddr, removedListenerClosed := startTestTCPListener(t, removedStop)
	keptAddr, _ := startTestTCPListener(t, keptStop)
	statelessAddr, _ := startTestTCPListener(t, statelessStop)

	for _, pf := range []portForward{
		{
			ID: "pf-removed", Cluster: "removed-cluster", cacheKey: "owner-removed",
			contextKey: "removed-cluster", storedContext: true, closeChan: removedStop, Status: RUNNING,
		},
		{
			ID: "pf-kept", Cluster: "kept-cluster", cacheKey: "owner-kept",
			contextKey: "kept-cluster", storedContext: true, closeChan: keptStop, Status: RUNNING,
		},
		{
			ID: "pf-stateless", Cluster: "stateless-cluster", cacheKey: "owner-stateless",
			contextKey: "stateless-key", storedContext: false, closeChan: statelessStop, Status: RUNNING,
		},
	} {
		portforwardstore(sessions, pf)
	}

	SyncStoredContexts(sessions, []string{"kept-cluster"})

	// Repeated cleanup must be safe and not panic or double-close.
	require.NotPanics(t, func() {
		SyncStoredContexts(sessions, []string{"kept-cluster"})
	})

	awaitSignal(t, removedStop, "expected removed stored context stop channel to close")
	awaitSignal(t, removedListenerClosed, "expected removed stored context listener to close")

	_, err := getPortForwardByID(sessions, "owner-removed", "pf-removed")
	require.ErrorIs(t, err, cache.ErrNotFound)

	var dialer net.Dialer

	_, err = dialer.DialContext(t.Context(), "tcp", removedAddr)
	require.Error(t, err, "removed context listener must stop accepting connections")

	requirePortForwardPreserved(t, sessions, "owner-kept", "pf-kept", keptAddr, keptStop)
	requirePortForwardPreserved(t, sessions, "owner-stateless", "pf-stateless", statelessAddr, statelessStop)
}

func testConcurrentRemovalBeforeReady(t *testing.T) {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	stopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:            &sync.Mutex{},
		ID:            "pf-race-before",
		Cluster:       "ephemeral",
		cacheKey:      "owner-ephemeral",
		contextKey:    "ephemeral",
		storedContext: true,
		isStoredContextActive: func(string) bool {
			return false
		},
		closeChan: stopChan,
		Status:    RUNNING,
	}

	readyChan := make(chan struct{}, 1)
	readyChan <- struct{}{}

	err := handlePortForwardReadiness(
		sessions, pfDetails, readyChan, &bytes.Buffer{},
		map[string]string{"id": pfDetails.ID}, make(chan error, 1),
	)
	require.Error(t, err)

	select {
	case <-stopChan:
	default:
		t.Fatal("expected stopChan to close when context was already removed")
	}

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-race-before")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func awaitSignal(t *testing.T, ch <-chan struct{}, msg string) {
	t.Helper()

	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal(msg)
	}
}

func testConcurrentRemovalWithSync(t *testing.T) {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var contextActive atomic.Bool
	contextActive.Store(true)

	enteredCheck, releaseCheck, stopChan := make(chan struct{}), make(chan struct{}), make(chan struct{})
	pfDetails := &portForward{
		mu: &sync.Mutex{}, ID: "pf-race-concurrent", Cluster: "ephemeral",
		cacheKey: "owner-ephemeral", contextKey: "ephemeral", storedContext: true,
		closeChan: stopChan, Status: RUNNING,
		isStoredContextActive: func(string) bool {
			close(enteredCheck)
			<-releaseCheck

			return contextActive.Load()
		},
	}

	readyChan := make(chan struct{}, 1)
	readyChan <- struct{}{}

	readinessDone := make(chan error, 1)

	go func() {
		readinessDone <- handlePortForwardReadiness(
			sessions, pfDetails, readyChan, &bytes.Buffer{},
			map[string]string{"id": pfDetails.ID}, make(chan error, 1),
		)
	}()

	awaitSignal(t, enteredCheck, "handlePortForwardSuccessIfActive did not enter active-context check")
	contextActive.Store(false)

	syncDone := make(chan struct{})

	go func() {
		SyncStoredContexts(sessions, nil)
		close(syncDone)
	}()

	close(releaseCheck)

	select {
	case err := <-readinessDone:
		require.Error(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("readiness did not complete")
	}

	awaitSignal(t, syncDone, "SyncStoredContexts did not complete")
	awaitSignal(t, stopChan, "expected stopChan to be closed")

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-race-concurrent")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func TestConcurrentPortForwardCreationAndContextRemoval(t *testing.T) {
	t.Run("removed_before_readiness_completes", testConcurrentRemovalBeforeReady)
	t.Run("removed_concurrently_with_readiness_sync", testConcurrentRemovalWithSync)
}

func TestRemovedContextSkipsErrorAndReconnectCacheWrites(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	stopChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-error-after-remove",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return false },
		closeChan:             stopChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}

	forwardErrChan := make(chan error, 1)
	forwardErrChan <- errors.New("dial failed")

	err := handlePortForwardReadiness(
		sessions, pfDetails, make(chan struct{}), &bytes.Buffer{},
		map[string]string{"id": pfDetails.ID}, forwardErrChan,
	)
	require.Error(t, err)
	awaitSignal(t, stopChan, "expected stopChan to be closed")
	awaitSignal(t, sessionStopChan, "expected sessionStopChan to be closed")
	assert.False(t, storeReconnecting(sessions, pfDetails))

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-error-after-remove")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func TestSyncStoredContextsRechecksLiveMembership(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	stopChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-live-recheck",
		Cluster:               "newly-added",
		cacheKey:              "owner-newly-added",
		contextKey:            "newly-added",
		storedContext:         true,
		isStoredContextActive: func(key string) bool { return key == "newly-added" },
		closeChan:             stopChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}
	portforwardstore(sessions, *pfDetails)

	// Pass a stale snapshot that omits "newly-added".
	SyncStoredContexts(sessions, []string{"other-cluster"})

	select {
	case <-stopChan:
		t.Fatal("expected valid forward to remain running")
	case <-sessionStopChan:
		t.Fatal("expected sessionStopChan to remain open")
	default:
	}

	got, getErr := getPortForwardByID(sessions, "owner-newly-added", "pf-live-recheck")
	require.NoError(t, getErr)
	assert.Equal(t, RUNNING, got.Status)
}

func TestSyncStoredContextsCancelsReconnectBackoff(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var active atomic.Bool
	active.Store(true)

	oldCloseChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-reconnecting",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		Service:               "web-svc",
		ServiceNamespace:      "default",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return active.Load() },
		closeChan:             oldCloseChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}

	// Simulate handlePodCheck caching RECONNECTING with oldCloseChan, closing it, and allocating a fresh closeChan.
	require.True(t, storePortForwardIfActive(sessions, pfDetails, RECONNECTING, ""))
	safeCloseChan(oldCloseChan)
	pfDetails.mu.Lock()
	pfDetails.closeChan = make(chan struct{})
	pfDetails.mu.Unlock()

	reconnectDone := make(chan bool, 1)

	go func() {
		reconnectDone <- attemptReconnect(nil, sessions, pfDetails)
	}()

	active.Store(false)
	SyncStoredContexts(sessions, nil)

	select {
	case ok := <-reconnectDone:
		assert.False(t, ok)
	case <-time.After(2 * time.Second):
		t.Fatal("attemptReconnect did not cancel promptly on context removal")
	}

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-reconnecting")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func TestCloseChanDuringReadinessDoesNotRecreateCacheAfterContextRemoval(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var active atomic.Bool
	active.Store(true)

	stopChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-pending-closechan",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return active.Load() },
		closeChan:             stopChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}
	portforwardstore(sessions, *pfDetails)

	readinessDone := make(chan error, 1)

	go func() {
		readinessDone <- handlePortForwardReadiness(
			sessions, pfDetails, make(chan struct{}), &bytes.Buffer{},
			map[string]string{"id": pfDetails.ID}, make(chan error, 1),
		)
	}()

	active.Store(false)
	SyncStoredContexts(sessions, nil)

	select {
	case err := <-readinessDone:
		require.ErrorContains(t, err, "portforward stopped before becoming ready")
	case <-time.After(2 * time.Second):
		t.Fatal("handlePortForwardReadiness did not exit after closeChan closed")
	}

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-pending-closechan")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func TestCanceledSessionDoesNotRestoreRunningAfterContextReadded(t *testing.T) {
	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var active atomic.Bool
	active.Store(true)

	stopChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pfDetails := &portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-readded-race",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		Service:               "web-svc",
		ServiceNamespace:      "default",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return active.Load() },
		closeChan:             stopChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}

	require.True(t, storePortForwardIfActive(sessions, pfDetails, RECONNECTING, ""))

	// Context is removed and then immediately re-added under the same name.
	active.Store(false)
	SyncStoredContexts(sessions, nil)
	active.Store(true)

	// Reconnect attempt cannot swap in a new forwarder once sessionStopChan is closed.
	swappedStopChan := make(chan struct{})
	assert.False(t, swapReconnectTarget(pfDetails, swappedStopChan, "new-pod", "default"))
	awaitSignal(t, swappedStopChan, "expected swappedStopChan to close for canceled session")

	// Even if readiness runs with a fresh closeChan, the canceled session cannot restore RUNNING.
	readinessStopChan := make(chan struct{})

	pfDetails.mu.Lock()
	pfDetails.closeChan = readinessStopChan
	pfDetails.mu.Unlock()

	readyChan := make(chan struct{}, 1)
	readyChan <- struct{}{}

	err := handlePortForwardReadiness(
		sessions, pfDetails, readyChan, &bytes.Buffer{},
		map[string]string{"id": pfDetails.ID}, make(chan error, 1),
	)
	require.Error(t, err)
	awaitSignal(t, readinessStopChan, "expected readinessStopChan to close for canceled session")

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-readded-race")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func testStopCleanupFirst(t *testing.T) {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var active atomic.Bool
	active.Store(true)

	pf := portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-stop-after-cleanup",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return active.Load() },
		closeChan:             make(chan struct{}),
		sessionStopChan:       make(chan struct{}),
		Status:                RUNNING,
	}
	portforwardstore(sessions, pf)

	active.Store(false)
	SyncStoredContexts(sessions, nil)

	err := stopOrDeletePortForward(sessions, "owner-ephemeral", "pf-stop-after-cleanup", true)
	require.Error(t, err)

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-stop-after-cleanup")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func testStopFirstAfterRemoval(t *testing.T) {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	var active atomic.Bool
	active.Store(true)

	stopChan := make(chan struct{})
	sessionStopChan := make(chan struct{})
	pf := portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-stop-before-cleanup",
		Cluster:               "ephemeral",
		cacheKey:              "owner-ephemeral",
		contextKey:            "ephemeral",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return active.Load() },
		closeChan:             stopChan,
		sessionStopChan:       sessionStopChan,
		Status:                RUNNING,
	}
	portforwardstore(sessions, pf)

	active.Store(false)

	require.NoError(t, stopOrDeletePortForward(sessions, "owner-ephemeral", "pf-stop-before-cleanup", true))
	awaitSignal(t, stopChan, "expected stopChan to close")
	awaitSignal(t, sessionStopChan, "expected sessionStopChan to close")

	_, getErr := getPortForwardByID(sessions, "owner-ephemeral", "pf-stop-before-cleanup")
	require.ErrorIs(t, getErr, cache.ErrNotFound)
}

func testActiveStoredAndStatelessStop(t *testing.T) {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	storedPF := portForward{
		mu:                    &sync.Mutex{},
		ID:                    "pf-active-stored",
		Cluster:               "kept",
		cacheKey:              "owner-kept",
		contextKey:            "kept",
		storedContext:         true,
		isStoredContextActive: func(string) bool { return true },
		closeChan:             make(chan struct{}),
		sessionStopChan:       make(chan struct{}),
		Status:                RUNNING,
	}
	statelessPF := portForward{
		mu:              &sync.Mutex{},
		ID:              "pf-stateless",
		Cluster:         "stateless",
		cacheKey:        "owner-stateless",
		storedContext:   false,
		closeChan:       make(chan struct{}),
		sessionStopChan: make(chan struct{}),
		Status:          RUNNING,
	}

	portforwardstore(sessions, storedPF)
	portforwardstore(sessions, statelessPF)

	require.NoError(t, stopOrDeletePortForward(sessions, "owner-kept", "pf-active-stored", true))
	require.NoError(t, stopOrDeletePortForward(sessions, "owner-stateless", "pf-stateless", true))

	gotStored, err := getPortForwardByID(sessions, "owner-kept", "pf-active-stored")
	require.NoError(t, err)
	assert.Equal(t, STOPPED, gotStored.Status)

	gotStateless, err := getPortForwardByID(sessions, "owner-stateless", "pf-stateless")
	require.NoError(t, err)
	assert.Equal(t, STOPPED, gotStateless.Status)
}

func TestStopOrDeletePortForwardSerializedWithContextRemoval(t *testing.T) {
	t.Run("cleanup_first_prevents_stale_stopped_entry", testStopCleanupFirst)
	t.Run("stop_first_after_removal_deletes_instead_of_storing_stopped", testStopFirstAfterRemoval)
	t.Run("active_stored_and_stateless_stop_persists_stopped", testActiveStoredAndStatelessStop)
}
