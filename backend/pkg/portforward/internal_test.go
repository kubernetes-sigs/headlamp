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
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	v1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream" //nolint:staticcheck // Cover the legacy client-go fallback error.
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/portforward"
	streamhttp "k8s.io/streaming/pkg/httpstream"
)

// TestHandlePortForwardReadiness tests handlePortForwardReadiness function.
// TestStartPortForward_ImpersonationUsesServiceAccountCredential checks that a non-nil
// impersonation value makes the Kubernetes API call authenticate with the in-cluster service
// account credential and send only the verified impersonation headers, not the caller's raw
// token. Every other StartPortForward call in this package's tests passes nil.
func TestStartPortForward_ImpersonationUsesServiceAccountCredential(t *testing.T) {
	const serviceAccountToken = "service-account-token"

	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte(serviceAccountToken), 0o600))

	var receivedAuth, receivedUser string

	var receivedGroups []string

	apiServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedUser = r.Header.Get("Impersonate-User")
		receivedGroups = r.Header.Values("Impersonate-Group")

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		// Deny the SelfSubjectAccessReview so startPortForward fails cleanly here, before it
		// would otherwise attempt the SPDY dial this test does not set up.
		_ = json.NewEncoder(w).Encode(&authv1.SelfSubjectAccessReview{
			Status: authv1.SubjectAccessReviewStatus{Allowed: false, Reason: "test: short-circuit before SPDY dial"},
		})
	}))
	defer apiServer.Close()

	kContext := &kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server:                apiServer.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
	}

	impersonation := kubeconfig.Impersonation{Username: "alice@example.com", Groups: []string{"dev", "ops"}}
	p := portForwardRequest{Namespace: "default", Pod: "my-pod", Port: "8080", TargetPort: "80"}

	err := startPortForward(
		kContext.WithImpersonation(impersonation), cache.New[interface{}](), p, "", "test-cluster", "test-cluster",
		impersonation.Expiry, impersonation.Username, impersonation.Groups,
	)

	require.Error(t, err)
	assert.Contains(t, err.Error(), "permission check failed")

	assert.Equal(t, "Bearer "+serviceAccountToken, receivedAuth)
	assert.Equal(t, "alice@example.com", receivedUser)
	assert.ElementsMatch(t, []string{"dev", "ops"}, receivedGroups)
}

//nolint:funlen // Table of 4 independent readiness-outcome subtests
func TestHandlePortForwardReadiness(t *testing.T) {
	c := cache.New[interface{}]()
	logParams := map[string]string{"id": "id"}
	errOut := &bytes.Buffer{}

	t.Run("closed_channel", func(t *testing.T) {
		pfDetails := &portForward{
			ID:        "id",
			Cluster:   "cluster",
			closeChan: make(chan struct{}, 1),
			Status:    RUNNING,
		}
		readyChan := make(chan struct{}, 1)

		forwardErrChan := make(chan error, 1)
		close(forwardErrChan)

		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "stopped before ready")
		assert.Equal(t, STOPPED, pfDetails.Status)
	})

	t.Run("nil_error", func(t *testing.T) {
		pfDetails := &portForward{
			ID:        "id",
			Cluster:   "cluster",
			closeChan: make(chan struct{}, 1),
			Status:    RUNNING,
		}
		readyChan := make(chan struct{}, 1)

		forwardErrChan := make(chan error, 1)
		forwardErrChan <- nil

		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "nil error received")
		assert.Equal(t, STOPPED, pfDetails.Status)
	})

	t.Run("actual_error", func(t *testing.T) {
		pfDetails := &portForward{
			ID:        "id",
			Cluster:   "cluster",
			closeChan: make(chan struct{}, 1),
			Status:    RUNNING,
		}
		readyChan := make(chan struct{}, 1)

		forwardErrChan := make(chan error, 1)
		forwardErrChan <- fmt.Errorf("some error")

		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)
		assert.Error(t, err)
		assert.Equal(t, "some error", err.Error())
		assert.Equal(t, STOPPED, pfDetails.Status)
	})

	// TestHandlePortForwardReadiness/impersonation_deadline_passes_before_ready locks in a fix
	// for a gap where a reconnect's new tunnel establishing successfully (readyChan firing)
	// never checked whether the impersonated identity authorizing it was still valid: the
	// select here had only a fixed PortForwardReadinessTimeout, with no awareness of
	// impersonationExpiry at all, so a deadline passing while the SPDY handshake was still in
	// flight did not stop the tunnel from completing and flipping to RUNNING anyway -- the same
	// "checked once before, not enforced throughout" gap already fixed for Helm's actions (see
	// NewActionConfig's deadlineEnforcingRoundTripper). readyChan is deliberately never
	// signalled here, so the only way this can return is via that deadline, not via success.
	t.Run("impersonation_deadline_passes_before_ready", func(t *testing.T) {
		pfDetails := &portForward{
			ID:                   "id",
			Cluster:              "cluster",
			closeChan:            make(chan struct{}, 1),
			Status:               RUNNING,
			impersonationExpiry:  time.Now().Add(20 * time.Millisecond),
			impersonatedUsername: "alice@example.com",
		}
		readyChan := make(chan struct{}, 1)
		forwardErrChan := make(chan error, 1)

		start := time.Now()
		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)
		elapsed := time.Since(start)

		require.Error(t, err)
		assert.Contains(t, err.Error(), "expired")
		assert.Equal(t, STOPPED, pfDetails.Status)
		assert.Less(t, elapsed, PortForwardReadinessTimeout,
			"the impersonation deadline, not the much longer fixed readiness timeout, must be what ends this wait")
	})

	// TestHandlePortForwardReadiness/impersonation_renewed_during_wait locks in a fix for a gap
	// where the deadline was captured once as a fixed timer built from a one-time snapshot: a
	// concurrent status/list request renewing impersonationExpiry (ExtendImpersonationExpiryForID)
	// while this wait was still in progress had no effect on that already-armed timer, which kept
	// firing at the original, now-stale deadline and stopped an otherwise still-authorized
	// port-forward. readyChan is deliberately not signalled until well after the periodic
	// re-check (impersonationExpiryCheckInterval) would have fired at least once, so a pass here
	// can only mean that check correctly saw the renewed expiry, not that readiness happened to
	// win the select before any check ran at all.
	t.Run("impersonation_renewed_during_wait", func(t *testing.T) {
		pfDetails := &portForward{
			ID: "id-renew", cacheKey: "cluster", mu: &sync.Mutex{},
			closeChan:            make(chan struct{}, 1),
			Status:               RUNNING,
			impersonationExpiry:  time.Now().Add(50 * time.Millisecond),
			impersonatedUsername: "alice@example.com",
		}
		registerLivePortForward(pfDetails)

		readyChan := make(chan struct{}, 1)
		forwardErrChan := make(chan error, 1)

		go func() {
			time.Sleep(200 * time.Millisecond)
			ExtendImpersonationExpiryForID("cluster", "id-renew", "alice@example.com", nil, time.Now().Add(time.Hour))

			time.Sleep(impersonationExpiryCheckInterval + 200*time.Millisecond)

			readyChan <- struct{}{}
		}()

		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)

		require.NoError(t, err)
		assert.Equal(t, RUNNING, pfDetails.Status)
	})

	// TestHandlePortForwardReadiness/ready_but_identity_already_expired locks in a fix for the
	// gap the periodic ticker alone could not close: readyChan is already signalled (buffered,
	// sent before the call) and the identity's expiry is already in the past, so the two can
	// race in the select with no tick having fired yet. Before the fix, the readyChan case
	// never checked expiry at all, so this would have returned success and flipped the tunnel to
	// RUNNING despite the identity being expired from the very start of the wait.
	t.Run("ready_but_identity_already_expired", func(t *testing.T) {
		pfDetails := &portForward{
			ID:                   "id",
			Cluster:              "cluster",
			closeChan:            make(chan struct{}, 1),
			Status:               RUNNING,
			impersonationExpiry:  time.Now().Add(-time.Minute),
			impersonatedUsername: "alice@example.com",
		}

		readyChan := make(chan struct{}, 1)
		readyChan <- struct{}{}

		forwardErrChan := make(chan error, 1)

		err := handlePortForwardReadiness(c, pfDetails, readyChan, errOut, logParams, forwardErrChan)

		require.Error(t, err)
		assert.Contains(t, err.Error(), "expired")
		assert.Equal(t, STOPPED, pfDetails.Status)
	})
}

// TestPortforwardKeyGenerator tests portforwardKeyGenerator function.
func TestPortforwardKeyGenerator(t *testing.T) {
	tests := []struct {
		name string
		p    portForward
		want string
	}{
		{"only_cluster_id", portForward{ID: "id", Cluster: "cluster"}, "PORT_FORWARD_cluster\x00id"},
		{"only_service", portForward{Cluster: "cluster", Service: "service"}, "PORT_FORWARD_cluster\x00service"},
		{"only_pod", portForward{Cluster: "cluster", Pod: "pod"}, "PORT_FORWARD_cluster\x00pod"},
		{
			"service_and_pod",
			portForward{Cluster: "cluster", Service: "service", Pod: "pod"},
			"PORT_FORWARD_cluster\x00service",
		},
		{"id_and_service", portForward{Cluster: "cluster", ID: "id", Service: "service"}, "PORT_FORWARD_cluster\x00id"},
		{"id_and_pod", portForward{Cluster: "cluster", ID: "id", Pod: "pod"}, "PORT_FORWARD_cluster\x00id"},
		{
			"id_and_service_and_pod",
			portForward{Cluster: "cluster", ID: "id", Service: "service", Pod: "pod"},
			"PORT_FORWARD_cluster\x00id",
		},
	}

	for _, tt := range tests {
		testname := tt.name
		t.Run(testname, func(t *testing.T) {
			key := portforwardKeyGenerator(tt.p)
			assert.Equal(t, tt.want, key)
		})
	}
}

// TestPortforwardStore tests portforwardstore function.
func TestPortforwardStore(t *testing.T) {
	cache := cache.New[interface{}]()
	p := portForward{ID: "id", Cluster: "cluster"}
	portforwardstore(cache, p)

	key := portforwardKeyGenerator(p)

	pFromCache, err := cache.Get(context.Background(), key)
	require.NoError(t, err)
	assert.Equal(t, p, pFromCache.(portForward))
}

