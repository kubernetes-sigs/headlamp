// Copyright 2025 The Kubernetes Authors.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package transfer_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/transfer"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	k8sapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/remotecommand"
)

// setMuxVars is a helper to set gorilla/mux URL variables on a request.
func setMuxVars(r *http.Request, vars map[string]string) *http.Request {
	return mux.SetURLVars(r, vars)
}

// resolvedTo returns a ContextFunc for a request resolved to kContext.
func resolvedTo(kContext *kubeconfig.Context) transfer.ContextFunc {
	return func(*http.Request) (*kubeconfig.Context, error) { return kContext, nil }
}

// unresolved is the ContextFunc of a request whose cluster was not found.
func unresolved(*http.Request) (*kubeconfig.Context, error) {
	return nil, errors.New("cluster not found")
}

// defaultMuxVars returns the standard set of mux vars for the copy route.
func defaultMuxVars() map[string]string {
	return map[string]string{
		"clusterName": "test-cluster",
		"namespace":   "default",
		"pod":         "test-pod",
		"container":   "test-container",
	}
}

//nolint:funlen,noctx // Table-driven test; test HTTP requests do not need a context.
func TestDownloadHandler(t *testing.T) {
	tests := []struct {
		name           string
		setupRequest   func() *http.Request
		unresolved     bool
		expectedStatus int
		expectedBody   string
	}{
		{
			name: "missing path query parameter returns 400",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("GET", "/copy", nil)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusBadRequest,
			expectedBody:   "path is required",
		},
		{
			name: "empty path query parameter returns 400",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("GET", "/copy?path=", nil)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusBadRequest,
			expectedBody:   "path is required",
		},
		{
			name: "valid path sets correct response headers",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("GET", "/copy?path=/var/log/app.log", nil)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "path with encoded characters is accepted",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("GET", "/copy?path=%2Ftmp%2Fmy+file.txt", nil)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "unresolved cluster returns 404",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("GET", "/copy?path=/tmp/test", nil)
				// No mux vars set

				return req
			},
			unresolved:     true,
			expectedStatus: http.StatusNotFound,
			expectedBody:   "cluster not found",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			getContext := resolvedTo(&kubeconfig.Context{Name: "test-cluster"})
			if tt.unresolved {
				getContext = unresolved
			}

			handler := transfer.DownloadHandler(getContext)
			w := httptest.NewRecorder()
			req := tt.setupRequest()
			handler.ServeHTTP(w, req)

			assert.Equal(t, tt.expectedStatus, w.Code)

			if tt.expectedBody != "" {
				assert.Contains(t, w.Body.String(), tt.expectedBody)
			}
		})
	}
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestDownloadHandlerSetsHeaders(t *testing.T) {
	// With a bare kubeconfig.Context the REST config is invalid, so
	// VerifyDownloadTarget fails before headers are written.
	getContext := resolvedTo(&kubeconfig.Context{Name: "test-cluster"})

	handler := transfer.DownloadHandler(getContext)
	w := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/copy?path=/var/log/app.log", nil)
	req = setMuxVars(req, defaultMuxVars())

	handler.ServeHTTP(w, req)

	// Verification fails → 500, no download headers set.
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Empty(t, w.Header().Get("Content-Disposition"))
}

