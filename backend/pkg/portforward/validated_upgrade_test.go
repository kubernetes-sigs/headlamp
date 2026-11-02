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

package portforward //nolint:testpackage // Exercises unexported upgrade construction.

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"testing"
	"testing/synctest"
	"time"

	gwebsocket "github.com/gorilla/websocket"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/httpstream"                     //nolint:staticcheck // client-go compatibility test server.
	httpstreamspdy "k8s.io/apimachinery/pkg/util/httpstream/spdy" //nolint:staticcheck // client-go compatibility test server.
	"k8s.io/client-go/rest"
	clientportforward "k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"
)

func TestValidatedUpgradeTransportsUseConfigDialer(t *testing.T) {
	dialErr := errors.New("validated dialer called")
	config := &rest.Config{
		Host: "https://public.example",
		TLSClientConfig: rest.TLSClientConfig{
			Insecure: true,
		},
	}
	config.Dial = func(context.Context, string, string) (net.Conn, error) {
		return nil, dialErr
	}

	t.Run("SPDY", func(t *testing.T) {
		roundTripper, _, err := portForwardSPDYRoundTripperFor(config)
		require.NoError(t, err)
		request, err := http.NewRequestWithContext(
			t.Context(), http.MethodPost,
			"https://public.example/api/v1/namespaces/default/pods/p/portforward", nil)
		require.NoError(t, err)

		response, err := roundTripper.RoundTrip(request)
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}

		require.ErrorIs(t, err, dialErr)
	})

	t.Run("WebSocket", func(t *testing.T) {
		roundTripper, _, err := validatedWebSocketRoundTripperFor(config)
		require.NoError(t, err)
		request, err := http.NewRequestWithContext(
			t.Context(), http.MethodGet,
			"https://public.example/api/v1/namespaces/default/pods/p/portforward", nil)
		require.NoError(t, err)
		request.Header.Set("Sec-WebSocket-Protocol", "v5.channel.k8s.io")

		response, err := roundTripper.RoundTrip(request)
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}

		require.ErrorIs(t, err, dialErr)
	})
}

func TestValidatedSPDYUpgradeUsesDialAndAuthorization(t *testing.T) {
	testSPDYUpgrade(t, validatedUpgradeConfig(""))
}

func TestDefaultSPDYUpgradeUsesProxyAndAuthorization(t *testing.T) {
	config := validatedUpgradeConfig("")
	config.Dial = nil
	proxyCalled := false
	config.Proxy = func(*http.Request) (*url.URL, error) {
		proxyCalled = true
		return nil, nil
	}

	testSPDYUpgrade(t, config)
	require.True(t, proxyCalled)
}

func testSPDYUpgrade(t *testing.T, config *rest.Config) {
	t.Helper()

	var authorization string

	upgraded := make(chan httpstream.Connection, 1)
	upgrader := httpstreamspdy.NewResponseUpgrader()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		if _, err := httpstream.Handshake(
			r, w, []string{clientportforward.PortForwardProtocolV1Name},
		); err != nil {
			t.Errorf("SPDY handshake failed: %v", err)
			return
		}

		upgraded <- upgrader.UpgradeResponse(w, r, nil)
	}))
	t.Cleanup(server.Close)

	config.Host = server.URL
	roundTripper, streamUpgrader, err := portForwardSPDYRoundTripperFor(config)
	require.NoError(t, err)
	fullURL, err := url.Parse(
		server.URL + "/api/v1/namespaces/default/pods/pod/portforward")
	require.NoError(t, err)

	dialer := spdy.NewDialer(
		streamUpgrader, &http.Client{Transport: roundTripper}, http.MethodPost, fullURL)

	connection, protocol, err := dialer.Dial(clientportforward.PortForwardProtocolV1Name)
	require.NoError(t, err)
	require.Equal(t, clientportforward.PortForwardProtocolV1Name, protocol)

	_ = connection.Close()

	select {
	case serverConnection := <-upgraded:
		_ = serverConnection.Close()

		require.Equal(t, "Bearer connection-token", authorization)
	case <-time.After(time.Second):
		t.Fatal("SPDY server did not complete upgrade")
	}
}

