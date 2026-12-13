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
	"encoding/base64"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
)

// FuzzUnmarshalKubeconfig tests UnmarshalKubeconfig with various inputs.
func FuzzUnmarshalKubeconfig(f *testing.F) {
	// Seed corpus with representative inputs.
	f.Add([]byte("apiVersion: v1\nkind: Config\n")) // minimal valid
	f.Add([]byte(""))                               // empty
	f.Add([]byte("contexts: [}"))                   // malformed YAML
	f.Add([]byte("not yaml at all: : :"))           // invalid YAML

	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = kubeconfig.UnmarshalKubeconfig(data)
	})
}

// FuzzValidateSharedDynamicKubeconfig checks that a document accepted by the
// shared upload validator is also accepted by the context-level shared check.
func FuzzValidateSharedDynamicKubeconfig(f *testing.F) {
	f.Add([]byte("apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: https://a.example\n" +
		"contexts:\n- name: x\n  context:\n    cluster: c\n    user: u\nusers:\n- name: u\n  user:\n    token: t\n"))
	f.Add([]byte("apiVersion: v1\nkind: Config\nusers:\n- name: u\n  user:\n    exec:\n      command: sh\n"))
	f.Add([]byte("apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    certificate-authority: /etc/ca\n"))

	f.Fuzz(func(t *testing.T, data []byte) {
		encoded := base64.StdEncoding.EncodeToString(data)
		if kubeconfig.ValidateSharedDynamicKubeconfig(encoded) != nil {
			return
		}

		contexts, _, err := kubeconfig.LoadContextsFromBase64String(encoded, kubeconfig.DynamicCluster)
		if err != nil {
			return
		}

		for i := range contexts {
			if err := contexts[i].ConfigureSharedDynamic(networkpolicy.Allowances{}); err != nil {
				t.Fatalf("upload validator accepted a context the shared check rejects: %v", err)
			}
		}
	})
}
