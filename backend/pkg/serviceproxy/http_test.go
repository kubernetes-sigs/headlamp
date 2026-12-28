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

package serviceproxy_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/serviceproxy"
)

//nolint:funlen // Table-driven test function covering HTTP streaming proxy responses.
func TestHTTPGetStream(t *testing.T) {
	tests := []struct {
		name        string
		url         string
		statusCode  int
		body        string
		contentType string
		wantErr     bool
		wantStatus  int
	}{
		{
			name:        "valid URL",
			url:         "http://example.com",
			statusCode:  http.StatusOK,
			body:        "Hello, World!",
			contentType: "text/plain",
			wantErr:     false,
			wantStatus:  http.StatusOK,
		},
		{
			name:       "invalid URL",
			url:        " invalid-url",
			statusCode: http.StatusInternalServerError,
			body:       "",
			wantErr:    true,
		},
		{
			name:        "server returns error response",
			url:         "http://example.com/error",
			statusCode:  http.StatusInternalServerError,
			body:        "upstream error",
			contentType: "text/plain",
			wantErr:     false,
			wantStatus:  http.StatusInternalServerError,
		},
		{
			name:        "server returns not found response",
			url:         "http://example.com/not-found",
			statusCode:  http.StatusNotFound,
			body:        "upstream not found",
			contentType: "text/plain",
			wantErr:     false,
			wantStatus:  http.StatusNotFound,
		},
		{
			name:        "HTML remains sandboxed",
			statusCode:  http.StatusOK,
			body:        `<html><script>document.title = "service";</script></html>`,
			contentType: "text/html",
			wantStatus:  http.StatusOK,
		},
		{
			name:        "SVG remains sandboxed",
			statusCode:  http.StatusOK,
			body:        `<svg xmlns="http://www.w3.org/2000/svg" onload="document.title='service'"/>`,
			contentType: "image/svg+xml",
			wantStatus:  http.StatusOK,
		},
		{
			name:        "JSON is preserved",
			statusCode:  http.StatusOK,
			body:        `{"status":"ok"}`,
			contentType: "application/json",
			wantStatus:  http.StatusOK,
		},
		{
			name:        "empty HTML error remains sandboxed",
			statusCode:  http.StatusBadGateway,
			contentType: "text/html",
			wantStatus:  http.StatusBadGateway,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tt.contentType)
				w.WriteHeader(tt.statusCode)

				if _, err := w.Write([]byte(tt.body)); err != nil {
					t.Fatalf("write test: %v", err)
				}
			}))
			defer ts.Close()

			url := ts.URL
			switch tt.url {
			case " invalid-url":
				url = tt.url
			case "http://example.com/error":
				url = ts.URL + "/error"
			case "http://example.com/not-found":
				url = ts.URL + "/not-found"
			}

			w := httptest.NewRecorder()

			err := serviceproxy.HTTPGetStream(context.Background(), url, w)
			if (err != nil) != tt.wantErr {
				t.Errorf("HTTPGetStream() error = %v, wantErr %v", err, tt.wantErr)
			}

			if !tt.wantErr && w.Body.String() != tt.body {
				t.Errorf("HTTPGetStream() response = %s, want %s", w.Body.String(), tt.body)
			}

			if !tt.wantErr && w.Code != tt.wantStatus {
				t.Errorf("HTTPGetStream() status = %d, want %d", w.Code, tt.wantStatus)
			}

			if !tt.wantErr && w.Header().Get("Content-Type") != tt.contentType {
				t.Errorf("HTTPGetStream() content type = %s, want %s", w.Header().Get("Content-Type"), tt.contentType)
			}

			headers := w.Result().Header
			if got := headers.Get("Content-Security-Policy"); got != "sandbox" {
				t.Errorf("HTTPGetStream() Content-Security-Policy = %q, want sandbox", got)
			}

			if got := headers.Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("HTTPGetStream() X-Content-Type-Options = %q, want nosniff", got)
			}
		})
	}
}

func TestHTTPGetStreamRejectsCrossOriginRedirects(t *testing.T) {
	for _, status := range []int{301, 302, 303, 307, 308} {
		for _, target := range []string{"host", "port", "scheme", "scheme-relative", "after same-origin redirect"} {
			t.Run(http.StatusText(status)+"/"+target, func(t *testing.T) {
				testHTTPGetStreamCrossOriginRedirect(t, status, target)
			})
		}
	}
}

func testHTTPGetStreamCrossOriginRedirect(t *testing.T, status int, target string) {
	t.Helper()

	var targetRequests atomic.Int32

	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetRequests.Add(1)

		_, _ = w.Write([]byte("metadata-secret"))
	}))
	t.Cleanup(other.Close)

	service := httptest.NewUnstartedServer(nil)

	service.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/secret" {
			targetRequests.Add(1)

			_, _ = w.Write([]byte("metadata-secret"))

			return
		}

		location := other.URL + "/latest/meta-data"

		switch target {
		case "host":
			location = strings.Replace(service.URL, "127.0.0.1", "localhost", 1) + "/secret"
		case "scheme":
			location = strings.Replace(service.URL, "http:", "https:", 1) + "/secret"
		case "scheme-relative":
			location = strings.TrimPrefix(location, "http:")
		case "after same-origin redirect":
			if r.URL.Path == "/health" {
				location = "/next"
			}
		}

		http.Redirect(w, r, location, status)
	})
	service.Start()
	t.Cleanup(service.Close)

	w := httptest.NewRecorder()

	err := serviceproxy.HTTPGetStream(context.Background(), service.URL+"/health", w)
	if err == nil || !strings.Contains(err.Error(), "redirect target must use the service origin") {
		t.Errorf("HTTPGetStream() error = %v, want cross-origin redirect error", err)
	}

	if got := targetRequests.Load(); got != 0 {
		t.Errorf("redirect target received %d requests, want 0", got)
	}

	if w.Body.Len() != 0 {
		t.Errorf("HTTPGetStream() forwarded a blocked response: %q", w.Body.String())
	}
}

