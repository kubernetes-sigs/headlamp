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
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	gwebsocket "github.com/gorilla/websocket"
	"k8s.io/apimachinery/pkg/util/httpstream"                     //nolint:staticcheck // client-go portforward still uses this API.
	httpstreamspdy "k8s.io/apimachinery/pkg/util/httpstream/spdy" //nolint:staticcheck // client-go portforward still returns this connection type.
	constants "k8s.io/apimachinery/pkg/util/portforward"
	"k8s.io/client-go/rest"
	clientportforward "k8s.io/client-go/tools/portforward"
	clienttransport "k8s.io/client-go/transport"
	"k8s.io/client-go/transport/spdy"
	clientwebsocket "k8s.io/client-go/transport/websocket"
	streamspdy "k8s.io/streaming/pkg/httpstream/spdy"
	"k8s.io/streaming/pkg/httpstream/wsstream"
)

func portForwardSPDYRoundTripperFor(
	config *rest.Config,
) (http.RoundTripper, spdy.Upgrader, error) {
	if config.Dial != nil {
		return validatedSPDYRoundTripperForTimeout(config, PortForwardReadinessTimeout)
	}

	tlsConfig, err := rest.TLSConfigFor(config)
	if err != nil {
		return nil, nil, err
	}

	proxy := config.Proxy
	if proxy == nil {
		proxy = http.ProxyFromEnvironment
	}

	dialer, err := httpstreamspdy.NewRoundTripperWithProxy(tlsConfig, proxy)
	if err != nil {
		return nil, nil, err
	}

	transport := &defaultSPDYRoundTripper{SpdyRoundTripper: dialer}
	wrapper, err := rest.HTTPWrappersForConfig(config, transport)

	return wrapper, podNotFoundUpgrader{transport}, err
}

// The pinned SPDY RoundTrip keeps its raw socket private and closes only the
// response body on a rejected upgrade. Use its proxy-aware Dial to own the socket.
type defaultSPDYRoundTripper struct {
	*httpstreamspdy.SpdyRoundTripper
	conn net.Conn
}

func (r *defaultSPDYRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.Header.Add(httpstream.HeaderConnection, httpstream.HeaderUpgrade)
	req.Header.Add(httpstream.HeaderUpgrade, httpstreamspdy.HeaderSpdy31)

	conn, err := r.Dial(req)
	if err != nil {
		return nil, err
	}

	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	// Match client-go's upgrade checks. A rejected response owns its socket
	// even if the HTTP client follows a redirect before calling NewConnection.
	if resp.StatusCode == http.StatusSwitchingProtocols &&
		strings.Contains(strings.ToLower(resp.Header.Get(httpstream.HeaderConnection)), "upgrade") &&
		strings.Contains(strings.ToLower(resp.Header.Get(httpstream.HeaderUpgrade)), "spdy/3.1") {
		r.conn = conn
	} else {
		resp.Body = struct {
			io.Reader
			io.Closer
		}{io.LimitReader(resp.Body, maxPortForwardBodyBytes), conn}
	}

	return resp, nil
}

func (r *defaultSPDYRoundTripper) NewConnection(resp *http.Response) (httpstream.Connection, error) {
	if r.conn == nil {
		return r.SpdyRoundTripper.NewConnection(resp)
	}

	return httpstreamspdy.NewClientConnectionWithPings(r.conn, 5*time.Second)
}

// validatedSPDYRoundTripperForTimeout returns a SPDY round tripper and
// upgrader for config that, unlike client-go's, dial with config.Dial and
// config.Proxy. Shared dynamic clusters set those to the destination policy,
// so port forwards cannot reach a denied address. config.Dial must be non-nil.
// The dial and upgrade handshake must finish within handshakeTimeout, or the
// request's earlier deadline.
func validatedSPDYRoundTripperForTimeout(
	config *rest.Config,
	handshakeTimeout time.Duration,
) (http.RoundTripper, spdy.Upgrader, error) {
	tlsConfig, err := rest.TLSConfigFor(config)
	if err != nil {
		return nil, nil, err
	}

	upgradeTransport := http.DefaultTransport.(*http.Transport).Clone()
	upgradeTransport.Proxy = config.Proxy
	deadline := &upgradeDeadlineTracker{}
	upgradeTransport.DialContext = deadline.dial(config.Dial, handshakeTimeout)
	upgradeTransport.TLSClientConfig = tlsConfig
	upgradeTransport.ForceAttemptHTTP2 = false
	upgradeTransport.ResponseHeaderTimeout = handshakeTimeout

	upgradeRoundTripper, err := streamspdy.NewRoundTripperWithConfig(
		streamspdy.RoundTripperConfig{UpgradeTransport: upgradeTransport})
	if err != nil {
		return nil, nil, err
	}

	wrapper, err := rest.HTTPWrappersForConfig(config, upgradeRoundTripper)
	if err != nil {
		return nil, nil, err
	}

	return wrapper, &validatedSPDYUpgrader{
		Upgrader: podNotFoundUpgrader{spdy.NewUpgraderForStreaming(upgradeRoundTripper)},
		deadline: deadline,
	}, nil
}