// TestGetPortForwardByID tests getPortForwardByID function.
func TestGetPortForwardByID(t *testing.T) {
	cache := cache.New[interface{}]()
	p := portForward{ID: "id", Cluster: "cluster"}
	err := cache.Set(context.Background(), portforwardKeyGenerator(p), p)
	require.NoError(t, err)

	pFromCache, err := getPortForwardByID(cache, "cluster", "id")
	require.NoError(t, err)
	assert.Equal(t, p, pFromCache)

	_, err = getPortForwardByID(cache, "cluster", "id2")
	assert.Error(t, err)

	err = cache.Set(context.Background(), portforwardKeyGenerator(portForward{ID: "id2", Cluster: "cluster"}), "test")
	require.NoError(t, err)

	_, err = getPortForwardByID(cache, "cluster", "id2")
	assert.Error(t, err)
}

// TestStopOrDeletePortForward tests stopOrDeletePortForward function.
func TestStopOrDeletePortForward(t *testing.T) {
	cache := cache.New[interface{}]()
	ch := make(chan struct{}, 1)

	p := portForward{ID: "id", Cluster: "cluster", closeChan: ch}

	err := cache.Set(context.Background(), portforwardKeyGenerator(p), p)
	require.NoError(t, err)

	err = stopOrDeletePortForward(cache, "cluster", "id", true)
	assert.NoError(t, err)

	chanValue := <-ch
	assert.Equal(t, struct{}{}, chanValue)

	pFromCache, err := getPortForwardByID(cache, "cluster", "id")
	require.NoError(t, err)
	assert.NotEqual(t, portForward{}, pFromCache)
	assert.Equal(t, STOPPED, pFromCache.Status)

	err = stopOrDeletePortForward(cache, "cluster", "id", false)
	require.NoError(t, err)

	_, err = cache.Get(context.Background(), portforwardKeyGenerator(p))
	assert.Error(t, err)
}

// TestGetPortForwardList tests getPortForwardList function.
func TestGetPortForwardList(t *testing.T) {
	p1 := portForward{ID: "id1", Cluster: "cluster1"}
	p2 := portForward{ID: "id2", Cluster: "cluster1"}
	p3 := portForward{ID: "id3", Cluster: "cluster2"}

	cache := cache.New[interface{}]()

	err := cache.Set(context.Background(), portforwardKeyGenerator(p1), p1)
	require.NoError(t, err)

	err = cache.Set(context.Background(), portforwardKeyGenerator(p2), p2)
	require.NoError(t, err)

	err = cache.Set(context.Background(), portforwardKeyGenerator(p3), p3)
	require.NoError(t, err)

	pfList := getPortForwardList(cache, "cluster1")
	assert.ElementsMatch(t, []portForward{p1, p2}, pfList)

	pfList = getPortForwardList(cache, "cluster2")

	require.NoError(t, err)
	assert.ElementsMatch(t, []portForward{p3}, pfList)
}

// TestGetPortForwardListClusterNamePrefix checks that listing the port forwards
// of a cluster doesn't include those of another cluster whose name starts with
// the same text (e.g. "prod" and "prod-eu").
func TestGetPortForwardListClusterNamePrefix(t *testing.T) {
	prod := portForward{ID: "id1", Cluster: "prod"}
	prodService := portForward{Cluster: "prod", Service: "svc"}
	prodEU := portForward{ID: "id2", Cluster: "prod-eu"}

	cache := cache.New[interface{}]()

	for _, p := range []portForward{prod, prodService, prodEU} {
		err := cache.Set(context.Background(), portforwardKeyGenerator(p), p)
		require.NoError(t, err)
	}

	assert.ElementsMatch(t, []portForward{prod, prodService}, getPortForwardList(cache, "prod"))
	assert.ElementsMatch(t, []portForward{prodEU}, getPortForwardList(cache, "prod-eu"))
}

// TestPortForwardStoreStatelessUserIsolation checks that a base cluster key
// doesn't match port forwards stored under a stateless (per-user) context key,
// which is "<cluster>\x00<userID>" and so contains the store key separator.
func TestPortForwardStoreStatelessUserIsolation(t *testing.T) {
	userKey := "k8s-prod" + storeKeySeparator + "user123"
	base := portForward{ID: "id1", Cluster: "k8s-prod"}
	user := portForward{ID: "id2", Cluster: "k8s-prod", cacheKey: userKey}

	cache := cache.New[interface{}]()

	for _, p := range []portForward{base, user} {
		err := cache.Set(context.Background(), portforwardKeyGenerator(p), p)
		require.NoError(t, err)
	}

	assert.ElementsMatch(t, []portForward{base}, getPortForwardList(cache, "k8s-prod"))
	assert.ElementsMatch(t, []portForward{user}, getPortForwardList(cache, userKey))

	_, err := getPortForwardByID(cache, "k8s-prod", "id2")
	assert.Error(t, err, "the base cluster key must not find a user's port forward")
}

// Test portForwardRequest.Validate() function.
func TestPortForwardRequestValidate(t *testing.T) {
	req := portForwardRequest{}

	err := req.Validate()
	assert.EqualError(t, err, "namespace is required")

	req.Namespace = "namespace"

	err = req.Validate()
	assert.EqualError(t, err, "pod name is required")

	req.Pod = "pod.example-1"

	err = req.Validate()
	assert.EqualError(t, err, "targetPort is required")

	req.TargetPort = "8080"

	err = req.Validate()
	assert.NoError(t, err)
}

func TestPortForwardRequestValidate_Allowlists(t *testing.T) {
	tests := []struct {
		name    string
		mutate  func(*portForwardRequest)
		wantErr string
	}{
		{"invalid namespace", func(r *portForwardRequest) { r.Namespace = "../kube-system" }, "invalid namespace"},
		{"invalid pod", func(r *portForwardRequest) { r.Pod = "pod/../../secrets" }, "invalid pod name"},
		{
			"non-numeric targetPort",
			func(r *portForwardRequest) { r.TargetPort = "targetPort" },
			"targetPort must be a valid",
		},
		{"zero targetPort", func(r *portForwardRequest) { r.TargetPort = "0" }, "targetPort must be a valid"},
		{"overflow targetPort", func(r *portForwardRequest) { r.TargetPort = "65536" }, "targetPort must be a valid"},
		{"leading-zero targetPort", func(r *portForwardRequest) { r.TargetPort = "080" }, "targetPort must be a valid"},
		{"invalid port", func(r *portForwardRequest) { r.Port = "99999" }, "port must be a valid"},
		{"invalid service", func(r *portForwardRequest) { r.Service = "INVALID_SERVICE" }, "invalid service name"},
		{"service missing ns", func(r *portForwardRequest) { r.Service = "svc" }, "serviceNamespace is required"},
		{"invalid serviceNs", func(r *portForwardRequest) { r.ServiceNamespace = "../x" }, "invalid serviceNamespace"},
		{"invalid id", func(r *portForwardRequest) { r.ID = "bad/id" }, "must be 1-128 characters"},
		{
			"id at max length",
			func(r *portForwardRequest) { r.ID = string(bytes.Repeat([]byte("a"), maxPortForwardIDLength)) },
			"",
		},
		{
			"id exceeding max length",
			func(r *portForwardRequest) { r.ID = string(bytes.Repeat([]byte("a"), maxPortForwardIDLength+1)) },
			"must be 1-128 characters",
		},
		{"valid optional fields", func(r *portForwardRequest) {
			r.Port = "18080"
			r.Service = "my-service"
			r.ServiceNamespace = "default"
			r.ID = "pf-123.abc_def"
		}, ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := portForwardRequest{Namespace: "namespace", Pod: "pod.example-1", TargetPort: "8080"}
			tt.mutate(&req)

			err := req.Validate()
			if tt.wantErr == "" {
				assert.NoError(t, err)
			} else {
				assert.ErrorContains(t, err, tt.wantErr)
			}
		})
	}
}

// TestBuildPortForwardURL ensures the upstream port-forward URL preserves the
// kubeconfig server's path prefix (relevant when the cluster is fronted by a
// path-routing reverse proxy such as Warpgate).
var buildPortForwardURLTests = []struct {
	name      string
	host      string
	namespace string
	podName   string
	want      string
}{
	{
		name:      "no path prefix",
		host:      "https://kubernetes.default.svc:443",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://kubernetes.default.svc:443/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466",
	},
	{
		name:      "single segment path prefix",
		host:      "https://example.com/k8s",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://example.com/k8s/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466",
	},
	{
		name:      "trailing slash path prefix",
		host:      "https://example.com/k8s/",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://example.com/k8s/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466",
	},
	{
		name:      "Warpgate-style multi-segment prefix",
		host:      "https://k8s.example.com:443/proxy-routed-cluster",
		namespace: "kube-system",
		podName:   "traefik-69fpr",
		want: "https://k8s.example.com:443/proxy-routed-cluster" +
			"/api/v1/namespaces/kube-system/pods/traefik-69fpr/portforward?ports=4466",
	},
	{
		name:      "missing scheme defaults to https",
		host:      "kubernetes.default.svc:443",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://kubernetes.default.svc:443/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466",
	},
	{
		name:      "bare hostname defaults to https",
		host:      "example.com",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://example.com/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466",
	},
	{
		name:      "existing query parameter is preserved",
		host:      "https://example.com/k8s?tenant=demo",
		namespace: "default",
		podName:   "my-pod",
		want:      "https://example.com/k8s/api/v1/namespaces/default/pods/my-pod/portforward?ports=4466&tenant=demo",
	},
}

func TestBuildPortForwardURL(t *testing.T) {
	const targetPort = "4466"

	for _, tt := range buildPortForwardURLTests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := buildPortForwardURL(tt.host, tt.namespace, tt.podName, targetPort)
			require.NoError(t, err)
			assert.Equal(t, tt.want, got.String())
		})
	}
}

// TestBuildPortForwardURLInvalidHost ensures unparseable or empty hosts yield
// an error instead of silently producing a relative URL that would fail later
// in the dialer.
func TestBuildPortForwardURLInvalidHost(t *testing.T) {
	tests := []struct {
		name string
		host string
	}{
		{"unparseable", "://not a url"},
		{"empty", ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := buildPortForwardURL(tt.host, "ns", "pod", "4466")
			assert.Error(t, err)
		})
	}
}

