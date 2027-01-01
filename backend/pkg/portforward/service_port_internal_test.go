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
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

func servicePortSlice(name, pod string, port int32) *discoveryv1.EndpointSlice {
	return &discoveryv1.EndpointSlice{
		ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "team",
			Labels: map[string]string{discoveryv1.LabelServiceName: "web"},
		},
		Ports: []discoveryv1.EndpointPort{{Name: ptr.To("http"), Port: ptr.To(port)}},
		Endpoints: []discoveryv1.Endpoint{{
			Conditions: discoveryv1.EndpointConditions{Ready: ptr.To(true)},
			TargetRef:  &corev1.ObjectReference{Kind: "Pod", Name: pod, Namespace: "team"},
		}},
	}
}

func TestTryReconnectOnceRefreshesServiceTargetPort(t *testing.T) {
	var replacementPort atomic.Int32
	replacementPort.Store(9090)

	requestedPorts := make(chan string, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/discovery.k8s.io/v1/namespaces/team/endpointslices" {
			w.Header().Set("Content-Type", "application/json")
			err := json.NewEncoder(w).Encode(discoveryv1.EndpointSliceList{
				Items: []discoveryv1.EndpointSlice{*servicePortSlice("web-new", "new-pod", replacementPort.Load())},
			})
			assert.NoError(t, err)

			return
		}

		if r.URL.Path == "/api/v1/namespaces/team/pods/new-pod/portforward" {
			requestedPorts <- r.URL.Query().Get("ports")
		}

		http.Error(w, "stop after recording the upgrade request", http.StatusBadRequest)
	}))
	t.Cleanup(upstream.Close)

	conf := &rest.Config{Host: upstream.URL}
	client, err := kubernetes.NewForConfig(conf)
	require.NoError(t, err)

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, sessions.Close()) })

	pf := &portForward{
		mu: &sync.Mutex{}, ID: "service-forward", cacheKey: "cluster", closeChan: make(chan struct{}),
		Pod: "old-pod", Namespace: "team", Service: "web", ServiceNamespace: "team", servicePortName: ptr.To("http"),
		Port: "0", TargetPort: "8080", Status: RECONNECTING, rConf: conf,
	}

	for _, port := range []string{"9090", "10080"} {
		ok, abort := tryReconnectOnce(client, sessions, pf, map[string]string{"id": pf.ID})
		assert.False(t, ok) // The test upstream deliberately rejects the upgrade.
		assert.False(t, abort)

		select {
		case requested := <-requestedPorts:
			assert.Equal(t, port, requested)
		default:
			t.Fatal("replacement Pod did not receive a port-forward request")
		}

		assert.Equal(t, port, pf.TargetPort)
		assert.Equal(t, "new-pod", pf.Pod)
		cached, err := getPortForwardByID(sessions, "cluster", pf.ID)
		require.NoError(t, err)
		assert.Equal(t, port, cached.TargetPort)
		require.NotNil(t, cached.servicePortName)
		assert.Equal(t, "http", *cached.servicePortName)
		replacementPort.Store(10080)
	}
}

