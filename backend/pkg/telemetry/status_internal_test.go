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

package telemetry

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/textproto"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResponseWriterCommittedStatus(t *testing.T) {
	tests := map[string]func(*testing.T, http.ResponseWriter){
		"second final header": func(_ *testing.T, w http.ResponseWriter) {
			w.WriteHeader(http.StatusCreated)
			w.WriteHeader(http.StatusInternalServerError)
		},
		"body before header": func(_ *testing.T, w http.ResponseWriter) {
			_, _ = w.Write([]byte("ok"))
			w.WriteHeader(http.StatusInternalServerError)
		},
		"flush before header": func(t *testing.T, w http.ResponseWriter) {
			assert.NoError(t, http.NewResponseController(w).Flush())
			w.WriteHeader(http.StatusInternalServerError)
		},
		"switching protocols then body": func(_ *testing.T, w http.ResponseWriter) {
			w.WriteHeader(http.StatusSwitchingProtocols)
			_, _ = w.Write([]byte("ok"))
		},
		"rejected header then recovery": func(t *testing.T, w http.ResponseWriter) {
			assert.Panics(t, func() { w.WriteHeader(1000) })
			w.WriteHeader(http.StatusInternalServerError)
		},
	}

	for name, write := range tests {
		for _, protoMajor := range []int{1, 2} {
			t.Run(fmt.Sprintf("%s over HTTP/%d", name, protoMajor), func(t *testing.T) {
				assertRecordedStatus(t, protoMajor, write)
			})
		}
	}
}

func TestResponseWriterEarlyHints(t *testing.T) {
	tests := map[string]func(*testing.T, http.ResponseWriter){
		"no final header": func(_ *testing.T, w http.ResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
		},
		"then body": func(_ *testing.T, w http.ResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
			_, _ = w.Write([]byte("ok"))
		},
		"then final header": func(_ *testing.T, w http.ResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
			w.WriteHeader(http.StatusAccepted)
		},
	}

	for name, write := range tests {
		for _, protoMajor := range []int{1, 2} {
			t.Run(fmt.Sprintf("%s over HTTP/%d", name, protoMajor), func(t *testing.T) {
				informational := assertRecordedStatus(t, protoMajor, write)
				assert.Equal(t, []int{http.StatusEarlyHints}, informational)
			})
		}
	}
}

// assertRecordedStatus checks that the recorded status is the one a real client receives.
// It returns the informational statuses that the client received before it.
func assertRecordedStatus(t *testing.T, protoMajor int, write func(*testing.T, http.ResponseWriter)) []int {
	t.Helper()

	recorded := make(chan int, 1)

	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Without a recorded status, the check below fails instead of waiting forever.
		defer close(recorded)

		rw := newResponseWriter(w, r.ProtoMajor)
		write(t, rw)

		recorded <- rw.statusCode
	}))
	server.EnableHTTP2 = protoMajor == 2
	server.StartTLS()

	defer server.Close()

	var informational []int

	ctx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
		Got1xxResponse: func(code int, _ textproto.MIMEHeader) error {
			informational = append(informational, code)

			return nil
		},
	})

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	require.NoError(t, err)

	resp, err := server.Client().Do(req)
	require.NoError(t, err)

	// Closing the body aborts an HTTP/2 stream, so let the handler finish first.
	status, ok := <-recorded

	require.NoError(t, resp.Body.Close())
	require.Equal(t, protoMajor, resp.ProtoMajor)
	require.True(t, ok, "the handler exited before recording a status")
	assert.Equal(t, resp.StatusCode, status)

	return informational
}

func TestResponseWriterSwitchingProtocols(t *testing.T) {
	rw := newResponseWriter(httptest.NewRecorder(), 1)
	rw.WriteHeader(http.StatusSwitchingProtocols)
	rw.WriteHeader(http.StatusInternalServerError)

	assert.Equal(t, http.StatusSwitchingProtocols, rw.statusCode)
}

type failingFlusher struct {
	*httptest.ResponseRecorder
	err error
}

func (w failingFlusher) FlushError() error {
	w.Flush()

	return w.err
}

func TestResponseWriterFlushError(t *testing.T) {
	t.Run("transport error after commitment", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		flushErr := errors.New("transport failed")
		rw := newResponseWriter(failingFlusher{recorder, flushErr}, 1)

		require.ErrorIs(t, http.NewResponseController(rw).Flush(), flushErr)
		rw.WriteHeader(http.StatusInternalServerError)

		assert.Equal(t, http.StatusOK, recorder.Code)
		assert.Equal(t, recorder.Code, rw.statusCode)
	})

	t.Run("unsupported flush leaves status open", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		rw := newResponseWriter(struct{ http.ResponseWriter }{recorder}, 1)

		require.ErrorIs(t, http.NewResponseController(rw).Flush(), http.ErrNotSupported)
		rw.WriteHeader(http.StatusServiceUnavailable)

		assert.Equal(t, http.StatusServiceUnavailable, recorder.Code)
		assert.Equal(t, recorder.Code, rw.statusCode)
	})
}