// TestBuildPortForwardDialer verifies direct API endpoints use SPDY while
// path-routed proxies use WebSocket first and fall back to SPDY.
func TestBuildPortForwardDialer(t *testing.T) {
	tests := []struct {
		name         string
		url          string
		rConf        *rest.Config
		wantFallback bool
	}{
		{
			name:         "direct API endpoint uses SPDY",
			url:          "https://example.com/api/v1/namespaces/default/pods/p/portforward",
			rConf:        &rest.Config{Host: "https://example.com"},
			wantFallback: false,
		},
		{
			name:         "path-routed proxy uses WebSocket fallback dialer",
			url:          "https://example.com/proxy/api/v1/namespaces/default/pods/p/portforward",
			rConf:        &rest.Config{Host: "https://example.com"},
			wantFallback: true,
		},
		{
			// Insecure + CAData makes TLSConfigFor (called by
			// websocket.RoundTripperFor) fail, exercising the SPDY-only path.
			name: "websocket dialer unavailable, returns SPDY-only dialer",
			url:  "https://example.com/proxy/api/v1/namespaces/default/pods/p/portforward",
			rConf: &rest.Config{
				Host: "https://example.com",
				TLSClientConfig: rest.TLSClientConfig{
					Insecure: true,
					CAData:   []byte("not-a-real-ca"),
				},
			},
			wantFallback: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fullURL, err := url.Parse(tt.url)
			require.NoError(t, err)

			d := buildPortForwardDialer(tt.rConf, fullURL, nil, nil)
			require.NotNil(t, d)

			_, isFallback := d.(*portforward.FallbackDialer)
			assert.Equal(t, tt.wantFallback, isFallback)
		})
	}
}

func TestShouldFallbackToSPDY(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{
			name: "legacy upgrade failure",
			err:  &httpstream.UpgradeFailureError{Cause: errors.New("legacy upgrade failed")},
			want: true,
		},
		{
			name: "streaming upgrade failure",
			err:  &streamhttp.UpgradeFailureError{Cause: errors.New("websocket upgrade failed")},
			want: true,
		},
		{
			name: "HTTPS proxy failure",
			err:  errors.New("proxy: unknown scheme: https"),
			want: true,
		},
		{
			name: "other failure",
			err:  errors.New("connection refused"),
			want: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, shouldFallbackToSPDY(tt.err))
		})
	}
}

// TestStopOrDeletePortForwardRequest.Validate() function.
func TestStopOrDeletePortForwardRequestValidate(t *testing.T) {
	req := stopOrDeletePortForwardRequest{}

	err := req.Validate()
	assert.EqualError(t, err, "invalid request, id is required")

	req.ID = "../bad"
	err = req.Validate()
	assert.ErrorContains(t, err, "must be 1-128 characters matching [A-Za-z0-9._-]")

	req.ID = "id"

	err = req.Validate()
	assert.NoError(t, err)
}

// TestSafeCloseChan tests safeCloseChan for normal, nil, and double-close scenarios.
func TestSafeCloseChan(t *testing.T) {
	t.Run("normal_close", func(t *testing.T) {
		ch := make(chan struct{})

		// Should close without panic.
		assert.NotPanics(t, func() { safeCloseChan(ch) })

		// Use a non-blocking select to verify the channel is closed immediately,
		// failing fast if safeCloseChan regresses.
		select {
		case _, ok := <-ch:
			assert.False(t, ok, "channel should be closed")
		default:
			t.Fatal("channel should be closed")
		}
	})

	t.Run("nil_channel", func(t *testing.T) {
		// Closing a nil channel should not panic.
		assert.NotPanics(t, func() { safeCloseChan(nil) })
	})

	t.Run("double_close_recovery", func(t *testing.T) {
		ch := make(chan struct{})
		close(ch)

		// Closing an already-closed channel should recover from the panic.
		assert.NotPanics(t, func() { safeCloseChan(ch) })
	})
}

// TestHandlePortForwardError tests that handlePortForwardError correctly sets
// status, error message, persists the state to cache, and closes the channel.
// TestTryReconnectOnce_RefusesExpiredImpersonation mirrors the WebSocket multiplexer's own
// TestReconnect_RefusesExpiredImpersonation for port-forwarding's separate reconnect path: a
// service-backed port-forward started under an impersonated identity must not have its automatic
// reconnect reuse that identity once the verified token it came from has expired, since
// pfDetails.rConf carries only the impersonated username/groups, not a token Kubernetes itself
// could use to re-verify or expire the identity on its own.
func TestTryReconnectOnce_RefusesExpiredImpersonation(t *testing.T) {
	pfDetails := &portForward{
		ID:                  "expired-test",
		Service:             "my-service",
		ServiceNamespace:    "default",
		Status:              RECONNECTING,
		rConf:               &rest.Config{Host: "https://irrelevant.example.com"},
		impersonationExpiry: time.Now().Add(-time.Minute),
	}

	logParams := map[string]string{"id": pfDetails.ID}

	ok, abort := tryReconnectOnce(nil, cache.New[interface{}](), pfDetails, logParams)

	assert.False(t, ok)
	assert.True(t, abort, "an expired impersonated identity must abort retries, not just fail this one")
}

// TestHandlePodCheck_StopsOnExpiredImpersonationBeforeCheckingPod covers the gap
// TestTryReconnectOnce_RefusesExpiredImpersonation does not: that guard only runs once the pod is
// already found unhealthy, so a healthy pod's periodic handlePodCheck call -- itself an API call
// through the ServiceAccount-backed clientset -- would otherwise keep running under an expired
// impersonated identity indefinitely, with nothing to ever stop it.
func TestHandlePodCheck_StopsOnExpiredImpersonationBeforeCheckingPod(t *testing.T) {
	c := cache.New[interface{}]()
	ch := make(chan struct{}, 1)

	pfDetails := &portForward{
		ID:                  "expired-pod-check",
		Namespace:           "default",
		Pod:                 "irrelevant-pod",
		Status:              RUNNING,
		closeChan:           ch,
		impersonationExpiry: time.Now().Add(-time.Minute),
	}

	logParams := map[string]string{"id": pfDetails.ID}

	// A nil clientset would panic if handlePodCheck ever reached checkIfPodIsRunning; passing it
	// proves the expiry check runs, and stops the monitor, strictly before that API call -- not
	// only once the pod later turns out to be unhealthy.
	stop := handlePodCheck(nil, c, pfDetails, logParams)

	assert.True(t, stop, "monitor loop must exit once the impersonated identity has expired")
	assert.Equal(t, STOPPED, pfDetails.Status)

	select {
	case _, ok := <-ch:
		assert.False(t, ok, "closeChan should be closed once the monitor stops")
	default:
		t.Fatal("closeChan should be closed once the monitor stops")
	}
}

// TestMonitorCallContext_UsesImpersonationExpiryWhenSooner and
// TestMonitorCallContext_FallsBackToGenericTimeoutWithoutImpersonation lock in a fix for a gap
// where checkIfPodIsRunning and resolveServicePod (the monitor's periodic health check, and the
// reconnect loop's pod-discovery call) ran on context.Background(), with no bound at all: a
// single stalled call on the monitor goroutine -- the same goroutine that checks
// impersonationExpiry between calls -- could keep an impersonated tunnel usable past its
// verified identity's lifetime for as long as that call took to return on its own.
// monitorCallContext now bounds every such call by whichever is sooner: a short generic
// timeout, or the port-forward's own impersonation expiry.
func TestMonitorCallContext_UsesImpersonationExpiryWhenSooner(t *testing.T) {
	expiry := time.Now().Add(500 * time.Millisecond)
	pf := &portForward{mu: &sync.Mutex{}, impersonationExpiry: expiry}

	ctx, cancel := monitorCallContext(pf)
	defer cancel()

	deadline, ok := ctx.Deadline()
	require.True(t, ok)
	assert.WithinDuration(t, expiry, deadline, 10*time.Millisecond,
		"the impersonation expiry is sooner than the generic timeout and must be what bounds this call")
}

func TestMonitorCallContext_FallsBackToGenericTimeoutWithoutImpersonation(t *testing.T) {
	pf := &portForward{mu: &sync.Mutex{}}

	ctx, cancel := monitorCallContext(pf)
	defer cancel()

	deadline, ok := ctx.Deadline()
	require.True(t, ok)
	assert.WithinDuration(t, time.Now().Add(monitorAPICallTimeout), deadline, 100*time.Millisecond,
		"a port-forward with no impersonation expiry must still get a bounded, not unbounded, call context")
}

// TestCheckIfPodIsRunning_RespectsCancelledContext proves checkIfPodIsRunning actually uses
// the context it is given, rather than the hardcoded context.Background() it used before this
// fix (which no caller, including an already-expired monitorCallContext deadline, could ever
// have cancelled). The fake clientset's in-memory tracker does not itself observe context
// cancellation, so this builds a real *kubernetes.Clientset against a server that blocks
// forever: the only way the call can return at all is via the context passed in.
func TestCheckIfPodIsRunning_RespectsCancelledContext(t *testing.T) {
	block := make(chan struct{})
	defer close(block)

	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()

	clientset, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	require.NoError(t, err)

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	start := time.Now()
	err = checkIfPodIsRunning(ctx, clientset, "default", "my-pod")
	elapsed := time.Since(start)

	require.Error(t, err)
	assert.Less(t, elapsed, 5*time.Second,
		"the call must be aborted by the context passed in, not run indefinitely against a server that never responds")
}

// TestExtendImpersonationExpiryForID_ExtendsMatchingIdentity locks in the fix for a gap where
// an impersonated port-forward was always stopped by its verified ID token's own `exp`
// (commonly 5-60 minutes), even on a browser session that kept actively refreshing. A GET for
// this port-forward's status re-verifies the caller's identity anyway (see
// GetPortForwardByID), so that freshly-verified expiry now extends the running port-forward's
// own impersonationExpiry when it belongs to the same identity.
func TestExtendImpersonationExpiryForID_ExtendsMatchingIdentity(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID:                   "pf-extend",
		cacheKey:             "cluster",
		mu:                   &sync.Mutex{},
		impersonationExpiry:  originalExpiry,
		impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	laterExpiry := originalExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForID("cluster", "pf-extend", "alice@example.com", nil, laterExpiry)

	assert.True(t, pf.impersonationExpiry.Equal(laterExpiry),
		"a re-verification by the same identity must extend the running port-forward's expiry")
}

