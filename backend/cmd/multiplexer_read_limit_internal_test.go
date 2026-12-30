/*
Copyright 2026 The Kubernetes Authors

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

package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func dialMultiplexerClient(t *testing.T) *websocket.Conn {
	t.Helper()

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	server := httptest.NewServer(http.HandlerFunc(m.HandleClientWebSocket))
	t.Cleanup(server.Close)

	url := "ws" + strings.TrimPrefix(server.URL, "http")

	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)

	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}

	t.Cleanup(func() { _ = conn.Close() })

	return conn
}

// requestMessageOfSize returns a request without routing fields, which the
// multiplexer answers with an error message, padded to exactly size bytes.
func requestMessageOfSize(t *testing.T, size int) []byte {
	t.Helper()

	const base = `{"type":"REQUEST","requestId":"r1","data":""}`

	require.LessOrEqual(t, len(base), size)

	return []byte(base + strings.Repeat(" ", size-len(base)))
}

func TestMultiplexerClosesClientSendingOversizedMessage(t *testing.T) {
	conn := dialMultiplexerClient(t)

	require.NoError(t, conn.WriteMessage(websocket.TextMessage,
		requestMessageOfSize(t, int(maxClientMessageBytes)+1)))

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))

	_, _, err := conn.ReadMessage()

	var closeErr *websocket.CloseError

	require.ErrorAs(t, err, &closeErr)
	assert.Equal(t, websocket.CloseMessageTooBig, closeErr.Code)
}

// readRequestReplies reads the two replies the multiplexer sends for a request
// without routing fields: an error message and an acknowledgement, in either
// order.
func readRequestReplies(t *testing.T, conn *websocket.Conn) string {
	t.Helper()

	var replies strings.Builder

	for i := 0; i < 2; i++ {
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))

		_, reply, err := conn.ReadMessage()

		require.NoError(t, err)

		replies.Write(reply)
	}

	return replies.String()
}

func assertRequestAnswered(t *testing.T, replies string) {
	t.Helper()

	assert.Contains(t, replies, "missing required routing fields")
	assert.Contains(t, replies, `"type":"ACK"`)
}

func TestMultiplexerAcceptsClientMessageAtLimit(t *testing.T) {
	conn := dialMultiplexerClient(t)

	require.NoError(t, conn.WriteMessage(websocket.TextMessage,
		requestMessageOfSize(t, int(maxClientMessageBytes))))

	// The message is parsed and answered, so the connection is still open.
	assertRequestAnswered(t, readRequestReplies(t, conn))
}

func TestMultiplexerKeepsServingAfterNormalMessages(t *testing.T) {
	conn := dialMultiplexerClient(t)

	for i := 0; i < 3; i++ {
		require.NoError(t, conn.WriteMessage(websocket.TextMessage, requestMessageOfSize(t, 1024)))
		assertRequestAnswered(t, readRequestReplies(t, conn))
	}
}
