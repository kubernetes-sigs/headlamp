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

package kubeconfig

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/textproto"
	"net/url"
	"strings"
	"sync"
	"unicode/utf8"

	"golang.org/x/net/idna"
)

// ProxyErrorHeader carries a Headlamp-generated cluster proxy error code.
const ProxyErrorHeader = "X-Headlamp-Proxy-Error"

// Only locally generated proxy errors may carry these markers. Remove them from
// final response headers and the announced trailer keys before ReverseProxy copies them.
func stripReservedHeadersFromResponse(resp *http.Response, headers ...string) {
	if resp == nil || len(headers) == 0 {
		return
	}

	for _, header := range headers {
		resp.Header.Del(header)
		resp.Trailer.Del(header)
	}

	// ReverseProxy closes the body after reading it and before copying the final
	// trailers. Don't wrap upgrades: ReverseProxy needs the original writable body.
	if resp.StatusCode != http.StatusSwitchingProtocols && resp.Body != nil {
		resp.Body = &proxyErrorTrailerBody{ReadCloser: resp.Body, response: resp, headers: headers}
	}
}

func stripProxyErrorFromResponse(resp *http.Response, stripExecAuth bool) {
	if stripExecAuth {
		stripReservedHeadersFromResponse(resp, ProxyErrorHeader, ExecAuthErrorHeader)

		return
	}

	stripReservedHeadersFromResponse(resp, ProxyErrorHeader)
}

type proxyErrorTrailerBody struct {
	io.ReadCloser
	response *http.Response
	headers  []string
}

func (b *proxyErrorTrailerBody) Close() error {
	err := b.ReadCloser.Close()
	// Reading the body may replace the trailer map or add unannounced keys.
	for _, header := range b.headers {
		b.response.Trailer.Del(header)
	}

	return err
}

type stripProxyErrorFromInformational struct {
	base http.RoundTripper
}

func (rt stripProxyErrorFromInformational) RoundTrip(req *http.Request) (*http.Response, error) {
	trace := &httptrace.ClientTrace{
		// New trace hooks run before the existing ReverseProxy hook, which
		// forwards informational responses without calling ModifyResponse.
		Got1xxResponse: func(_ int, header textproto.MIMEHeader) error {
			header.Del(ProxyErrorHeader)
			header.Del(ExecAuthErrorHeader)

			return nil
		},
	}

	return rt.base.RoundTrip(req.WithContext(httptrace.WithClientTrace(req.Context(), trace)))
}

// upstreamDialError marks a DNS or TCP dial failure observed while connecting
// directly to the configured API server. Its details are for logging only.
type upstreamDialError struct{ error }

func (e *upstreamDialError) Unwrap() error { return e.error }

func writeProxyBadGateway(w http.ResponseWriter, err error) {
	var dialErr *upstreamDialError
	if errors.As(err, &dialErr) {
		w.Header().Set(ProxyErrorHeader, "upstream_unreachable")
	}

	w.WriteHeader(http.StatusBadGateway)
}

// traceUpstreamDial correlates the returned error with a DNS or TCP dial error
// from this request. A dial error alone may name only a resolved IP (or come
// from credentials), so use the transport's connection target as well. This
// leaves client-go's transport, proxy selection and destination policy intact.
type traceUpstreamDial struct {
	base   http.RoundTripper
	target *url.URL
}

func (rt *traceUpstreamDial) RoundTrip(req *http.Request) (*http.Response, error) {
	port := rt.target.Port()
	if port == "" {
		port = "80"
		if rt.target.Scheme == "https" {
			port = "443"
		}
	}

	host := proxyDialHostname(rt.target.Hostname())
	targetAddr := net.JoinHostPort(host, port)

	// Trace callbacks may run concurrently, even after RoundTrip returns.
	var (
		mu       sync.Mutex
		direct   bool
		observed []error
	)

	record := func(err error) {
		mu.Lock()
		defer mu.Unlock()

		if direct && err != nil {
			observed = append(observed, err)
		}
	}
	trace := &httptrace.ClientTrace{
		GetConn: func(addr string) {
			mu.Lock()
			defer mu.Unlock()

			direct = strings.EqualFold(addr, targetAddr)
		},
		DNSDone:     func(info httptrace.DNSDoneInfo) { record(info.Err) },
		ConnectDone: func(_, _ string, err error) { record(err) },
	}

	resp, err := rt.base.RoundTrip(req.WithContext(httptrace.WithClientTrace(req.Context(), trace)))
	cause := upstreamFailureCause(err, host)

	if cause == nil || req.Context().Err() != nil {
		return resp, err
	}

	mu.Lock()
	defer mu.Unlock()

	for _, candidate := range observed {
		if candidate == cause {
			return resp, &upstreamDialError{err}
		}
	}

	return resp, err
}

// Match net/http's dial target: it converts non-ASCII hostnames to IDNA before
// calling GetConn and resolving DNS, but leaves ASCII names (including IPs) alone.
func proxyDialHostname(host string) string {
	if len(host) != utf8.RuneCountInString(host) {
		if ascii, err := idna.Lookup.ToASCII(host); err == nil {
			return ascii
		}
	}

	return host
}

func upstreamFailureCause(err error, host string) error {
	if err == nil || errors.Is(err, context.Canceled) {
		return nil
	}

	// net/http wraps forward proxy connection errors in a non-dial OpError,
	// even if the forward proxy and API server happen to share an address.
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op != "dial" {
		return nil
	}

	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		if strings.EqualFold(dnsErr.Name, host) {
			return dnsErr
		}

		return nil
	}

	if opErr != nil {
		return opErr
	}

	return nil
}
