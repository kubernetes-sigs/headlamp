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
	"crypto/tls"
	"errors"
	"fmt"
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

func validatedSPDYRoundTripperFor(
	config *rest.Config,
) (http.RoundTripper, spdy.Upgrader, error) {
	return validatedSPDYRoundTripperForTimeout(
		config, PortForwardReadinessTimeout)
}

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
		Upgrader: spdy.NewUpgraderForStreaming(upgradeRoundTripper),
		deadline: deadline,
	}, nil
}

type upgradeDeadlineTracker struct {
	conn net.Conn
}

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

type validatedSPDYUpgrader struct {
	spdy.Upgrader
	deadline *upgradeDeadlineTracker
}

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

type validatedSPDYOverWebsocketDialer struct {
	url       *url.URL
	transport http.RoundTripper
	holder    clientwebsocket.ConnectionHolder
}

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

type validatedWebSocketRoundTripper struct {
	tlsConfig        *tls.Config
	proxy            func(*http.Request) (*url.URL, error)
	dial             func(context.Context, string, string) (net.Conn, error)
	handshakeTimeout time.Duration
	connection       *gwebsocket.Conn
}

func validatedWebSocketRoundTripperFor(
	config *rest.Config,
) (http.RoundTripper, clientwebsocket.ConnectionHolder, error) {
	return validatedWebSocketRoundTripperForTimeout(
		config, PortForwardReadinessTimeout)
}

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

func (r *validatedWebSocketRoundTripper) DataBufferSize() int {
	return 32 * 1024
}

func (r *validatedWebSocketRoundTripper) Connection() *gwebsocket.Conn {
	return r.connection
}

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
	if err != nil {
		if errors.Is(err, gwebsocket.ErrBadHandshake) {
			return response, &httpstream.UpgradeFailureError{Cause: err}
		}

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