func TestValidatedWebSocketUpgradeUsesDialAndAuthentication(t *testing.T) {
	authorization := ""
	wsUpgrader := gwebsocket.Upgrader{
		Subprotocols: []string{"v5.channel.k8s.io"},
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		conn, err := wsUpgrader.Upgrade(w, r, nil)
		require.NoError(t, err)
		require.NoError(t, conn.Close())
	}))
	t.Cleanup(server.Close)

	config := validatedUpgradeConfig(server.URL)
	roundTripper, holder, err := validatedWebSocketRoundTripperFor(config)
	require.NoError(t, err)
	request, err := http.NewRequestWithContext(
		t.Context(), http.MethodGet,
		server.URL+"/gateway/api/v1/namespaces/default/pods/pod/portforward", nil)
	require.NoError(t, err)
	request.Header.Set("Sec-WebSocket-Protocol", "v5.channel.k8s.io")

	response, err := roundTripper.RoundTrip(request)
	require.NoError(t, err)

	if response.Body != nil {
		_ = response.Body.Close()
	}

	require.NotNil(t, holder.Connection())
	_ = holder.Connection().Close()

	require.Equal(t, "Bearer connection-token", authorization)
}

func TestValidatedWebSocketRejectsUnnegotiatedSubprotocol(t *testing.T) {
	wsUpgrader := gwebsocket.Upgrader{
		Subprotocols: []string{"other.protocol"},
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := wsUpgrader.Upgrade(w, r, nil)
		require.NoError(t, err)

		_ = conn.Close()
	}))
	t.Cleanup(server.Close)

	config := validatedUpgradeConfig(server.URL)
	roundTripper, _, err := validatedWebSocketRoundTripperFor(config)
	require.NoError(t, err)
	request, err := http.NewRequestWithContext(
		t.Context(), http.MethodGet, server.URL+"/gateway", nil)
	require.NoError(t, err)
	request.Header.Set("Sec-WebSocket-Protocol", "expected.protocol")

	response, err := roundTripper.RoundTrip(request)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}

	require.Error(t, err)
}

func TestValidatedWebSocketUpgradeHasHandshakeTimeout(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(
		_ http.ResponseWriter, r *http.Request,
	) {
		close(started)
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)

	config := validatedUpgradeConfig(server.URL)
	roundTripper, _, err := validatedWebSocketRoundTripperForTimeout(
		config, 100*time.Millisecond)
	require.NoError(t, err)
	request, err := http.NewRequestWithContext(
		t.Context(), http.MethodGet, server.URL+"/gateway", nil)
	require.NoError(t, err)
	request.Header.Set("Sec-WebSocket-Protocol", "v5.channel.k8s.io")

	response, err := roundTripper.RoundTrip(request)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}

	require.Error(t, err)

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("stalled upgrade did not reach the server")
	}
}

func rejectedUpgradeServer(t *testing.T, method, body string) (string, <-chan struct{}) {
	t.Helper()

	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method {
			if method == http.MethodPost {
				t.Errorf("expected direct SPDY POST, got %s", r.Method)
			}

			w.WriteHeader(http.StatusBadRequest)

			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(body))
	}))
	closed := make(chan struct{}, 2)
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			closed <- struct{}{}
		}
	}
	server.Start()
	t.Cleanup(server.Close)

	return server.URL, closed
}