func TestExtendImpersonationExpiryForID_IgnoresDifferentIdentity(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID:                   "pf-other-identity",
		cacheKey:             "cluster",
		mu:                   &sync.Mutex{},
		impersonationExpiry:  originalExpiry,
		impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	// A different, unrelated caller re-verifying their own identity must never extend the
	// privilege window of a port-forward it does not own.
	ExtendImpersonationExpiryForID("cluster", "pf-other-identity", "mallory@example.com", nil, time.Now().Add(time.Hour))

	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry))
}

func TestExtendImpersonationExpiryForID_NeverShortens(t *testing.T) {
	originalExpiry := time.Now().Add(time.Hour)
	pf := &portForward{
		ID:                   "pf-no-shorten",
		cacheKey:             "cluster",
		mu:                   &sync.Mutex{},
		impersonationExpiry:  originalExpiry,
		impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	ExtendImpersonationExpiryForID("cluster", "pf-no-shorten", "alice@example.com", nil, time.Now().Add(time.Minute))

	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry),
		"an earlier expiry (e.g. from a stale or clock-skewed token) must never shorten it")
}

// TestExtendImpersonationExpiryForCluster_ExtendsAllMatchingInCluster covers GetPortForwards'
// (the list endpoint's) use of this: a browser polling the list for its own port-forwards must
// keep every one of them alive, not just a single one looked up by ID.
func TestExtendImpersonationExpiryForCluster_ExtendsAllMatchingInCluster(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf1 := &portForward{
		ID: "pf-list-1", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}
	pf2 := &portForward{
		ID: "pf-list-2", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}

	registerLivePortForward(pf1)
	registerLivePortForward(pf2)

	laterExpiry := originalExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForCluster("cluster", "alice@example.com", nil, laterExpiry)

	assert.True(t, pf1.impersonationExpiry.Equal(laterExpiry))
	assert.True(t, pf2.impersonationExpiry.Equal(laterExpiry))
}

// TestExtendImpersonationExpiryForCluster_DoesNotMatchClusterNamePrefix locks in a fix for a
// gap where livePortForwards reused portforwardKeyGenerator's plain cluster+id concatenation
// (no delimiter) and matched it with strings.HasPrefix: a request re-verifying the user's
// identity for cluster "prod" would also extend an unrelated port-forward running on any other
// cluster whose name happens to start with "prod" (e.g. "production"), even though that request
// never verified anything for "production" at all.
func TestExtendImpersonationExpiryForCluster_DoesNotMatchClusterNamePrefix(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	prodPF := &portForward{
		ID: "pf-prod", cacheKey: "prod", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}
	productionPF := &portForward{
		ID: "pf-production", cacheKey: "production", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}

	registerLivePortForward(prodPF)
	registerLivePortForward(productionPF)

	ExtendImpersonationExpiryForCluster("prod", "alice@example.com", nil, originalExpiry.Add(time.Hour))

	assert.True(t, prodPF.impersonationExpiry.After(originalExpiry), "the actually-targeted cluster must be extended")
	assert.True(t, productionPF.impersonationExpiry.Equal(originalExpiry),
		"a same-prefixed, unrelated cluster's port-forward must not be extended by a request "+
			"that never verified anything for it")
}

// TestExtendImpersonationExpiryForRequestClusterName_ExtendsMatchingIdentity locks in the fix
// for a port-forward only ever being kept alive by a request to its own status/list routes: any
// ordinary cluster request that re-verifies the same impersonated identity must extend it too,
// matched by the human-readable request cluster name (portForward.Cluster) rather than the
// owner-scoped cacheKey, since computing that key would require redoing a live SelfSubjectReview
// on every proxied request.
func TestExtendImpersonationExpiryForRequestClusterName_ExtendsMatchingIdentity(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID: "pf-browse", cacheKey: "portforward-owner:deadbeef", Cluster: "my-cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
		impersonatedGroups: []string{"dev"},
	}
	registerLivePortForward(pf)

	laterExpiry := originalExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForRequestClusterName("my-cluster", "alice@example.com", []string{"dev"}, laterExpiry)

	assert.True(t, pf.impersonationExpiry.Equal(laterExpiry),
		"an unrelated cluster request re-verifying the same identity must extend the port-forward")
}

// TestExtendImpersonationExpiryForRequestClusterName_IgnoresOtherClusterOrIdentity covers both
// the cluster-name and identity guards together: neither a different cluster nor a different
// identity for the same cluster may extend a port-forward they do not own.
func TestExtendImpersonationExpiryForRequestClusterName_IgnoresOtherClusterOrIdentity(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID: "pf-browse-2", cacheKey: "portforward-owner:cafef00d", Cluster: "my-cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	ExtendImpersonationExpiryForRequestClusterName(
		"other-cluster", "alice@example.com", nil, originalExpiry.Add(time.Hour))
	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry), "a different cluster must not extend it")

	ExtendImpersonationExpiryForRequestClusterName("my-cluster", "mallory@example.com", nil, originalExpiry.Add(time.Hour))
	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry), "a different identity must not extend it")
}

// TestExtendImpersonationExpiryForID_DoesNotMatchIDPrefix is the by-ID counterpart: an ID that
// happens to be a prefix of another port-forward's ID in the same cluster must not extend that
// other one too.
func TestExtendImpersonationExpiryForID_DoesNotMatchIDPrefix(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	shortIDPF := &portForward{
		ID: "pf-1", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}
	longIDPF := &portForward{
		ID: "pf-10", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
	}

	registerLivePortForward(shortIDPF)
	registerLivePortForward(longIDPF)

	ExtendImpersonationExpiryForID("cluster", "pf-1", "alice@example.com", nil, originalExpiry.Add(time.Hour))

	assert.True(t, shortIDPF.impersonationExpiry.After(originalExpiry))
	assert.True(t, longIDPF.impersonationExpiry.Equal(originalExpiry),
		"an ID that is a textual prefix of another port-forward's ID must not extend that other one")
}

// TestExtendImpersonationExpiryForID_RefusesShrunkGroupMembership locks in a fix for a gap
// where only the username was compared before extending: a refreshed token for the same user
// but with a group removed (e.g. an admin revoking them from a privileged group) still extended
// impersonationExpiry, even though pf.rConf's own Impersonate.Groups -- the actual
// authorization a reconnect or ongoing monitor call carries -- is fixed at start and never
// updated to the smaller set. That let the port-forward keep running under the original,
// now-stale, broader groups for longer than the new, smaller membership's own token would ever
// have allowed.
func TestExtendImpersonationExpiryForID_RefusesShrunkGroupMembership(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID: "pf-shrunk-groups", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
		impersonatedGroups: []string{"dev", "ops"},
	}
	registerLivePortForward(pf)

	// Same username, but "ops" has been revoked since the port-forward started.
	ExtendImpersonationExpiryForID(
		"cluster", "pf-shrunk-groups", "alice@example.com", []string{"dev"}, originalExpiry.Add(time.Hour))

	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry),
		"a re-verification with a smaller group membership than the one the port-forward actually "+
			"runs under (pf.rConf's groups, fixed at start) must not extend its expiry")
}

// TestExtendImpersonationExpiryForID_IgnoresGroupReordering is the companion check: group
// membership is a set, not a sequence, so a refreshed token listing the same groups in a
// different order (or with a duplicate) must still be treated as the same identity.
func TestExtendImpersonationExpiryForID_IgnoresGroupReordering(t *testing.T) {
	originalExpiry := time.Now().Add(time.Minute)
	pf := &portForward{
		ID: "pf-reordered-groups", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: originalExpiry, impersonatedUsername: "alice@example.com",
		impersonatedGroups: []string{"dev", "ops"},
	}
	registerLivePortForward(pf)

	laterExpiry := originalExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForID(
		"cluster", "pf-reordered-groups", "alice@example.com", []string{"ops", "dev", "dev"}, laterExpiry)

	assert.True(t, pf.impersonationExpiry.Equal(laterExpiry),
		"the same group membership, merely reordered or with a duplicate, must still extend the expiry")
}

