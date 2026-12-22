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

package helm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

type releaseBodyEndpoint struct {
	name   string
	method string
	// serve calls the handler under test.
	serve func(h *Handler, cfg clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request)
	// prefix is the start of a request body whose last field is a string value.
	prefix string
	// suffix completes the body after the string value.
	suffix string
	// underLimitStatus and underLimitMessage describe the downstream error
	// expected after the request body has been decoded successfully.
	underLimitStatus  int
	underLimitMessage string
}

func releaseBodyEndpoints() []releaseBodyEndpoint {
	const common = `{"name":"rel","namespace":"ns","description":"d","chart":"../bad","version":"1.0.0","values":"`

	return []releaseBodyEndpoint{
		{
			name:              "install",
			method:            http.MethodPost,
			serve:             (*Handler).InstallRelease,
			prefix:            common,
			suffix:            `"}`,
			underLimitStatus:  http.StatusBadRequest,
			underLimitMessage: "invalid chart reference",
		},
		{
			name:              "upgrade",
			method:            http.MethodPut,
			serve:             (*Handler).UpgradeRelease,
			prefix:            common,
			suffix:            `"}`,
			underLimitStatus:  http.StatusBadRequest,
			underLimitMessage: "invalid chart reference",
		},
		{
			name:              "rollback",
			method:            http.MethodPut,
			serve:             (*Handler).RollbackRelease,
			prefix:            `{"name":"rel","namespace":"ns","revision":1,"padding":"`,
			suffix:            `"}`,
			underLimitStatus:  http.StatusInternalServerError,
			underLimitMessage: `context "nonexistent" does not exist`,
		},
	}
}

func serveReleaseBody(t *testing.T, e releaseBodyEndpoint, fillerBytes int) *httptest.ResponseRecorder {
	t.Helper()

	h := &Handler{Cache: cache.New[interface{}]()}
	cfg := clientcmd.NewDefaultClientConfig(
		clientcmdapi.Config{},
		&clientcmd.ConfigOverrides{CurrentContext: "nonexistent"},
	)

	body := e.prefix + strings.Repeat("a", fillerBytes) + e.suffix
	req := httptest.NewRequestWithContext(context.Background(), e.method, "/helm/release", strings.NewReader(body))
	rr := httptest.NewRecorder()

	e.serve(h, cfg, rr, req)

	return rr
}

func TestReleaseRequestsRejectOversizedBody(t *testing.T) {
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			rr := serveReleaseBody(t, e, int(maxReleaseRequestBytes))

			assert.Equal(t, http.StatusRequestEntityTooLarge, rr.Code)
			assert.Contains(t, rr.Body.String(), "request body too large")
		})
	}
}

func TestReleaseRequestsAcceptLargeBodyUnderLimit(t *testing.T) {
	// A body well above the 1 MiB limit used for other Headlamp API requests
	// must still be accepted, because chart values can be large.
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			rr := serveReleaseBody(t, e, int(maxReleaseRequestBytes)/2)

			require.Equal(t, e.underLimitStatus, rr.Code)
			assert.Contains(t, rr.Body.String(), e.underLimitMessage)
		})
	}
}

func TestReleaseRequestsMalformedBodyStaysBadRequest(t *testing.T) {
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			h := &Handler{Cache: cache.New[interface{}]()}
			req := httptest.NewRequestWithContext(context.Background(), e.method, "/helm/release", strings.NewReader("{"))
			rr := httptest.NewRecorder()

			e.serve(h, nil, rr, req)

			assert.Equal(t, http.StatusBadRequest, rr.Code)
		})
	}
}

func TestDecodeErrorStatus(t *testing.T) {
	assert.Equal(t, http.StatusRequestEntityTooLarge, decodeErrorStatus(&http.MaxBytesError{Limit: 1}))
	assert.Equal(t, http.StatusBadRequest, decodeErrorStatus(assert.AnError))
}

func serveRawReleaseBody(t *testing.T, e releaseBodyEndpoint, body string) *httptest.ResponseRecorder {
	t.Helper()

	h := &Handler{Cache: cache.New[interface{}]()}
	cfg := clientcmd.NewDefaultClientConfig(
		clientcmdapi.Config{},
		&clientcmd.ConfigOverrides{CurrentContext: "nonexistent"},
	)

	req := httptest.NewRequestWithContext(context.Background(), e.method, "/helm/release", strings.NewReader(body))
	rr := httptest.NewRecorder()

	e.serve(h, cfg, rr, req)

	return rr
}

func TestReleaseRequestsRejectOversizedTrailingWhitespace(t *testing.T) {
	// A complete JSON value followed by more whitespace than the limit allows
	// must be rejected, so the limit covers the whole body and not only the
	// first JSON value.
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			body := e.prefix + e.suffix + strings.Repeat(" ", int(maxReleaseRequestBytes))

			rr := serveRawReleaseBody(t, e, body)

			assert.Equal(t, http.StatusRequestEntityTooLarge, rr.Code)
			assert.Contains(t, rr.Body.String(), "request body too large")
		})
	}
}

func TestReleaseRequestsAllowSmallTrailingWhitespace(t *testing.T) {
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			rr := serveRawReleaseBody(t, e, e.prefix+e.suffix+"\n \t\n")

			require.Equal(t, e.underLimitStatus, rr.Code)
			assert.Contains(t, rr.Body.String(), e.underLimitMessage)
		})
	}
}

func TestReleaseRequestsRejectTrailingJSONValue(t *testing.T) {
	for _, e := range releaseBodyEndpoints() {
		t.Run(e.name, func(t *testing.T) {
			rr := serveRawReleaseBody(t, e, e.prefix+e.suffix+`{"extra":true}`)

			assert.Equal(t, http.StatusBadRequest, rr.Code)
			assert.Contains(t, rr.Body.String(), "request body must contain a single JSON value")
		})
	}
}
