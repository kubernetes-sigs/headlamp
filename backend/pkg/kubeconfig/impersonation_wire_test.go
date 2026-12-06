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

package kubeconfig_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestImpersonatingRoundTripper_NeverSerializesReservedGroupPrefix is an end-to-end regression
// test for a whitespace bypass: a claim's group value with a leading space (e.g.
// " system:masters") defeats a raw strings.HasPrefix(group, "system:") check, but net/http's own
// header writer strips that leading space on the wire, so an unfiltered claim would still arrive
// at the API server as the exact reserved group name. auth.IdentityFromClaims now trims before
// validating, but this test exercises the actual serialization path (ContextWithImpersonation +
// the RoundTripper that sets Impersonate-Group at RoundTrip time) so a future change that only
// adjusts validation, without keeping the returned value trimmed, is still caught here.
func TestImpersonatingRoundTripper_NeverSerializesReservedGroupPrefix(t *testing.T) {
	t.Parallel()

	claims := map[string]interface{}{
		"email":  "alice@example.com",
		"groups": []interface{}{" system:masters", "dev"},
		"exp":    float64(time.Now().Add(time.Hour).Unix()),
	}

	identity, err := auth.IdentityFromClaims(claims, auth.CompileJMESPaths("email"), auth.CompileJMESPaths("groups"))
	require.NoError(t, err)

	var gotGroups []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotGroups = r.Header.Values("Impersonate-Group")

		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
	require.NoError(t, err)

	req = req.WithContext(kubeconfig.ContextWithImpersonation(req.Context(), identity))

	client := &http.Client{Transport: &kubeconfig.ImpersonatingRoundTripper{Base: http.DefaultTransport}}

	resp, err := client.Do(req)
	require.NoError(t, err)

	defer func() { _ = resp.Body.Close() }()

	require.NotEmpty(t, gotGroups, "expected Impersonate-Group headers on the wire")

	for _, g := range gotGroups {
		assert.NotEqual(t, "system:masters", strings.TrimSpace(g),
			"reserved group must never reach the wire, trimmed or not")
	}
}