// TestHandlePortForwardSuccess_ReregistersAfterFailedThenRecoveredReconnect locks in a fix for
// a gap where a reconnect attempt whose readiness check failed (handlePortForwardError) was
// deregistered from livePortForwards via portforwardstore's STOPPED handling, and never
// re-registered if a later retry of the same reconnect then succeeded (handlePortForwardSuccess
// used to only ever set status, never touch the registry). The recovered port-forward kept
// running, correctly marked RUNNING in the cache, but GetPortForwards/GetPortForwardByID's
// expiry extension could no longer reach it at all: polling status for an actively-refreshing
// session silently stopped renewing it, so it still expired at its original deadline.
func TestHandlePortForwardSuccess_ReregistersAfterFailedThenRecoveredReconnect(t *testing.T) {
	c := cache.New[interface{}]()
	logParams := map[string]string{"id": "pf-recovers"}

	pf := &portForward{
		ID: "pf-recovers", cacheKey: "cluster", mu: &sync.Mutex{}, closeChan: make(chan struct{}),
		Status:               RUNNING,
		impersonationExpiry:  time.Now().Add(time.Minute),
		impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	// Simulates a reconnect attempt's readiness check failing.
	require.Error(t, handlePortForwardError(c, pf, logParams, "readiness probe failed"))

	laterExpiry := pf.impersonationExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForID("cluster", "pf-recovers", "alice@example.com", nil, laterExpiry)
	assert.False(t, pf.impersonationExpiry.Equal(laterExpiry),
		"a port-forward deregistered by a failed readiness check must not be reachable for extension")

	// Simulates that same reconnect's retry succeeding afterward.
	handlePortForwardSuccess(c, pf, logParams)

	ExtendImpersonationExpiryForID("cluster", "pf-recovers", "alice@example.com", nil, laterExpiry)
	assert.True(t, pf.impersonationExpiry.Equal(laterExpiry),
		"a port-forward that recovered via a successful reconnect retry must be re-registered, "+
			"so status polling can extend its expiry again")
}

// TestStoreReconnecting_RemainsExtendableDuringBackoffWindow locks in a fix for a gap during a
// reconnect's backoff window specifically: handlePortForwardError (called from
// handlePortForwardReadiness on a failed readiness check) deregisters pfDetails from
// livePortForwards via portforwardstore's own STOPPED handling, same as
// TestHandlePortForwardSuccess_ReregistersAfterFailedThenRecoveredReconnect above -- but unlike
// that test, which confirms a port-forward is re-registered once reconnection eventually
// succeeds, this confirms it is ALSO reachable for extension during the backoff windows between
// failed attempts, before any attempt has succeeded: storeReconnecting (called after every
// failed attempt, whether or not it is later retried successfully) must re-register it too, or a
// browser actively polling and re-verifying during that window would have its extension calls
// silently dropped.
func TestStoreReconnecting_RemainsExtendableDuringBackoffWindow(t *testing.T) {
	c := cache.New[interface{}]()
	logParams := map[string]string{"id": "pf-retrying"}

	pf := &portForward{
		ID: "pf-retrying", cacheKey: "cluster", mu: &sync.Mutex{}, closeChan: make(chan struct{}),
		Status:               RUNNING,
		impersonationExpiry:  time.Now().Add(time.Minute),
		impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	// Simulates one reconnect attempt's readiness check failing (handlePortForwardReadiness ->
	// handlePortForwardError), the same deregistering call tryReconnectOnce sees before it calls
	// storeReconnecting to go back to RECONNECTING and retry.
	require.Error(t, handlePortForwardError(c, pf, logParams, "readiness probe failed"))

	laterExpiry := pf.impersonationExpiry.Add(time.Hour)
	ExtendImpersonationExpiryForID("cluster", "pf-retrying", "alice@example.com", nil, laterExpiry)
	assert.False(t, pf.impersonationExpiry.Equal(laterExpiry),
		"deregistered by the failed readiness check, so not yet reachable for extension")

	// Simulates tryReconnectOnce's own next step after that failure: go back to RECONNECTING to
	// retry, without having succeeded yet.
	storeReconnecting(c, pf)

	ExtendImpersonationExpiryForID("cluster", "pf-retrying", "alice@example.com", nil, laterExpiry)
	assert.True(t, pf.impersonationExpiry.Equal(laterExpiry),
		"a port-forward still RECONNECTING (not yet succeeded again) must already be "+
			"re-registered, so status polling during the backoff window can extend its expiry")
}

// TestPortForwardImpersonationExpiry_ConcurrentReadWriteIsRaceFree locks in a fix for a data
// race: handlePodCheck and tryReconnectOnce read pfDetails.impersonationExpiry (via
// impersonationExpirySnapshot), while ExtendImpersonationExpiryForID/-ForCluster write the same
// field from a concurrent HTTP-handler goroutine. Run with -race, this reproduced reliably
// before impersonationExpirySnapshot took pf.mu for the read.
func TestPortForwardImpersonationExpiry_ConcurrentReadWriteIsRaceFree(t *testing.T) {
	pf := &portForward{
		ID: "pf-race", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: time.Now().Add(time.Minute), impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	var wg sync.WaitGroup

	wg.Add(2)

	go func() {
		defer wg.Done()

		for range 200 {
			_ = pf.impersonationExpirySnapshot()
		}
	}()

	go func() {
		defer wg.Done()

		for i := range 200 {
			ExtendImpersonationExpiryForID("cluster", "pf-race", "alice@example.com",
				nil, time.Now().Add(time.Duration(i+1)*time.Minute))
		}
	}()

	wg.Wait()
}

// TestPortforwardstore_DeregistersStoppedPortForward verifies the live registry does not leak:
// once a port-forward reaches STOPPED, it must stop being reachable (and therefore
// extendable) through the registry at all.
func TestPortforwardstore_DeregistersStoppedPortForward(t *testing.T) {
	pf := &portForward{
		ID: "pf-stop", cacheKey: "cluster", mu: &sync.Mutex{},
		impersonationExpiry: time.Now().Add(time.Minute), impersonatedUsername: "alice@example.com",
	}
	registerLivePortForward(pf)

	portforwardstore(cache.New[interface{}](), portForward{
		ID: "pf-stop", cacheKey: "cluster", Status: STOPPED,
	})

	originalExpiry := pf.impersonationExpiry

	ExtendImpersonationExpiryForID("cluster", "pf-stop", "alice@example.com", nil, time.Now().Add(time.Hour))

	assert.True(t, pf.impersonationExpiry.Equal(originalExpiry),
		"a stopped port-forward must be deregistered, so a later extension call must not reach it")
}

func TestHandlePortForwardError(t *testing.T) {
	c := cache.New[interface{}]()
	ch := make(chan struct{}, 1)

	pfDetails := &portForward{
		ID:        "err-test",
		Cluster:   "cluster",
		Status:    RUNNING,
		closeChan: ch,
	}

	logParams := map[string]string{"id": "err-test"}
	errMsg := "something went wrong"

	err := handlePortForwardError(c, pfDetails, logParams, errMsg)

	assert.Error(t, err)
	assert.Equal(t, errMsg, err.Error())
	assert.Equal(t, STOPPED, pfDetails.Status)
	assert.Equal(t, errMsg, pfDetails.Error)

	// Verify the channel was closed by handlePortForwardError.
	select {
	case _, ok := <-ch:
		assert.False(t, ok, "closeChan should be closed after handlePortForwardError")
	default:
		t.Fatal("closeChan should be closed after handlePortForwardError")
	}

	// Verify the updated state was persisted to the cache.
	key := portforwardKeyGenerator(*pfDetails)
	cached, cacheErr := c.Get(context.Background(), key)
	require.NoError(t, cacheErr)

	cachedPF, ok := cached.(portForward)
	require.True(t, ok)
	assert.Equal(t, STOPPED, cachedPF.Status)
	assert.Equal(t, errMsg, cachedPF.Error)
}

// TestHandlePortForwardSuccess tests that handlePortForwardSuccess correctly
// sets the status to RUNNING, clears the error, and persists to cache.
func TestHandlePortForwardSuccess(t *testing.T) {
	c := cache.New[interface{}]()

	pfDetails := &portForward{
		ID:      "success-test",
		Cluster: "cluster",
		Status:  STOPPED,
		Error:   "previous error",
	}

	logParams := map[string]string{"id": "success-test"}

	handlePortForwardSuccess(c, pfDetails, logParams)

	assert.Equal(t, RUNNING, pfDetails.Status)
	assert.Empty(t, pfDetails.Error)

	// Verify the updated state was persisted to the cache.
	key := portforwardKeyGenerator(*pfDetails)
	cached, cacheErr := c.Get(context.Background(), key)
	require.NoError(t, cacheErr)

	cachedPF, ok := cached.(portForward)
	require.True(t, ok)
	assert.Equal(t, RUNNING, cachedPF.Status)
	assert.Empty(t, cachedPF.Error)
}

// TestGetFreePort tests that getFreePort returns a valid, non-zero port number.
func TestGetFreePort(t *testing.T) {
	port, err := getFreePort()
	require.NoError(t, err)
	assert.Greater(t, port, 0, "port must be positive")
	assert.LessOrEqual(t, port, 65535, "port must be within valid range")
}

// TestGetPortForwardList_UserIDKeyIsolation verifies that the user ID
// changes the cache key prefix, isolating entries between users.
func TestGetPortForwardList_UserIDKeyIsolation(t *testing.T) {
	c := cache.New[interface{}]()

	// Seed a portforward under the base cluster key (no user ID).
	pf := portForward{ID: "pf-1", Cluster: "cluster", Pod: "web", Namespace: "default", Status: RUNNING}
	portforwardstore(c, pf)

	// Query with the base cluster key — should find the entry.
	result := getPortForwardList(c, "cluster")
	assert.Len(t, result, 1)
	assert.Equal(t, "pf-1", result[0].ID)

	// Query with a user-specific key — should NOT find the entry.
	resultWithUser := getPortForwardList(c, "clusteruser123")
	assert.Empty(t, resultWithUser, "user-specific key must not return entries stored under base cluster key")
}

// TestGetPortForwardList_DoesNotMatchClusterNamePrefix locks in a fix for a cross-cluster leak
// in the persistent cache's own key scheme (portforwardKeyGenerator/getPortForwardList), the
// same ambiguity already fixed for the live-forward registry (livePortForwardKey) elsewhere in
// this file: without a delimiter, cluster "prod" is a textual prefix of "prod-eu"'s keys, so a
// request naming only "prod" would also return "prod-eu"'s port-forwards (pod/namespace/service
// names leaked across a cluster boundary).
func TestGetPortForwardList_DoesNotMatchClusterNamePrefix(t *testing.T) {
	c := cache.New[interface{}]()

	portforwardstore(c, portForward{ID: "pf-prod", Cluster: "prod", Pod: "web", Status: RUNNING})
	portforwardstore(c, portForward{ID: "pf-prod-eu", Cluster: "prod-eu", Pod: "web-eu", Status: RUNNING})

	result := getPortForwardList(c, "prod")

	require.Len(t, result, 1, "a same-prefixed, unrelated cluster's port-forwards must not be included")
	assert.Equal(t, "pf-prod", result[0].ID)
}

// TestGetPortForwardByID_DoesNotMatchClusterIDConcatenation is the by-ID counterpart: distinct
// (cluster, id) pairs that concatenate to the same string without a delimiter (cluster "prod" +
// id "1x" vs. cluster "prod1" + id "x") must not collide onto the same cache entry.
func TestGetPortForwardByID_DoesNotMatchClusterIDConcatenation(t *testing.T) {
	c := cache.New[interface{}]()

	portforwardstore(c, portForward{ID: "1x", Cluster: "prod", Pod: "pod-a", Status: RUNNING})
	portforwardstore(c, portForward{ID: "x", Cluster: "prod1", Pod: "pod-b", Status: RUNNING})

	got, err := getPortForwardByID(c, "prod", "1x")
	require.NoError(t, err)
	assert.Equal(t, "pod-a", got.Pod, "must return cluster \"prod\"'s own record, not cluster \"prod1\"'s")

	got, err = getPortForwardByID(c, "prod1", "x")
	require.NoError(t, err)
	assert.Equal(t, "pod-b", got.Pod)
}

// TestGetPortForwardByID_UserIDKeyIsolation verifies that getPortForwardByID
// uses the correct key when a user ID is part of the cluster name.
func TestGetPortForwardByID_UserIDKeyIsolation(t *testing.T) {
	c := cache.New[interface{}]()

	// Seed a portforward under the base cluster key.
	pf := portForward{ID: "pf-2", Cluster: "cluster", Pod: "api", Namespace: "prod", Status: RUNNING}
	portforwardstore(c, pf)

	// Lookup with the base cluster key — should succeed.
	found, err := getPortForwardByID(c, "cluster", "pf-2")
	require.NoError(t, err)
	assert.Equal(t, "pf-2", found.ID)

	// Lookup with a user-specific key — should fail.
	_, err = getPortForwardByID(c, "clusteruser456", "pf-2")
	assert.Error(t, err, "user-specific key must not find entries stored under base cluster key")
}

// TestGetPortForwardsHandler_UserIDKeyIsolation uses the exported HTTP handler
// to verify that a different context key causes a different cache lookup.
func TestGetPortForwardsHandler_UserIDKeyIsolation(t *testing.T) {
	c := cache.New[interface{}]()

	// Seed a portforward under the base cluster key.
	pf := portForward{ID: "pf-3", Cluster: "cluster", Pod: "nginx", Namespace: "default", Status: RUNNING}
	portforwardstore(c, pf)

	// Request with the base cluster context key — should return the seeded entry.
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward/list", nil)
	r = mux.SetURLVars(r, map[string]string{"clusterName": "cluster"})

	GetPortForwards(c, "cluster", nil, w, r)

	res := w.Result()

	defer func() { _ = res.Body.Close() }()

	assert.Equal(t, http.StatusOK, res.StatusCode)

	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	assert.Contains(t, string(body), "pf-3")

	// Request with a user-specific context key — should return empty list.
	w2 := httptest.NewRecorder()
	r2 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward/list", nil)
	r2 = mux.SetURLVars(r2, map[string]string{"clusterName": "cluster"})

	GetPortForwards(c, "clusteruser999", nil, w2, r2)

	res2 := w2.Result()

	defer func() { _ = res2.Body.Close() }()

	assert.Equal(t, http.StatusOK, res2.StatusCode)

	body2, err := io.ReadAll(res2.Body)
	require.NoError(t, err)
	assert.Equal(t, "[]\n", string(body2), "user-specific query must not return entries stored under base cluster key")
}

// TestGetPortForwardByIDHandler_UserIDKeyIsolation uses the exported HTTP handler
// to verify that a different context key causes a different cache lookup.
func TestGetPortForwardByIDHandler_UserIDKeyIsolation(t *testing.T) {
	c := cache.New[interface{}]()

	// Seed a portforward under the base cluster key.
	pf := portForward{ID: "pf-4", Cluster: "cluster", Pod: "redis", Namespace: "cache", Status: RUNNING}
	portforwardstore(c, pf)

	// Request with the base cluster context key — should find the entry.
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?id=pf-4", nil)
	r = mux.SetURLVars(r, map[string]string{"clusterName": "cluster"})
	r.URL = &url.URL{RawQuery: "id=pf-4"}

	GetPortForwardByID(c, "cluster", nil, w, r)

	res := w.Result()

	defer func() { _ = res.Body.Close() }()

	assert.Equal(t, http.StatusOK, res.StatusCode)

	// Request with a user-specific context key — should NOT find it.
	w2 := httptest.NewRecorder()
	r2 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?id=pf-4", nil)
	r2 = mux.SetURLVars(r2, map[string]string{"clusterName": "cluster"})
	r2.URL = &url.URL{RawQuery: "id=pf-4"}

	GetPortForwardByID(c, "clusteruser999", nil, w2, r2)

	res2 := w2.Result()

	defer func() { _ = res2.Body.Close() }()

	assert.Equal(t, http.StatusNotFound, res2.StatusCode,
		"user-specific lookup must not find entries under base cluster key")
}

func TestGetPortForwardByIDHandler_ReturnsRouteClusterName(t *testing.T) {
	c := cache.New[interface{}]()
	contextKey := "cluster\x00user"

	pf := portForward{
		ID: "pf-context-key", Cluster: contextKey, cacheKey: contextKey,
		Pod: "redis", Namespace: "cache", Status: RUNNING,
	}
	portforwardstore(c, pf)

	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?id=pf-context-key", nil)
	r = mux.SetURLVars(r, map[string]string{"clusterName": "cluster"})
	r.URL = &url.URL{RawQuery: "id=pf-context-key"}

	GetPortForwardByID(c, contextKey, nil, w, r)

	res := w.Result()
	defer func() { _ = res.Body.Close() }()

	require.Equal(t, http.StatusOK, res.StatusCode)

	var response struct {
		Cluster string `json:"cluster"`
	}

	require.NoError(t, json.NewDecoder(res.Body).Decode(&response))
	assert.Equal(t, "cluster", response.Cluster)
}

func TestGetPortForwardByIDHandler_RejectsInvalidIDBeforeCacheLookup(t *testing.T) {
	c := cache.New[interface{}]()

	t.Cleanup(func() { assert.NoError(t, c.Close()) })

	// Even if a cache entry exists under an invalid ID, validation must reject it with 400.
	pf := portForward{
		ID: "../bad", Cluster: "cluster", cacheKey: "cluster",
		Pod: "redis", Namespace: "cache", Status: RUNNING,
	}
	portforwardstore(c, pf)

	w := httptest.NewRecorder()
	rawQuery := url.Values{"id": {"../bad"}}.Encode()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/portforward?"+rawQuery, nil)
	r = mux.SetURLVars(r, map[string]string{"clusterName": "cluster"})

	GetPortForwardByID(c, "cluster", nil, w, r)

	res := w.Result()
	defer func() { _ = res.Body.Close() }()

	assert.Equal(t, http.StatusBadRequest, res.StatusCode)

	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	assert.Contains(t, string(body), "invalid portforward id")
	assert.NotContains(t, string(body), "../bad")
}

// TestStopOrDeletePortForwardHandler_UserIDKeyIsolation verifies that
// StopOrDeletePortForward uses the provided context key as the cache key.
func TestStopOrDeletePortForwardHandler_UserIDKeyIsolation(t *testing.T) {
	c := cache.New[interface{}]()

	// Seed a portforward under the base cluster key with a closeChan.
	ch := make(chan struct{}, 1)
	pf := portForward{ID: "pf-5", Cluster: "cluster", Pod: "app", Namespace: "ns", Status: RUNNING, closeChan: ch}
	portforwardstore(c, pf)

	// Try to stop with a user-specific context key — should fail because the key is different.
	payload, err := json.Marshal(map[string]interface{}{"id": "pf-5", "stopOrDelete": true})
	require.NoError(t, err)

	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/portforward", bytes.NewReader(payload))
	r = mux.SetURLVars(r, map[string]string{"clusterName": "cluster"})

	StopOrDeletePortForward(c, "clusteruser999", w, r)

	res := w.Result()

	defer func() { _ = res.Body.Close() }()

	assert.Equal(t, http.StatusNotFound, res.StatusCode,
		"stop request with user ID must not find entries stored under base cluster key")
}

// TestStartPortForward_DuplicateIDConflict verifies that StartPortForward
// returns a 409 Conflict if a port-forward with the same ID is already running.
func TestStartPortForward_DuplicateIDConflict(t *testing.T) {
	const (
		clusterName = "test-cluster"
		contextKey  = clusterName + "\x00user"
	)

	c := cache.New[interface{}]()
	kContext := &kubeconfig.Context{Name: contextKey}

	// Seed a running port-forward in the cache
	pf := portForward{
		ID:        "duplicate-id",
		Cluster:   clusterName,
		cacheKey:  contextKey,
		Pod:       "some-pod",
		Namespace: "default",
		Status:    RUNNING,
	}
	portforwardstore(c, pf)

	reqPayload := map[string]interface{}{
		"id":         "duplicate-id",
		"pod":        "another-pod",
		"namespace":  "default",
		"targetPort": "8080",
	}
	jsonReq, err := json.Marshal(reqPayload)
	require.NoError(t, err)

	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/portforward", bytes.NewReader(jsonReq))
	r.Header.Set("X-HEADLAMP-USER-ID", "user")
	r = mux.SetURLVars(r, map[string]string{"clusterName": clusterName})

	startPortForwardForOwner(kContext, c, false, nil, contextKey, contextKey, w, r)

	res := w.Result()

	defer func() { _ = res.Body.Close() }()

	assert.Equal(t, http.StatusConflict, res.StatusCode, "expected 409 Conflict for duplicate ID, but got something else")
}

// TestStartPortForward_ConcurrentRequests verifies the in-flight lock deterministically:
// G1 blocks in the upstream permission check while G2 gets a conflict.
//
//nolint:funlen // Long test function covering concurrent port-forwarding lock synchronization.
func TestStartPortForward_ConcurrentRequests(t *testing.T) {
	c := cache.New[interface{}]()

	entered, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	signal := sync.OnceFunc(func() { close(entered) })
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		signal()
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, err := w.Write([]byte(`{"apiVersion":"authorization.k8s.io/v1","kind":"SelfSubjectAccessReview",` +
			`"status":{"allowed":false}}`))
		assert.NoError(t, err)
	}))
	t.Cleanup(upstream.Close)
	t.Cleanup(unblock)

	kContext := &kubeconfig.Context{
		Name: "test-cluster", Cluster: &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
	}

	makeRequest := func() *httptest.ResponseRecorder {
		payload := map[string]interface{}{
			"id":         "concurrent-id",
			"pod":        "some-pod",
			"namespace":  "default",
			"targetPort": "8080",
			"port":       "8080",
		}

		body, err := json.Marshal(payload)
		require.NoError(t, err)

		w := httptest.NewRecorder()
		r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/portforward", bytes.NewReader(body))
		r = mux.SetURLVars(r, map[string]string{"clusterName": "test-cluster"})

		startPortForwardForOwner(kContext.Copy(), c, false, nil, "test-cluster", "test-cluster", w, r)

		return w
	}

	// Separate WaitGroups: wg2 lets us wait for G2 alone while G1 is still blocked.
	var (
		wg1, wg2 sync.WaitGroup
		rec      [2]*httptest.ResponseRecorder
	)

	wg1.Add(1)

	go func() {
		defer wg1.Done()

		rec[0] = makeRequest()
	}()

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first request to enter the permission check")
	}

	wg2.Add(1)

	go func() {
		defer wg2.Done()

		rec[1] = makeRequest()
	}()

	wg2.Wait()
	unblock()
	wg1.Wait()

	res0 := rec[0].Result()
	defer func() { _ = res0.Body.Close() }()

	res1 := rec[1].Result()
	defer func() { _ = res1.Body.Close() }()

	statusCodes := []int{res0.StatusCode, res1.StatusCode}

	conflicts := 0

	for _, sc := range statusCodes {
		if sc == http.StatusConflict {
			conflicts++
		}
	}

	assert.Equal(t, 1, conflicts, "expected exactly one 409 Conflict from the in-flight lock")
	assert.Contains(t, statusCodes, http.StatusInternalServerError,
		"expected the winning request to return 500 for denied permission")
}