func TestHTTPGetStreamSameOriginRedirects(t *testing.T) {
	service := httptest.NewUnstartedServer(nil)

	service.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			http.Redirect(w, r, "next", http.StatusFound)
		case "/next":
			http.Redirect(w, r, service.URL+"/result", http.StatusTemporaryRedirect)
		case "/result":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		}
	})
	service.Start()
	t.Cleanup(service.Close)

	w := httptest.NewRecorder()
	if err := serviceproxy.HTTPGetStream(context.Background(), service.URL+"/health", w); err != nil {
		t.Fatalf("HTTPGetStream() error = %v", err)
	}

	if w.Code != http.StatusAccepted || w.Body.String() != `{"status":"ok"}` ||
		w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("unexpected redirected response: status %d, headers %v, body %q", w.Code, w.Header(), w.Body.String())
	}

	err := serviceproxy.HTTPGetStream(context.Background(), service.URL+"/loop", httptest.NewRecorder())
	if err == nil || !strings.Contains(err.Error(), "stopped after 10 redirects") {
		t.Fatalf("HTTPGetStream() error = %v, want redirect limit error", err)
	}
}

func TestHTTPGetStreamContextCancellation(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer ts.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := serviceproxy.HTTPGetStream(ctx, ts.URL, httptest.NewRecorder())
	if err == nil {
		t.Errorf("HTTPGetStream() error = nil, want error")
	}
}

func TestHTTPGetStreamTimeout(t *testing.T) {
	requestStarted := make(chan struct{})
	requestFinished := make(chan struct{})

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(requestStarted)
		<-r.Context().Done()
		close(requestFinished)
	}))
	defer ts.Close()
	defer ts.CloseClientConnections()

	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()

	start := time.Now()

	err := serviceproxy.HTTPGetStream(ctx, ts.URL, &countingResponseWriter{})
	if err == nil {
		t.Errorf("HTTPGetStream() error = nil, want error")
	}

	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("HTTPGetStream() took %v, want under %v", elapsed, 5*time.Second)
	}

	select {
	case <-requestStarted:
	case <-time.After(time.Second):
		t.Fatal("HTTPGetStream() did not reach the test server")
	}

	select {
	case <-requestFinished:
	case <-time.After(2 * time.Second):
		t.Fatal("test server handler did not exit after context cancellation")
	}
}

func TestHTTPGetStreamDoesNotBuffer(t *testing.T) {
	const (
		size      = 32 * 1024 * 1024
		chunkSize = 8 * 1024
	)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := make([]byte, chunkSize)
		for i := range chunk {
			chunk[i] = 'a'
		}

		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)

		written := 0
		for written < size {
			toWrite := chunk
			if remaining := size - written; remaining < len(chunk) {
				toWrite = chunk[:remaining]
			}

			n, err := w.Write(toWrite)
			if err != nil {
				t.Fatalf("write test: %v", err)
			}

			written += n
		}
	}))
	defer ts.Close()

	counter := &countingResponseWriter{}

	if err := serviceproxy.HTTPGetStream(context.Background(), ts.URL, counter); err != nil {
		t.Fatalf("HTTPGetStream() error = %v", err)
	}

	if counter.n != size {
		t.Errorf("HTTPGetStream() streamed %d bytes, want %d", counter.n, size)
	}

	if counter.writes <= 1 {
		t.Errorf("HTTPGetStream() performed %d writes, want more than 1 to confirm streaming", counter.writes)
	}

	if counter.maxWrite > 128*1024 {
		t.Errorf("HTTPGetStream() max write size = %d, want <= %d", counter.maxWrite, 128*1024)
	}

	if counter.statusCode != http.StatusOK {
		t.Errorf("HTTPGetStream() status = %d, want %d", counter.statusCode, http.StatusOK)
	}

	if counter.header.Get("Content-Type") != "application/octet-stream" {
		t.Errorf("HTTPGetStream() content type = %s, want application/octet-stream", counter.header.Get("Content-Type"))
	}
}

// countingResponseWriter records streaming statistics without retaining the
// response body. Keeping no copy of the payload lets large-body tests assert
// the stream is forwarded in bounded chunks without themselves buffering the
// whole body.
type countingResponseWriter struct {
	header     http.Header
	statusCode int
	n          int
	writes     int
	maxWrite   int
}

func (c *countingResponseWriter) Header() http.Header {
	if c.header == nil {
		c.header = http.Header{}
	}

	return c.header
}

func (c *countingResponseWriter) WriteHeader(statusCode int) {
	c.statusCode = statusCode
}

func (c *countingResponseWriter) Write(p []byte) (int, error) {
	c.n += len(p)
	c.writes++

	if len(p) > c.maxWrite {
		c.maxWrite = len(p)
	}

	return len(p), nil
}
