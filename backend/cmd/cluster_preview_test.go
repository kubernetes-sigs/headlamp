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

package main

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/stretchr/testify/assert"
)

func previewKubeconfig(server, user string) string {
	config := fmt.Sprintf(
		"apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: %s\n"+
			"users:\n- name: test\n  user:\n    %s\n"+
			"contexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n",
		server, user,
	)

	return base64.StdEncoding.EncodeToString([]byte(config))
}

func TestPreviewSharedCluster(t *testing.T) {
	cases := []struct {
		name    string
		server  string
		user    string
		network string
		allowed bool
		reason  string
	}{
		{"public destination", "https://1.1.1.1:6443", "token: example", "", true, ""},
		{"blocked private destination", "https://127.0.0.1:6443", "token: example", "", false, "blocked_destination"},
		{"allowed private destination", "https://127.0.0.1:6443", "token: example", "127.0.0.0/8", true, ""},
		{"blocked port", "https://1.1.1.1:1234", "token: example", "", false, "blocked_port"},
		{"host file credential", "https://1.1.1.1:6443", "tokenFile: /tmp/token", "", false, "unsupported_credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{HeadlampCFG: &headlampconfig.HeadlampCFG{}}}
			config.UseInCluster = true
			config.DynamicClusterAllowedNetworks = tc.network
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/cluster/preview", nil)
			result := config.previewSharedCluster(request, previewKubeconfig(tc.server, tc.user))
			assert.Equal(t, clusterPreviewResult{Applicable: true, Allowed: tc.allowed, Reason: tc.reason}, result)
		})
	}
}

func TestPreviewClusterHandler(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{UseInCluster: true},
		},
	}
	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/cluster/preview", strings.NewReader(`{"kubeconfig":"invalid"}`),
	)
	response := httptest.NewRecorder()
	config.previewCluster(response, request)
	assert.Equal(t, 200, response.Code)
	assert.JSONEq(t, `{"applicable":true,"allowed":false,"reason":"invalid_kubeconfig"}`, response.Body.String())

	config.UseInCluster = false
	request = httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/cluster/preview", strings.NewReader(`{"kubeconfig":"invalid"}`),
	)
	response = httptest.NewRecorder()
	config.previewCluster(response, request)
	assert.JSONEq(t, `{"applicable":false,"allowed":true}`, response.Body.String())
}