func TestPortForwardUpgradeNotFound(t *testing.T) {
	const (
		missingPod = `{"kind":"Status","apiVersion":"v1","reason":"NotFound","code":404,"message":"pod missing"}`
		proxyError = `{"code":404,"message":"route missing"}`
	)

	for _, tc := range []struct {
		name, method, body      string
		validated, wantNotFound bool
	}{
		{"validated WebSocket error survives failed fallback", http.MethodGet, missingPod, true, true},
		{"validated SPDY error closes the connection", http.MethodPost, missingPod, true, true},
		{"SPDY pod error closes the connection", http.MethodPost, missingPod, false, true},
		{"SPDY proxy error closes the connection", http.MethodPost, proxyError, false, false},
		{"validated proxy error", http.MethodGet, proxyError, true, false},
		{"proxy error", http.MethodGet, proxyError, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, closed := rejectedUpgradeServer(t, tc.method, tc.body)
			config := &rest.Config{Host: host}
			wantClosed := 1

			if tc.method == http.MethodGet {
				config.Host += "/gateway"
				wantClosed++ // Both WebSocket and fallback SPDY connections.
			}

			if tc.validated {
				config.Dial = (&net.Dialer{}).DialContext
			}

			forwarder, _, _, _, upgradeErr, err := initPortForwarder(config, "ns", "p", "0:80", "80")
			require.NoError(t, err)

			defer runtime.KeepAlive(forwarder) // A finalizer must not hide a leaked connection.

			require.Error(t, forwarder.ForwardPorts())

			select {
			case err := <-upgradeErr:
				require.True(t, tc.wantNotFound, "unexpected pod error: %v", err)
				require.Equal(t, http.StatusNotFound, statusCodeFromError(err))
			default:
				require.False(t, tc.wantNotFound, "lost the pod NotFound error")
			}

			for range wantClosed {
				select {
				case <-closed:
				case <-time.After(time.Second):
					t.Fatal("rejected upgrade left a connection open")
				}
			}
		})
	}
}

func TestValidatedWebSocketFallbackUsesSPDY(t *testing.T) {
	upgraded := make(chan httpstream.Connection, 1)
	spdyUpgrader := httpstreamspdy.NewResponseUpgrader()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") == "websocket" {
			http.Error(w, "websocket unavailable", http.StatusForbidden)
			return
		}

		if _, err := httpstream.Handshake(
			r, w, []string{clientportforward.PortForwardProtocolV1Name},
		); err != nil {
			t.Errorf("SPDY handshake failed: %v", err)
			return
		}

		upgraded <- spdyUpgrader.UpgradeResponse(w, r, nil)
	}))
	t.Cleanup(server.Close)

	config := validatedUpgradeConfig(server.URL)
	roundTripper, streamUpgrader, err := portForwardSPDYRoundTripperFor(config)
	require.NoError(t, err)
	fullURL, err := url.Parse(
		server.URL + "/gateway/api/v1/namespaces/default/pods/pod/portforward")
	require.NoError(t, err)

	dialer := buildPortForwardDialer(
		config, fullURL, streamUpgrader, roundTripper)

	connection, protocol, err := dialer.Dial(clientportforward.PortForwardProtocolV1Name)
	require.NoError(t, err)
	require.Equal(t, clientportforward.PortForwardProtocolV1Name, protocol)

	_ = connection.Close()

	select {
	case serverConnection := <-upgraded:
		_ = serverConnection.Close()
	case <-time.After(time.Second):
		t.Fatal("SPDY fallback did not complete")
	}
}