func newTestClientset(t *testing.T, handler http.HandlerFunc) *kubernetes.Clientset {
	t.Helper()

	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	require.NoError(t, err)

	return cs
}

func assertPortForwardSSAR(t *testing.T, gotMethod, gotPath string, gotBody []byte, readErr error) {
	t.Helper()

	require.NoError(t, readErr)
	assert.Equal(t, http.MethodPost, gotMethod)
	assert.Equal(t, "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", gotPath)

	var gotSSAR authv1.SelfSubjectAccessReview

	_, _, err := scheme.Codecs.UniversalDeserializer().Decode(gotBody, nil, &gotSSAR)
	require.NoError(t, err)
	assert.Equal(t, &authv1.ResourceAttributes{
		Namespace:   "default",
		Verb:        "create",
		Group:       "",
		Resource:    "pods",
		Subresource: "portforward",
		Name:        "web-0",
	}, gotSSAR.Spec.ResourceAttributes)
}

func TestCheckPortForwardPermission(t *testing.T) {
	tests := []struct {
		name    string
		status  int
		body    string
		wantErr string
	}{
		{
			name:   "allowed",
			status: http.StatusCreated,
			body:   `{"status":{"allowed":true}}`,
		},
		{
			name:    "denied with reason",
			status:  http.StatusCreated,
			body:    `{"status":{"allowed":false,"reason":"forbidden by policy"}}`,
			wantErr: "access denied: forbidden by policy",
		},
		{
			name:    "denied without reason",
			status:  http.StatusCreated,
			body:    `{"status":{"allowed":false}}`,
			wantErr: "access denied: insufficient permissions",
		},
		{
			name:    "api error",
			status:  http.StatusInternalServerError,
			body:    `{"kind":"Status","status":"Failure","code":500}`,
			wantErr: "failed to check permissions",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var (
				gotMethod, gotPath string
				gotBody            []byte
				readErr            error
			)

			cs := newTestClientset(t, func(w http.ResponseWriter, r *http.Request) {
				gotMethod, gotPath = r.Method, r.URL.Path
				gotBody, readErr = io.ReadAll(r.Body)

				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})

			if err := checkPortForwardPermission(cs, "default", "web-0"); tc.wantErr == "" {
				assert.NoError(t, err)
			} else {
				require.ErrorContains(t, err, tc.wantErr)
			}

			assertPortForwardSSAR(t, gotMethod, gotPath, gotBody, readErr)
		})
	}
}