func TestServicePortNameForPod(t *testing.T) {
	original := servicePortSlice("original", "old-pod", 8080)
	replacement := servicePortSlice("replacement", "new-pod", 9090)
	unrelated := servicePortSlice("other-service", "old-pod", 8080)
	unrelated.Labels[discoveryv1.LabelServiceName] = "other"
	unrelated.Ports[0].Name = ptr.To("other")
	duplicate := original.DeepCopy()
	duplicate.Name = "dual-stack"
	ambiguous := original.DeepCopy()
	ambiguous.Ports = append(ambiguous.Ports, discoveryv1.EndpointPort{Name: ptr.To("metrics"), Port: ptr.To(int32(8080))})
	unnamed := original.DeepCopy()
	unnamed.Ports[0].Name = nil
	unnamed.Endpoints[0].TargetRef.Namespace = ""
	wrongNamespace := original.DeepCopy()
	wrongNamespace.Endpoints[0].TargetRef.Namespace = "elsewhere"
	udp := original.DeepCopy()
	udp.Ports[0].Protocol = ptr.To(corev1.ProtocolUDP)

	tests := []struct {
		name     string
		slices   []*discoveryv1.EndpointSlice
		wantName string
		wantErr  string
	}{
		{"original Pod during rollout", []*discoveryv1.EndpointSlice{replacement, original, unrelated}, "http", ""},
		{"dual-stack duplicate", []*discoveryv1.EndpointSlice{original, duplicate}, "http", ""},
		{"unnamed port and implicit namespace", []*discoveryv1.EndpointSlice{unnamed}, "", ""},
		{"ambiguous port", []*discoveryv1.EndpointSlice{ambiguous}, "", "matches multiple ports"},
		{"wrong Pod", []*discoveryv1.EndpointSlice{replacement}, "", "no service port matches"},
		{"wrong namespace", []*discoveryv1.EndpointSlice{wrongNamespace}, "", "no service port matches"},
		{"UDP port", []*discoveryv1.EndpointSlice{udp}, "", "no service port matches"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			objects := make([]runtime.Object, len(tt.slices))
			for i, slice := range tt.slices {
				objects[i] = slice.DeepCopy()
			}

			client := fake.NewClientset(objects...)

			name, err := servicePortNameForPod(client, portForwardRequest{
				Service: "web", ServiceNamespace: "team", Namespace: "team", Pod: "old-pod", TargetPort: "8080",
			})
			if tt.wantErr != "" {
				require.ErrorContains(t, err, tt.wantErr)
				return
			}

			require.NoError(t, err)
			assert.Equal(t, tt.wantName, name)
		})
	}
}

func TestResolveServicePodSelectsCurrentPort(t *testing.T) {
	tests := []struct {
		name string
		port discoveryv1.EndpointPort
	}{
		{"missing port", discoveryv1.EndpointPort{Name: ptr.To("http")}},
		{"zero port", discoveryv1.EndpointPort{Name: ptr.To("http"), Port: ptr.To(int32(0))}},
		{"invalid port", discoveryv1.EndpointPort{Name: ptr.To("http"), Port: ptr.To(int32(65536))}},
		{"UDP port", discoveryv1.EndpointPort{
			Name: ptr.To("http"), Port: ptr.To(int32(9090)), Protocol: ptr.To(corev1.ProtocolUDP),
		}},
		{"different Service port", discoveryv1.EndpointPort{Name: ptr.To("metrics"), Port: ptr.To(int32(8080))}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ineligible := servicePortSlice("a-ineligible", "wrong-pod", 8080)
			ineligible.Ports = []discoveryv1.EndpointPort{tt.port}
			replacement := servicePortSlice("b-replacement", "new-pod", 9090)
			replacement.Ports = append([]discoveryv1.EndpointPort{
				{Name: ptr.To("metrics"), Port: ptr.To(int32(8080))},
			}, replacement.Ports...)
			client := fake.NewClientset(ineligible, replacement)

			pod, namespace, port, err := resolveServicePod(client, "team", "web", ptr.To("http"))
			require.NoError(t, err)
			assert.Equal(t, "new-pod", pod)
			assert.Equal(t, "team", namespace)
			assert.Equal(t, "9090", port)
		})
	}
}

func TestResolveServicePodDoesNotGuessMissingPort(t *testing.T) {
	slice := servicePortSlice("web", "new-pod", 8080)
	slice.Ports[0].Name = ptr.To("metrics")
	client := fake.NewClientset(slice)

	pod, _, _, err := resolveServicePod(client, "team", "web", ptr.To("http"))
	assert.Empty(t, pod)
	require.ErrorContains(t, err, "no ready endpoints")

	pod, _, _, err = resolveServicePod(client, "team", "web", nil)
	assert.Empty(t, pod)
	require.ErrorContains(t, err, "was not identified")
}

func TestServicePortDiscoveryErrors(t *testing.T) {
	client := fake.NewClientset()
	failure := errors.New("endpoint discovery unavailable")

	client.PrependReactor("list", "endpointslices", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, failure
	})
	_, err := servicePortNameForPod(client, portForwardRequest{Service: "web", ServiceNamespace: "team"})
	require.ErrorIs(t, err, failure)

	pod, _, _, err := resolveServicePod(client, "team", "web", ptr.To("http"))
	assert.Empty(t, pod)
	require.ErrorIs(t, err, failure)

	for _, action := range client.Actions() {
		assert.Equal(t, "team", action.GetNamespace())
		assert.Equal(t, "list", action.GetVerb())
	}
}
