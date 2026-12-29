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

package portforward //nolint:testpackage // Exercises the unexported forwarder setup.

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/httpstream"                     //nolint:staticcheck // client-go compatibility test server.
	httpstreamspdy "k8s.io/apimachinery/pkg/util/httpstream/spdy" //nolint:staticcheck // client-go compatibility test server.
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
	clientportforward "k8s.io/client-go/tools/portforward"
)

// nonLoopbackIPv4 returns an IPv4 address of this machine that is not a
// loopback address. Connections from Docker's published ports reach a
// container through such an address, never through its 127.0.0.1.
func nonLoopbackIPv4(t *testing.T) string {
	t.Helper()

	addrs, err := net.InterfaceAddrs()
	require.NoError(t, err)

	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if ok && !ipNet.IP.IsLoopback() && ipNet.IP.To4() != nil {
			return ipNet.IP.String()
		}
	}

	t.Skip("no non-loopback IPv4 address to connect through")

	return ""
}

// newPortForwardAPIServer starts a server that accepts the port-forward
// upgrade, so the forwarder gets far enough to open its local listener.
func newPortForwardAPIServer(t *testing.T) *rest.Config {
	t.Helper()

	upgrader := httpstreamspdy.NewResponseUpgrader()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := httpstream.Handshake(r, w, []string{clientportforward.PortForwardProtocolV1Name}); err != nil {
			return
		}

		conn := upgrader.UpgradeResponse(w, r, func(httpstream.Stream, <-chan struct{}) error { return nil })
		if conn != nil {
			<-conn.CloseChan()
		}
	}))
	t.Cleanup(server.Close)

	return &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
}

// The forwarder must listen on the address the request asks for, so a
// forward started from the Docker Desktop extension (address 0.0.0.0) can be
// reached through the container's published ports.
func TestPortForwardListensOnRequestedAddress(t *testing.T) {
	externalIP := nonLoopbackIPv4(t)
	rConf := newPortForwardAPIServer(t)

	for _, test := range []struct {
		address           string
		reachableExternal bool
	}{
		{address: "localhost", reachableExternal: false},
		{address: "0.0.0.0", reachableExternal: true},
	} {
		t.Run(test.address, func(t *testing.T) {
			forwarder, stopChan, readyChan, _, err := initPortForwarder(
				rConf, "default", "pod", "0:80", "80", test.address)
			require.NoError(t, err)

			forwardErr := make(chan error, 1)

			go func() {
				defer close(forwardErr)

				forwardErr <- forwarder.ForwardPorts()
			}()

			t.Cleanup(func() {
				close(stopChan)
				<-forwardErr
			})

			select {
			case <-readyChan:
			case err := <-forwardErr:
				t.Fatalf("port forward stopped before it was ready: %v", err)
			case <-time.After(10 * time.Second):
				t.Fatal("port forward did not become ready")
			}

			ports, err := forwarder.GetPorts()
			require.NoError(t, err)
			require.Len(t, ports, 1)

			localPort := strconv.Itoa(int(ports[0].Local))
			dialer := &net.Dialer{Timeout: 2 * time.Second}

			conn, err := dialer.DialContext(t.Context(), "tcp", net.JoinHostPort("127.0.0.1", localPort))
			require.NoError(t, err, "forward must be reachable on loopback")

			_ = conn.Close()

			conn, err = dialer.DialContext(t.Context(), "tcp", net.JoinHostPort(externalIP, localPort))
			if conn != nil {
				_ = conn.Close()
			}

			assert.Equal(t, test.reachableExternal, err == nil,
				"reachable through %s: got error %v", externalIP, err)
		})
	}
}

func TestPortForwardRequestValidateAddress(t *testing.T) {
	restore := SetAllInterfacesAllowed(true)
	t.Cleanup(restore)

	for _, test := range []struct {
		address string
		wantErr bool
	}{
		{address: ""},
		{address: "localhost"},
		{address: "127.0.0.1"},
		{address: "0.0.0.0"},
		{address: "10.0.0.5", wantErr: true},
		{address: "::", wantErr: true},
		{address: "example.com", wantErr: true},
	} {
		req := portForwardRequest{Namespace: "default", Pod: "pod", TargetPort: "80", Address: test.address}

		err := req.Validate()
		if test.wantErr {
			assert.ErrorContains(t, err, "invalid address", "address %q", test.address)
		} else {
			assert.NoError(t, err, "address %q", test.address)
		}
	}
}

// In-cluster, a forward on 0.0.0.0 would be reachable from other pods, so
// the backend refuses it before doing any work.
func TestStartPortForwardRejectsAllInterfacesWhenNotAllowed(t *testing.T) {
	restore := SetAllInterfacesAllowed(false)
	t.Cleanup(restore)

	kCtx := &kubeconfig.Context{
		Name:        "c1",
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://127.0.0.1:1"},
		AuthInfo:    &api.AuthInfo{Token: "tok"},
	}
	body := `{"namespace":"default","pod":"pod1","targetPort":"80","port":"30001","address":"0.0.0.0"}`
	rec := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/portforward",
		bytes.NewBufferString(body))

	startPortForwardForOwner(kCtx, cache.New[interface{}](), false, "c1", "c1", rec, req)

	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Contains(t, rec.Body.String(), "0.0.0.0")
}