// upgradeDeadlineTracker remembers the connection opened for an upgrade so its
// handshake deadline can be cleared once the upgrade succeeds.
type upgradeDeadlineTracker struct {
	// conn is the most recently dialed connection, or nil before the first
	// dial.
	conn net.Conn
}

// dial wraps dial so each connection gets a deadline of timeout from now, or
// the context deadline if sooner, covering the dial and the handshake. The
// connection is recorded in t.
func (t *upgradeDeadlineTracker) dial(
	dial func(context.Context, string, string) (net.Conn, error),
	timeout time.Duration,
) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		deadline := time.Now().Add(timeout)
		if requestDeadline, ok := ctx.Deadline(); ok &&
			requestDeadline.Before(deadline) {
			deadline = requestDeadline
		}

		dialContext, cancel := context.WithDeadline(ctx, deadline)
		conn, err := dial(dialContext, network, address)

		cancel()

		if err != nil {
			return nil, err
		}

		t.conn = conn
		_ = conn.SetDeadline(deadline)

		return conn, nil
	}
}

// validatedSPDYUpgrader is a SPDY upgrader that ends the handshake deadline of
// the connection tracked by deadline.
type validatedSPDYUpgrader struct {
	// Upgrader creates the SPDY connection from the upgrade response.
	spdy.Upgrader
	// deadline tracks the connection used for the upgrade.
	deadline *upgradeDeadlineTracker
}

// NewConnection creates the SPDY connection from response. On success it
// clears the handshake deadline so the stream can stay open; on failure it
// closes the underlying connection.
func (u *validatedSPDYUpgrader) NewConnection(
	response *http.Response,
) (httpstream.Connection, error) {
	connection, err := u.Upgrader.NewConnection(response)
	if u.deadline.conn != nil {
		if err != nil {
			_ = u.deadline.conn.Close()
		} else {
			_ = u.deadline.conn.SetDeadline(time.Time{})
		}
	}

	return connection, err
}

// validatedSPDYOverWebsocketDialer opens SPDY port-forward streams tunneled
// over a WebSocket, dialing through validatedWebSocketRoundTripper.
type validatedSPDYOverWebsocketDialer struct {
	// url is the pod port-forward endpoint.
	url *url.URL
	// transport sends the authenticated upgrade request.
	transport http.RoundTripper
	// holder exposes the WebSocket established by transport.
	holder clientwebsocket.ConnectionHolder
}

// newValidatedSPDYOverWebsocketDialer returns a tunneling dialer for url that,
// unlike client-go's, dials with config.Dial and config.Proxy. config.Dial
// must be non-nil.
func newValidatedSPDYOverWebsocketDialer(
	url *url.URL,
	config *rest.Config,
) (httpstream.Dialer, error) {
	transport, holder, err := validatedWebSocketRoundTripperFor(config)
	if err != nil {
		return nil, err
	}

	return &validatedSPDYOverWebsocketDialer{
		url:       url,
		transport: transport,
		holder:    holder,
	}, nil
}

// Dial opens the WebSocket tunnel offering protocols and returns the SPDY
// connection over it with the negotiated protocol.
func (d *validatedSPDYOverWebsocketDialer) Dial(
	protocols ...string,
) (httpstream.Connection, string, error) {
	request, err := http.NewRequestWithContext(
		context.Background(), http.MethodGet, d.url.String(), nil)
	if err != nil {
		return nil, "", err
	}

	tunnelingProtocols := make([]string, 0, len(protocols))
	for _, protocol := range protocols {
		tunnelingProtocols = append(
			tunnelingProtocols,
			constants.WebsocketsSPDYTunnelingPrefix+protocol)
	}

	conn, err := clientwebsocket.Negotiate(
		d.transport, d.holder, request, tunnelingProtocols...)
	if err != nil {
		return nil, "", err
	}

	protocol := strings.TrimPrefix(
		conn.Subprotocol(), constants.WebsocketsSPDYTunnelingPrefix)
	tunnel := clientportforward.NewTunnelingConnection("headlamp", conn)
	spdyConn, err := httpstreamspdy.NewClientConnectionWithPings(
		tunnel, clientportforward.PingPeriod)

	return spdyConn, protocol, err
}