func TestGetKubeClientAndConfig(t *testing.T) {
	kCtx := &kubeconfig.Context{
		Name:        "demo",
		Cluster:     &api.Cluster{Server: "https://127.0.0.1:6443"},
		AuthInfo:    &api.AuthInfo{},
		KubeContext: &api.Context{Cluster: "demo", AuthInfo: "user"},
	}

	cs, rConf, err := getKubeClientAndConfig(kCtx, "tok-123")
	require.NoError(t, err)
	assert.NotNil(t, cs)
	assert.Equal(t, "tok-123", rConf.BearerToken)

	badCtx := &kubeconfig.Context{Name: "broken"}
	_, _, err = getKubeClientAndConfig(badCtx, "")
	require.Error(t, err)

	dynamicCtx := &kubeconfig.Context{
		Name:                 "dynamic",
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Cluster:              &api.Cluster{Server: "https://public.example.com"},
		AuthInfo:             &api.AuthInfo{TokenFile: filepath.Join(t.TempDir(), "token")},
		KubeContext:          &api.Context{Cluster: "dynamic", AuthInfo: "user"},
	}
	_, _, err = getKubeClientAndConfig(dynamicCtx, "")
	require.ErrorContains(t, err, "token files")
}

func TestCheckIfPodIsRunning(t *testing.T) {
	now := v1.Now()
	tests := []struct {
		name    string
		pod     *corev1.Pod
		status  int
		wantErr string
	}{
		{
			name: "running pod",
			pod:  &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		},
		{
			name: "terminating pod",
			pod: &corev1.Pod{
				ObjectMeta: v1.ObjectMeta{DeletionTimestamp: &now},
				Status:     corev1.PodStatus{Phase: corev1.PodRunning},
			},
			wantErr: "pod is terminating",
		},
		{
			name:    "pending pod",
			pod:     &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodPending}},
			wantErr: "pod is not running",
		},
		{
			name:    "api error",
			status:  http.StatusNotFound,
			wantErr: "not found",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cs := newTestClientset(t, func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")

				if tc.status != 0 {
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(
						`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"not found","reason":"NotFound","code":404}`,
					))

					return
				}

				_ = json.NewEncoder(w).Encode(tc.pod)
			})

			err := checkIfPodIsRunning(t.Context(), cs, "default", "web-0")
			if tc.wantErr == "" {
				assert.NoError(t, err)
			} else {
				require.ErrorContains(t, err, tc.wantErr)
			}
		})
	}
}

func TestInitPortForwarder(t *testing.T) {
	fwd, stopChan, readyChan, errOut, err := initPortForwarder(
		&rest.Config{Host: "https://127.0.0.1:6443"}, "default", "web-0", "8080:80", "80",
	)
	require.NoError(t, err)
	assert.NotNil(t, fwd)
	assert.NotNil(t, stopChan)
	assert.NotNil(t, readyChan)
	assert.NotNil(t, errOut)

	fwd, stopChan, readyChan, errOut, err = initPortForwarder(
		&rest.Config{Host: "://bad"}, "default", "web-0", "8080:80", "80",
	)
	require.Error(t, err)
	assert.Nil(t, fwd)
	assert.Nil(t, stopChan)
	assert.Nil(t, readyChan)
	assert.Nil(t, errOut)
}

func TestHandlePortForwardReadinessBranches(t *testing.T) {
	logParams := map[string]string{"id": "pf-r"}

	t.Run("stderr on readyChan returns error", func(t *testing.T) {
		c := cache.New[interface{}]()
		pf := &portForward{ID: "pf-r", mu: &sync.Mutex{}, closeChan: make(chan struct{})}
		readyChan := make(chan struct{})
		close(readyChan)

		err := handlePortForwardReadiness(c, pf, readyChan, bytes.NewBufferString("bind failed"),
			logParams, make(chan error))
		require.ErrorContains(t, err, "bind failed")
	})

	t.Run("closed forwardErrChan returns error", func(t *testing.T) {
		c := cache.New[interface{}]()
		pf := &portForward{ID: "pf-r", mu: &sync.Mutex{}, closeChan: make(chan struct{})}
		errChan := make(chan error)
		close(errChan)

		err := handlePortForwardReadiness(c, pf, make(chan struct{}), &bytes.Buffer{}, logParams, errChan)
		require.ErrorContains(t, err, "stopped before ready")
	})

	t.Run("closeChan stops running portforward", func(t *testing.T) {
		c := cache.New[interface{}]()
		closeChan := make(chan struct{})
		close(closeChan)

		pf := &portForward{ID: "pf-r", Status: RUNNING, mu: &sync.Mutex{}, closeChan: closeChan}
		err := handlePortForwardReadiness(c, pf, make(chan struct{}), &bytes.Buffer{}, logParams, make(chan error))
		require.ErrorContains(t, err, "stopped before becoming ready")
		assert.Equal(t, STOPPED, pf.Status)
	})
}

func TestHandlePodCheckAndReconnect(t *testing.T) {
	t.Run("running pod continues monitoring", func(t *testing.T) {
		cs := newTestClientset(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodRunning}})
		})
		pf := &portForward{ID: "pf-1", Pod: "web-0", Namespace: "default", mu: &sync.Mutex{}, closeChan: make(chan struct{})}
		assert.False(t, handlePodCheck(cs, cache.New[interface{}](), pf, map[string]string{"id": "pf-1"}))
	})

	t.Run("direct pod stops when unavailable", func(t *testing.T) {
		cs := newTestClientset(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","status":"Failure","reason":"NotFound","code":404}`))
		})
		c := cache.New[interface{}]()
		pf := &portForward{ID: "pf-2", Pod: "web-0", Namespace: "default", mu: &sync.Mutex{}, closeChan: make(chan struct{})}
		assert.True(t, handlePodCheck(cs, c, pf, map[string]string{"id": "pf-2"}))
		assert.Equal(t, STOPPED, pf.Status)
	})

	t.Run("ECONNREFUSED continues monitoring", func(t *testing.T) {
		rConf := &rest.Config{
			Host:      "http://127.0.0.1:1",
			Transport: roundTripperFunc(func(*http.Request) (*http.Response, error) { return nil, syscall.ECONNREFUSED }),
		}
		cs, err := kubernetes.NewForConfig(rConf)
		require.NoError(t, err)

		pf := &portForward{ID: "pf-3", Pod: "web-0", Namespace: "default", mu: &sync.Mutex{}, closeChan: make(chan struct{})}
		assert.False(t, handlePodCheck(cs, cache.New[interface{}](), pf, map[string]string{"id": "pf-3"}))
	})

	t.Run("tryReconnectOnce aborts without rConf and attemptReconnect cancels on closeChan", func(t *testing.T) {
		cs := newTestClientset(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&discoveryv1.EndpointSliceList{
				Items: []discoveryv1.EndpointSlice{{
					Endpoints: []discoveryv1.Endpoint{{
						TargetRef: &corev1.ObjectReference{Kind: "Pod", Name: "web-1", Namespace: "default"},
					}},
				}},
			})
		})
		c := cache.New[interface{}]()
		closeChan := make(chan struct{})
		close(closeChan)

		pf := &portForward{
			ID: "pf-4", Service: "svc", ServiceNamespace: "default",
			mu: &sync.Mutex{}, closeChan: closeChan,
		}
		ok, abort := tryReconnectOnce(cs, c, pf, map[string]string{"id": "pf-4"})
		assert.False(t, ok)
		assert.True(t, abort)
		assert.False(t, attemptReconnect(cs, c, pf))
	})
}