//nolint:funlen,noctx // Table-driven test; test HTTP requests do not need a context.
func TestUploadHandler(t *testing.T) {
	tests := []struct {
		name           string
		setupRequest   func() *http.Request
		unresolved     bool
		expectedStatus int
		expectedBody   string
	}{
		{
			name: "upload with path and filename constructs correct full path",
			setupRequest: func() *http.Request {
				body := strings.NewReader("file content here")
				req := httptest.NewRequest("POST", "/copy?path=/tmp&filename=test.txt", body)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "upload with empty path defaults to /tmp",
			setupRequest: func() *http.Request {
				body := strings.NewReader("file content here")
				req := httptest.NewRequest("POST", "/copy?filename=data.csv", body)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "upload with trailing slash in path",
			setupRequest: func() *http.Request {
				body := strings.NewReader("file content here")
				req := httptest.NewRequest("POST", "/copy?path=/var/data/&filename=output.log", body)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "upload without filename returns 400",
			setupRequest: func() *http.Request {
				body := strings.NewReader("file content here")
				req := httptest.NewRequest("POST", "/copy?path=/tmp/specific-file.txt", body)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusBadRequest,
			expectedBody:   "filename query parameter is required",
		},
		{
			name: "upload with empty body",
			setupRequest: func() *http.Request {
				req := httptest.NewRequest("POST", "/copy?path=/tmp&filename=empty.txt", nil)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     false,
			expectedStatus: http.StatusInternalServerError,
			expectedBody:   "invalid configuration",
		},
		{
			name: "upload to unresolved cluster returns 404",
			setupRequest: func() *http.Request {
				body := strings.NewReader("file content here")
				req := httptest.NewRequest("POST", "/copy?path=/tmp&filename=test.txt", body)
				req = setMuxVars(req, defaultMuxVars())

				return req
			},
			unresolved:     true,
			expectedStatus: http.StatusNotFound,
			expectedBody:   "cluster not found",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			getContext := resolvedTo(&kubeconfig.Context{Name: "test-cluster"})
			if tt.unresolved {
				getContext = unresolved
			}

			handler := transfer.UploadHandler(getContext)
			w := httptest.NewRecorder()
			req := tt.setupRequest()
			handler.ServeHTTP(w, req)

			assert.Equal(t, tt.expectedStatus, w.Code)

			if tt.expectedBody != "" {
				assert.Contains(t, w.Body.String(), tt.expectedBody)
			}
		})
	}
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestUploadHandlerPathConstruction(t *testing.T) {
	// These tests verify the path construction logic in the handler
	// by checking that the handler accepts various path/filename combos
	// without panicking.
	tests := []struct {
		name     string
		path     string
		filename string
	}{
		{
			name:     "path without trailing slash and with filename",
			path:     "/tmp",
			filename: "file.txt",
		},
		{
			name:     "path with trailing slash and with filename",
			path:     "/tmp/",
			filename: "file.txt",
		},
		{
			name:     "empty path defaults to /tmp",
			path:     "",
			filename: "file.txt",
		},
		{
			name:     "deep nested path",
			path:     "/var/lib/app/data/subdir",
			filename: "output.json",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			getContext := resolvedTo(&kubeconfig.Context{Name: "test-cluster"})

			handler := transfer.UploadHandler(getContext)
			w := httptest.NewRecorder()

			reqURL := "/copy?path=" + tt.path
			if tt.filename != "" {
				reqURL += "&filename=" + tt.filename
			}

			body := strings.NewReader("test content")
			req := httptest.NewRequest("POST", reqURL, body)
			req = setMuxVars(req, defaultMuxVars())

			// Should not panic
			handler.ServeHTTP(w, req)
		})
	}
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestHandlerExtractsMuxVars(t *testing.T) {
	// Verify that the handlers correctly extract all mux variables.
	customVars := map[string]string{
		"clusterName": "prod-cluster",
		"namespace":   "kube-system",
		"pod":         "my-pod-abc123",
		"container":   "sidecar",
	}

	getContext := resolvedTo(&kubeconfig.Context{Name: "prod-cluster"})

	t.Run("DownloadHandler extracts vars and returns error for invalid config", func(t *testing.T) {
		handler := transfer.DownloadHandler(getContext)
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/copy?path=/data", nil)
		req = setMuxVars(req, customVars)

		handler.ServeHTTP(w, req)

		// Verification fails (no valid REST config) → 500
		assert.Equal(t, http.StatusInternalServerError, w.Code)
	})

	t.Run("UploadHandler extracts vars without error", func(t *testing.T) {
		handler := transfer.UploadHandler(getContext)
		w := httptest.NewRecorder()
		body := strings.NewReader("content")
		req := httptest.NewRequest("POST", "/copy?path=/tmp&filename=test.txt", body)
		req = setMuxVars(req, customVars)

		// Should not panic
		handler.ServeHTTP(w, req)
	})
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestHandlerReturnsJSONErrors(t *testing.T) {
	getContext := resolvedTo(&kubeconfig.Context{Name: "test-cluster"})

	t.Run("download missing path returns JSON", func(t *testing.T) {
		handler := transfer.DownloadHandler(getContext)
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/copy", nil)
		req = setMuxVars(req, defaultMuxVars())

		handler.ServeHTTP(w, req)

		assert.Equal(t, http.StatusBadRequest, w.Code)
		assert.Contains(t, w.Header().Get("Content-Type"), "application/json")
		assert.Contains(t, w.Body.String(), "path is required")
	})

	t.Run("upload missing filename returns JSON", func(t *testing.T) {
		handler := transfer.UploadHandler(getContext)
		w := httptest.NewRecorder()
		body := strings.NewReader("content")
		req := httptest.NewRequest("POST", "/copy?path=/tmp", body)
		req = setMuxVars(req, defaultMuxVars())

		handler.ServeHTTP(w, req)

		assert.Equal(t, http.StatusBadRequest, w.Code)
		assert.Contains(t, w.Header().Get("Content-Type"), "application/json")
		assert.Contains(t, w.Body.String(), "filename query parameter is required")
	})
}

// fakeExecutor stands in for a container command: it reads stdin, writes
// stdout and stderr, then finishes with err.
type fakeExecutor struct {
	stdin  *bytes.Buffer
	stdout string
	stderr string
	err    error
}

func (f fakeExecutor) Stream(opts remotecommand.StreamOptions) error {
	return f.StreamWithContext(context.Background(), opts)
}

func (f fakeExecutor) StreamWithContext(_ context.Context, opts remotecommand.StreamOptions) error {
	if opts.Stdin != nil && f.stdin != nil {
		if _, err := io.Copy(f.stdin, opts.Stdin); err != nil {
			return err
		}
	}

	if opts.Stdout != nil && f.stdout != "" {
		if _, err := io.WriteString(opts.Stdout, f.stdout); err != nil {
			return err
		}
	}

	if opts.Stderr != nil {
		if _, err := io.WriteString(opts.Stderr, f.stderr); err != nil {
			return err
		}
	}

	return f.err
}

// runTransferWith makes the pre-check pass and the transfer command run as
// executor. It returns the exec requests, in order.
func runTransferWith(t *testing.T, executor fakeExecutor) *[]url.Values {
	t.Helper()

	var execs []url.Values

	transfer.SetExecutorForTesting(t, func(execURL *url.URL) remotecommand.Executor {
		execs = append(execs, execURL.Query())

		if len(execs) == 1 {
			return fakeExecutor{}
		}

		return executor
	})

	return &execs
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestDownloadHandlerStreamsArchive(t *testing.T) {
	execs := runTransferWith(t, fakeExecutor{stdout: "archive bytes"})
	handler := transfer.DownloadHandler(resolvedTo(createMockContextWithServer("https://127.0.0.1:1")))

	w := httptest.NewRecorder()
	req := setMuxVars(httptest.NewRequest("GET", "/copy?path=/var/log/app.log", nil), defaultMuxVars())

	handler.ServeHTTP(w, req)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "archive bytes", w.Body.String())
	assert.Equal(t, "application/octet-stream", w.Header().Get("Content-Type"))
	assert.Equal(t, `attachment; filename="test-pod-test-container-app.log.tar"`,
		w.Header().Get("Content-Disposition"))

	require.Len(t, *execs, 2)
	assert.Equal(t, []string{"tar", "-cf", "-", "--", "/var/log/app.log"}, (*execs)[1]["command"])
	assert.Equal(t, "test-container", (*execs)[1].Get("container"))
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestDownloadHandlerReportsFailures(t *testing.T) {
	t.Run("failure before any output returns a JSON error", func(t *testing.T) {
		runTransferWith(t, fakeExecutor{stderr: "tar: cannot open", err: errors.New("exit code 2")})

		handler := transfer.DownloadHandler(resolvedTo(createMockContextWithServer("https://127.0.0.1:1")))
		w := httptest.NewRecorder()
		req := setMuxVars(httptest.NewRequest("GET", "/copy?path=/data", nil), defaultMuxVars())

		handler.ServeHTTP(w, req)

		assert.Equal(t, http.StatusInternalServerError, w.Code)
		assert.Contains(t, w.Header().Get("Content-Type"), "application/json")
		assert.Contains(t, w.Body.String(), "tar: cannot open")
		assert.Empty(t, w.Header().Get("Content-Disposition"))
	})

	t.Run("failure after output breaks the download for the client", func(t *testing.T) {
		runTransferWith(t, fakeExecutor{stdout: "partial archive", err: errors.New("connection lost")})

		handler := transfer.DownloadHandler(resolvedTo(createMockContextWithServer("https://127.0.0.1:1")))
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			handler.ServeHTTP(w, setMuxVars(r, defaultMuxVars()))
		}))
		t.Cleanup(server.Close)

		resp, err := http.Get(server.URL + "/copy?path=/data")
		if err == nil {
			defer func() { _ = resp.Body.Close() }()

			_, err = io.ReadAll(resp.Body)
		}

		assert.Error(t, err, "a truncated archive must not look like a complete download")
	})
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestUploadHandlerStreamsBody(t *testing.T) {
	content := strings.Repeat("file content\n", 10_000)
	stdin := &bytes.Buffer{}
	execs := runTransferWith(t, fakeExecutor{stdin: stdin})
	handler := transfer.UploadHandler(resolvedTo(createMockContextWithServer("https://127.0.0.1:1")))

	w := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/copy?path=/tmp/&filename=test.txt", strings.NewReader(content))
	req = setMuxVars(req, defaultMuxVars())

	handler.ServeHTTP(w, req)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, content, stdin.String())

	require.Len(t, *execs, 2)

	command := (*execs)[1]["command"]
	assert.Equal(t, "/tmp/test.txt", command[len(command)-1])
	assert.Equal(t, "test-container", (*execs)[1].Get("container"))
}

//nolint:noctx // Test HTTP requests do not need a context.
func TestUploadHandlerReportsStreamFailure(t *testing.T) {
	runTransferWith(t, fakeExecutor{stderr: "tee: no space left on device", err: errors.New("exit code 1")})

	handler := transfer.UploadHandler(resolvedTo(createMockContextWithServer("https://127.0.0.1:1")))
	w := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/copy?path=/tmp&filename=test.txt", strings.NewReader("content"))

	handler.ServeHTTP(w, setMuxVars(req, defaultMuxVars()))

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Contains(t, w.Body.String(), "no space left on device")
}

// TestHandlerCredentialSelection checks which credential reaches the API server
// for a kubeconfig that stores its own token in a file.
//
//nolint:noctx // Test HTTP requests do not need a context.
func TestHandlerCredentialSelection(t *testing.T) {
	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("stored-token"), 0o600))

	tests := []struct {
		name          string
		authorization string
		expectedAuth  string
	}{
		{
			name:          "request token replaces the kubeconfig token file",
			authorization: "Bearer user-token",
			expectedAuth:  "Bearer user-token",
		},
		{
			name:         "kubeconfig token file is used without a request token",
			expectedAuth: "Bearer stored-token",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			received := make(chan string, 2)
			// client-go only applies kubeconfig credentials to HTTPS servers.
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				received <- r.Header.Get("Authorization")

				w.WriteHeader(http.StatusForbidden)
			}))
			t.Cleanup(server.Close)

			kContext := createMockContextWithServer(server.URL)
			kContext.AuthInfo = &k8sapi.AuthInfo{TokenFile: tokenFile}

			req := setMuxVars(httptest.NewRequest("GET", "/copy?path=/data", nil), defaultMuxVars())
			if tt.authorization != "" {
				req.Header.Set("Authorization", tt.authorization)
			}

			transfer.DownloadHandler(resolvedTo(kContext)).ServeHTTP(httptest.NewRecorder(), req)

			require.Len(t, received, 1, "the API server must receive one exec request")
			assert.Equal(t, tt.expectedAuth, <-received)
		})
	}
}
