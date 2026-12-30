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

package serviceproxy

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

// serviceTransport limits how long a service may take to send its response
// headers. The body is streamed to the client and may take longer, so there is
// no limit on reading it.
var serviceTransport = newServiceTransport(10 * time.Second)

func newServiceTransport(responseHeaderTimeout time.Duration) *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = responseHeaderTimeout

	return transport
}

const maxRedirects = 10

// newServiceClient returns a client with no whole-request timeout, so long
// response bodies are not truncated. Redirect response bodies are closed
// before the client drains them, so a redirect that stalls its body cannot
// block the follow-up request. The body is closed before the redirect limit is
// checked, because the client also drains a redirect body after CheckRedirect
// returns an error.
func newServiceClient() *http.Client {
	return &http.Client{
		Transport: serviceTransport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if req.Response != nil {
				_ = req.Response.Body.Close()
			}

			if len(via) >= maxRedirects {
				return fmt.Errorf("stopped after %d redirects", maxRedirects)
			}

			// Check every hop against the original service, not the previous redirect.
			origin := via[0].URL
			if !sameServiceOrigin(origin, req.URL) {
				return fmt.Errorf("redirect target must use the service origin")
			}

			return nil
		},
	}
}

// HTTPGetStream sends an HTTP GET request to the specified URI and forwards the
// upstream status code, Content-Type, and response body into w. The body is
// never fully buffered, so an upstream that returns an arbitrarily large
// response cannot exhaust server memory.
// Redirects must retain the service's scheme, host, and port.
func HTTPGetStream(ctx context.Context, uri string, w http.ResponseWriter) error {
	setResponseSecurityHeaders(w)

	cli := newServiceClient()

	logger.Log(logger.LevelInfo, nil, nil, fmt.Sprintf("make request to %s", uri))

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, uri, nil)
	if err != nil {
		return fmt.Errorf("creating request: %w", err)
	}

	resp, err := cli.Do(req)
	if err != nil {
		return fmt.Errorf("failed HTTP GET: %w", err)
	}

	defer func() { _ = resp.Body.Close() }()

	if err := streamResponseBody(resp.Body, w, resp.StatusCode, resp.Header.Get("Content-Type")); err != nil {
		return fmt.Errorf("streaming response: %w", err)
	}

	return nil
}

func sameServiceOrigin(origin, target *url.URL) bool {
	return origin.Scheme == target.Scheme &&
		strings.EqualFold(origin.Hostname(), target.Hostname()) &&
		effectivePort(origin) == effectivePort(target)
}

func effectivePort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}

	switch u.Scheme {
	case "http":
		return "80"
	case "https":
		return "443"
	default:
		return ""
	}
}

func setResponseSecurityHeaders(w http.ResponseWriter) {
	// Service-controlled documents must not inherit Headlamp's authenticated origin.
	w.Header().Set("Content-Security-Policy", "sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}

func streamResponseBody(body io.Reader, w http.ResponseWriter, statusCode int, contentType string) error {
	buf := make([]byte, 32*1024)

	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			writeResponseHeader(w, statusCode, contentType)

			if _, err := w.Write(buf[:n]); err != nil {
				return err
			}

			if readErr != nil {
				if readErr == io.EOF {
					return nil
				}

				return readErr
			}

			_, err := io.CopyBuffer(w, body, buf)

			return err
		}

		if readErr != nil {
			if readErr == io.EOF {
				writeResponseHeader(w, statusCode, contentType)

				return nil
			}

			return readErr
		}
	}
}

func writeResponseHeader(w http.ResponseWriter, statusCode int, contentType string) {
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}

	w.WriteHeader(statusCode)
}