func TestValidatedSPDYOverWebSocketUpgradeUsesDialAndAuthorization(t *testing.T) {
	const protocol = "portforward.k8s.io"

	authorization := ""
	upgraded := make(chan httpstream.Connection, 1)
	wsUpgrader := gwebsocket.Upgrader{
		Subprotocols: []string{
			"SPDY/3.1+" + protocol,
		},
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		websocketConn, err := wsUpgrader.Upgrade(w, r, nil)
		require.NoError(t, err)

		tunnel := clientportforward.NewTunnelingConnection("server", websocketConn)
		connection, err := httpstreamspdy.NewServerConnection(tunnel, nil)
		require.NoError(t, err)

		upgraded <- connection
	}))
	t.Cleanup(server.Close)

	config := validatedUpgradeConfig(server.URL)
	fullURL, err := url.Parse(
		server.URL + "/gateway/api/v1/namespaces/default/pods/pod/portforward")
	require.NoError(t, err)
	dialer, err := newValidatedSPDYOverWebsocketDialer(fullURL, config)
	require.NoError(t, err)

	connection, selected, err := dialer.Dial(protocol)
	require.NoError(t, err)
	require.Equal(t, protocol, selected)

	_ = connection.Close()

	require.Equal(t, "Bearer connection-token", authorization)

	select {
	case serverConnection := <-upgraded:
		_ = serverConnection.Close()
	case <-time.After(time.Second):
		t.Fatal("SPDY-over-WebSocket server did not complete")
	}
}

func TestValidatedSPDYUpgradeHasHandshakeTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const handshakeTimeout = 100 * time.Millisecond

		// An in-memory connection lets synctest advance time only when the upgrade stalls.
		client, server := net.Pipe()
		defer func() { _ = client.Close() }()
		defer func() { _ = server.Close() }()

		config := validatedUpgradeConfig("http://public.example")
		config.Dial = func(context.Context, string, string) (net.Conn, error) {
			return client, nil
		}

		roundTripper, _, err := validatedSPDYRoundTripperForTimeout(config, handshakeTimeout)
		require.NoError(t, err)

		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()

		request, err := http.NewRequestWithContext(ctx, http.MethodPost,
			config.Host+"/api/v1/namespaces/default/pods/pod/portforward", nil)
		require.NoError(t, err)
		require.NoError(t, server.SetReadDeadline(time.Now().Add(time.Second)))

		start := time.Now()
		result := make(chan error, 1)

		go func() {
			response, err := roundTripper.RoundTrip(request)
			if response != nil && response.Body != nil {
				_ = response.Body.Close()
			}

			result <- err
		}()

		received, err := http.ReadRequest(bufio.NewReader(server))
		require.NoError(t, err, "SPDY upgrade must reach the server before it stalls")
		require.Equal(t, "SPDY/3.1", received.Header.Get("Upgrade"))

		var timeoutErr net.Error
		require.ErrorAs(t, <-result, &timeoutErr)
		require.True(t, timeoutErr.Timeout())
		require.Equal(t, handshakeTimeout, time.Since(start))
	})
}

func TestValidatedSPDYUpgradeBoundsDialByHandshakeTimeout(t *testing.T) {
	config := validatedUpgradeConfig("https://public.example")
	dialContext := make(chan context.Context, 1)
	config.Dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
		dialContext <- ctx

		<-ctx.Done()

		return nil, ctx.Err()
	}

	roundTripper, _, err := validatedSPDYRoundTripperForTimeout(
		config, 100*time.Millisecond)
	require.NoError(t, err)
	request, err := http.NewRequestWithContext(
		t.Context(), http.MethodPost,
		"https://public.example/api/v1/namespaces/default/pods/pod/portforward", nil)
	require.NoError(t, err)

	start := time.Now()
	response, err := roundTripper.RoundTrip(request)
	elapsed := time.Since(start)

	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}

	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Less(t, elapsed, time.Second)

	ctx := <-dialContext
	deadline, ok := ctx.Deadline()
	require.True(t, ok)
	require.WithinDuration(t, start.Add(100*time.Millisecond), deadline, 20*time.Millisecond)
}

// validatedUpgradeConfig returns a rest.Config for host with a bearer token,
// no TLS verification, no proxy and a plain dialer.
func validatedUpgradeConfig(host string) *rest.Config {
	return &rest.Config{
		Host:        host,
		BearerToken: "connection-token",
		TLSClientConfig: rest.TLSClientConfig{
			Insecure: true,
		},
		Proxy: func(*http.Request) (*url.URL, error) { return nil, nil },
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			var dialer net.Dialer

			return dialer.DialContext(ctx, network, address)
		},
	}
}