// validatedWebSocketRoundTripper performs the WebSocket upgrade for a
// port-forward tunnel through a configured dialer and proxy.
type validatedWebSocketRoundTripper struct {
	// tlsConfig authenticates the server.
	tlsConfig *tls.Config
	// proxy selects an HTTP proxy, or nil for none.
	proxy func(*http.Request) (*url.URL, error)
	// dial opens the network connection, applying the destination policy.
	dial func(context.Context, string, string) (net.Conn, error)
	// handshakeTimeout bounds the WebSocket handshake.
	handshakeTimeout time.Duration
	// connection is the WebSocket established by RoundTrip.
	connection *gwebsocket.Conn
}

// validatedWebSocketRoundTripperFor is
// validatedWebSocketRoundTripperForTimeout with PortForwardReadinessTimeout.
func validatedWebSocketRoundTripperFor(
	config *rest.Config,
) (http.RoundTripper, clientwebsocket.ConnectionHolder, error) {
	return validatedWebSocketRoundTripperForTimeout(
		config, PortForwardReadinessTimeout)
}

// validatedWebSocketRoundTripperForTimeout returns a round tripper that adds
// config's authentication to a WebSocket upgrade, and the holder for the
// resulting connection. The upgrade dials with config.Dial and config.Proxy
// and must finish within handshakeTimeout.
func validatedWebSocketRoundTripperForTimeout(
	config *rest.Config,
	handshakeTimeout time.Duration,
) (http.RoundTripper, clientwebsocket.ConnectionHolder, error) {
	transportConfig, err := config.TransportConfig()
	if err != nil {
		return nil, nil, err
	}

	tlsConfig, err := clienttransport.TLSConfigFor(transportConfig)
	if err != nil {
		return nil, nil, err
	}

	upgrade := &validatedWebSocketRoundTripper{
		tlsConfig:        tlsConfig,
		proxy:            config.Proxy,
		dial:             config.Dial,
		handshakeTimeout: handshakeTimeout,
	}

	wrapper, err := clienttransport.HTTPWrappersForConfig(transportConfig, upgrade)
	if err != nil {
		return nil, nil, err
	}

	return wrapper, upgrade, nil
}

// DataBufferSize returns the read buffer size for the tunnel, matching
// client-go.
func (r *validatedWebSocketRoundTripper) DataBufferSize() int {
	return 32 * 1024
}

// Connection returns the WebSocket established by RoundTrip, or nil.
func (r *validatedWebSocketRoundTripper) Connection() *gwebsocket.Conn {
	return r.connection
}

// RoundTrip upgrades request to a WebSocket offering the protocols in its
// WebSocket protocol header. It fails with an httpstream.UpgradeFailureError
// when the handshake is rejected or the server picks a protocol that was not
// offered.
func (r *validatedWebSocketRoundTripper) RoundTrip(
	request *http.Request,
) (*http.Response, error) {
	protocols := request.Header[wsstream.WebSocketProtocolHeader]
	request.Header.Del(wsstream.WebSocketProtocolHeader)

	dialer := gwebsocket.Dialer{
		Proxy:            r.proxy,
		TLSClientConfig:  r.tlsConfig,
		NetDialContext:   r.dial,
		Subprotocols:     protocols,
		HandshakeTimeout: r.handshakeTimeout,
	}

	switch request.URL.Scheme {
	case "https":
		request.URL.Scheme = "wss"
	case "http":
		request.URL.Scheme = "ws"
	default:
		return nil, fmt.Errorf("unknown URL scheme: %s", request.URL.Scheme)
	}

	conn, response, err := dialer.DialContext(
		request.Context(), request.URL.String(), request.Header)
	if errors.Is(err, gwebsocket.ErrBadHandshake) {
		if statusErr := podUpgradeError(response); statusErr != nil {
			err = statusErr
		}

		if response != nil {
			_ = response.Body.Close()
		}

		return nil, &httpstream.UpgradeFailureError{Cause: err}
	}

	if err != nil {
		return response, err
	}

	negotiated := conn.Subprotocol()
	for _, protocol := range protocols {
		if negotiated == protocol {
			r.connection = conn

			return response, nil
		}
	}

	_ = conn.Close()

	return response, &httpstream.UpgradeFailureError{
		Cause: fmt.Errorf(
			"invalid protocol, expected one of %q, got %q",
			protocols, negotiated,
		),
	}
}
