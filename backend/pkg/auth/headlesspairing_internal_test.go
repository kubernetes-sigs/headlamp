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

package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const pairingTestOrigin = "http://127.0.0.1:4466"

func pairTestBrowser(t *testing.T) (http.Handler, string, *http.Cookie) {
	t.Helper()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	const code = "test-pairing-code"

	digest := sha256.Sum256([]byte(code))

	pairing, err := NewHeadlessPairing("127.0.0.1:4466", hex.EncodeToString(digest[:]))
	if err != nil {
		t.Fatal(err)
	}

	handler := pairing.Handler(pairingTestDownstream(t))

	exchange := func(requestOrigin, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequestWithContext(
			t.Context(), http.MethodPost, pairingTestOrigin+headlessPairingPath, strings.NewReader(body),
		)
		r.RemoteAddr = "127.0.0.1:12345"
		r.Header.Set("Origin", requestOrigin)

		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)

		return w
	}
	if got := exchange("http://127.0.0.1:9999", code).Code; got != http.StatusForbidden {
		t.Fatalf("cross-origin exchange returned %d", got)
	}

	if got := exchange(pairingTestOrigin, "wrong-code").Code; got != http.StatusForbidden {
		t.Fatalf("invalid code returned %d", got)
	}

	first := exchange(pairingTestOrigin, code)
	if first.Code != http.StatusOK || first.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("pairing response status = %d, cache-control = %q", first.Code, first.Header().Get("Cache-Control"))
	}

	var proof string
	if err := json.Unmarshal(first.Body.Bytes(), &proof); err != nil || proof == "" {
		t.Fatal("pairing did not return a browser proof")
	}

	cookies := (&http.Response{Header: first.Header()}).Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("pairing did not issue the expected browser cookie")
	}

	if got := exchange(pairingTestOrigin, code).Code; got != http.StatusForbidden {
		t.Fatalf("replayed code returned %d", got)
	}

	return handler, proof, cookies[0]
}

func pairingTestDownstream(t *testing.T) http.Handler {
	t.Helper()

	return NewBackendTokenMiddleware(false)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := r.Cookie(headlessSessionCookie); err == nil {
			t.Error("the pairing cookie reached the downstream handler")
		}

		if r.Header.Get(backendTokenHeader) != "" {
			t.Error("the browser proof reached the downstream handler")
		}

		if r.Header.Get("Sec-WebSocket-Protocol") == "v4.channel.k8s.io" &&
			!IsBackendTokenProtocolAuthenticated(r) {
			t.Error("WebSocket authentication was not preserved")
		}

		w.WriteHeader(http.StatusNoContent)
	}))
}

func TestHeadlessPairingBrowserSession(t *testing.T) {
	handler, proof, cookie := pairTestBrowser(t)

	cases := []struct {
		name   string
		path   string
		cookie *http.Cookie
		proof  string
		origin string
		status int
	}{
		{name: "without credentials", path: "/config", status: http.StatusForbidden},
		{name: "cookie alone", path: "/config", cookie: cookie, status: http.StatusForbidden},
		{name: "proof alone", path: "/config", proof: proof, status: http.StatusForbidden},
		{name: "paired config", path: "/config", cookie: cookie, proof: proof, status: http.StatusNoContent},
		{name: "paired reload", path: headlessPairingPath, cookie: cookie, proof: proof, status: http.StatusNoContent},
		{
			name: "other origin", path: "/config", cookie: cookie, proof: proof,
			origin: "http://127.0.0.1:9999", status: http.StatusForbidden,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, pairingTestOrigin+tc.path, nil)

			r.RemoteAddr = "127.0.0.1:12345"
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}

			if tc.cookie != nil {
				r.AddCookie(tc.cookie)
			}

			if tc.proof != "" {
				r.Header.Set(backendTokenHeader, tc.proof)
			}

			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)

			if w.Code != tc.status {
				t.Errorf("got HTTP %d, want %d", w.Code, tc.status)
			}
		})
	}
}

func TestHeadlessPairingWebSocket(t *testing.T) {
	handler, proof, cookie := pairTestBrowser(t)

	r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, pairingTestOrigin+"/wsMultiplexer", nil)
	r.RemoteAddr = "127.0.0.1:12345"
	r.Header.Set("Origin", pairingTestOrigin)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")

	protocol := backendTokenProtocolPrefix + base64.RawURLEncoding.EncodeToString([]byte(proof))
	r.Header.Set("Sec-WebSocket-Protocol", "v4.channel.k8s.io, "+protocol)
	r.AddCookie(cookie)

	ws := httptest.NewRecorder()
	handler.ServeHTTP(ws, r)

	if ws.Code != http.StatusNoContent {
		t.Errorf("paired WebSocket returned %d", ws.Code)
	}
}

func TestHeadlessPairingCodeExpires(t *testing.T) {
	const code = "expired-pairing-code"

	digest := sha256.Sum256([]byte(code))

	pairing, err := NewHeadlessPairing("127.0.0.1:4466", hex.EncodeToString(digest[:]))
	if err != nil {
		t.Fatal(err)
	}

	pairing.deadline = time.Now().Add(-time.Minute)
	if pairing.redeem([]byte(code)) {
		t.Fatal("accepted an expired pairing code")
	}
}