func TestTryReconnectOnceInitFailure(t *testing.T) {
	ready := true
	cs := newTestClientset(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(&discoveryv1.EndpointSliceList{
			Items: []discoveryv1.EndpointSlice{{
				Endpoints: []discoveryv1.Endpoint{{
					Conditions: discoveryv1.EndpointConditions{Ready: &ready},
					TargetRef:  &corev1.ObjectReference{Kind: "Pod", Name: "web-1", Namespace: "default"},
				}},
			}},
		})
	})
	c := cache.New[interface{}]()
	pf := &portForward{
		ID: "pf-5", Cluster: "c1", Pod: "web-0", Namespace: "default",
		Service: "svc", ServiceNamespace: "default",
		Port: "8080", TargetPort: "80",
		rConf: &rest.Config{Host: "://bad"},
		mu:    &sync.Mutex{}, closeChan: make(chan struct{}),
	}

	ok, abort := tryReconnectOnce(cs, c, pf, map[string]string{"id": "pf-5"})
	assert.False(t, ok)
	assert.False(t, abort)
	assert.Equal(t, RECONNECTING, pf.Status)
	assert.Equal(t, "web-0", pf.Pod)

	cached, err := getPortForwardByID(c, "c1", "pf-5")
	require.NoError(t, err)
	assert.Equal(t, RECONNECTING, cached.Status)
}

func TestTryReconnectOnceSwapsPodAndCloseChan(t *testing.T) {
	ready := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/apis/discovery.k8s.io/v1/namespaces/default/endpointslices" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&discoveryv1.EndpointSliceList{
				Items: []discoveryv1.EndpointSlice{{
					Endpoints: []discoveryv1.Endpoint{{
						Conditions: discoveryv1.EndpointConditions{Ready: &ready},
						TargetRef:  &corev1.ObjectReference{Kind: "Pod", Name: "web-1", Namespace: "ns-2"},
					}},
				}},
			})

			return
		}

		http.Error(w, "upgrade failed", http.StatusBadRequest)
	}))
	t.Cleanup(srv.Close)

	rConf := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(rConf)
	require.NoError(t, err)

	c := cache.New[interface{}]()
	oldCloseChan := make(chan struct{})
	pf := &portForward{
		ID: "pf-6", Cluster: "c1", Pod: "web-0", Namespace: "default",
		Service: "svc", ServiceNamespace: "default", Port: "0", TargetPort: "80",
		rConf: rConf, mu: &sync.Mutex{}, closeChan: oldCloseChan,
	}

	ok, abort := tryReconnectOnce(cs, c, pf, map[string]string{"id": "pf-6"})
	assert.False(t, ok)
	assert.False(t, abort)
	assert.Equal(t, "web-1", pf.Pod)
	assert.Equal(t, "ns-2", pf.Namespace)
	assert.Equal(t, RECONNECTING, pf.Status)

	select {
	case <-oldCloseChan:
	default:
		t.Fatal("expected old closeChan to be closed after initPortForwarder")
	}

	pf.mu.Lock()
	newCloseChan := pf.closeChan
	pf.mu.Unlock()
	require.NotNil(t, newCloseChan)

	select {
	case <-newCloseChan:
		t.Fatal("expected fresh closeChan to remain open for subsequent retries")
	default:
	}

	cached, err := getPortForwardByID(c, "c1", "pf-6")
	require.NoError(t, err)
	assert.Equal(t, RECONNECTING, cached.Status)
	assert.Equal(t, "web-1", cached.Pod)
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// ---------------------------------------------------------------------------
// resolveServicePod tests (EndpointSlice-based)
// ---------------------------------------------------------------------------

func TestResolveServicePod_ReturnsReadyPod(t *testing.T) {
	t.Parallel()

	ready := true
	slice := &discoveryv1.EndpointSlice{
		ObjectMeta: v1.ObjectMeta{
			Name:      "my-service-abc",
			Namespace: "default",
			Labels:    map[string]string{discoveryv1.LabelServiceName: "my-service"},
		},
		Endpoints: []discoveryv1.Endpoint{
			{
				Conditions: discoveryv1.EndpointConditions{Ready: &ready},
				TargetRef: &corev1.ObjectReference{
					Kind:      "Pod",
					Name:      "my-pod-abc",
					Namespace: "default",
				},
			},
		},
	}

	clientset := fake.NewClientset(slice)

	podName, podNamespace, err := resolveServicePod(context.Background(), clientset, "default", "my-service")
	require.NoError(t, err)
	assert.Equal(t, "my-pod-abc", podName)
	assert.Equal(t, "default", podNamespace)
}

func TestResolveServicePod_NoReadyEndpoints(t *testing.T) {
	t.Parallel()

	notReady := false
	slice := &discoveryv1.EndpointSlice{
		ObjectMeta: v1.ObjectMeta{
			Name:      "my-service-abc",
			Namespace: "default",
			Labels:    map[string]string{discoveryv1.LabelServiceName: "my-service"},
		},
		Endpoints: []discoveryv1.Endpoint{
			{
				Conditions: discoveryv1.EndpointConditions{Ready: &notReady},
				TargetRef: &corev1.ObjectReference{
					Kind:      "Pod",
					Name:      "my-pod-abc",
					Namespace: "default",
				},
			},
		},
	}

	clientset := fake.NewClientset(slice)

	_, _, err := resolveServicePod(context.Background(), clientset, "default", "my-service")
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "no ready endpoints")
}

func TestResolveServicePod_ServiceNotFound(t *testing.T) {
	t.Parallel()

	clientset := fake.NewClientset()

	_, _, err := resolveServicePod(context.Background(), clientset, "default", "nonexistent-service")
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "no ready endpoints")
}

func TestResolveServicePod_SkipsNonPodTargetRef(t *testing.T) {
	t.Parallel()

	ready := true
	slice := &discoveryv1.EndpointSlice{
		ObjectMeta: v1.ObjectMeta{
			Name:      "my-service-abc",
			Namespace: "default",
			Labels:    map[string]string{discoveryv1.LabelServiceName: "my-service"},
		},
		Endpoints: []discoveryv1.Endpoint{
			{
				Conditions: discoveryv1.EndpointConditions{Ready: &ready},
				TargetRef: &corev1.ObjectReference{
					Kind: "Node",
					Name: "some-node",
				},
			},
		},
	}

	clientset := fake.NewClientset(slice)

	_, _, err := resolveServicePod(context.Background(), clientset, "default", "my-service")
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "no ready endpoints")
}

func TestResolveServicePod_MultipleSlices(t *testing.T) {
	t.Parallel()

	ready := true
	slice1 := &discoveryv1.EndpointSlice{
		ObjectMeta: v1.ObjectMeta{
			Name:      "my-service-aaa",
			Namespace: "production",
			Labels:    map[string]string{discoveryv1.LabelServiceName: "my-service"},
		},
		Endpoints: []discoveryv1.Endpoint{
			{
				Conditions: discoveryv1.EndpointConditions{Ready: &ready},
				TargetRef:  nil, // no target ref
			},
		},
	}

	slice2 := &discoveryv1.EndpointSlice{
		ObjectMeta: v1.ObjectMeta{
			Name:      "my-service-bbb",
			Namespace: "production",
			Labels:    map[string]string{discoveryv1.LabelServiceName: "my-service"},
		},
		Endpoints: []discoveryv1.Endpoint{
			{
				Conditions: discoveryv1.EndpointConditions{Ready: &ready},
				TargetRef: &corev1.ObjectReference{
					Kind:      "Pod",
					Name:      "backend-pod-xyz",
					Namespace: "production",
				},
			},
		},
	}

	clientset := fake.NewClientset(slice1, slice2)

	podName, podNamespace, err := resolveServicePod(context.Background(), clientset, "production", "my-service")
	require.NoError(t, err)
	assert.Equal(t, "backend-pod-xyz", podName)
	assert.Equal(t, "production", podNamespace)
}

func TestStartPortForward_OpenChunkedBodyTimeout(t *testing.T) {
	origTimeout := portForwardBodyReadTimeout
	portForwardBodyReadTimeout = 50 * time.Millisecond

	t.Cleanup(func() {
		portForwardBodyReadTimeout = origTimeout
	})

	ch := cache.New[interface{}]()

	t.Cleanup(func() { assert.NoError(t, ch.Close()) })

	upstream := newPortForwardTestAPI(t)
	store := portForwardTestStore(t, upstream.server.URL)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = mux.SetURLVars(r, map[string]string{"clusterName": "shared"})
		StartPortForward(store, ch, false, nil, "shared", w, r)
	}))
	defer srv.Close()

	pr, pw := io.Pipe()
	defer func() { _ = pw.Close() }()

	go func() {
		_, _ = io.WriteString(pw, `{"namespace":"default","pod":"my-pod","targetPort":"8080"}`)
	}()

	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL, pr)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer alice")

	client := &http.Client{Timeout: 5 * time.Second}

	resp, err := client.Do(req)
	require.NoError(t, err)

	defer func() { _ = resp.Body.Close() }()

	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
}
