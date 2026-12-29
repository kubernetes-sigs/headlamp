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
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

type clusterPreviewResult struct {
	Applicable bool   `json:"applicable"`
	Allowed    bool   `json:"allowed"`
	Reason     string `json:"reason,omitempty"`
}

// previewCluster checks a proposed import without storing credentials or making
// a connection. The normal request path checks the destination again when used.
func (c *HeadlampConfig) previewCluster(w http.ResponseWriter, r *http.Request) {
	if c.UseInCluster {
		ownerID, err := c.dynamicOwnerID(r, "")
		if err == nil && ownerID == "" {
			err = errDynamicOwnerTokenRequired
		}

		if err != nil {
			c.writeDynamicOwnerError(w, r, err)

			return
		}
	}

	var input struct {
		Kubeconfig string `json:"kubeconfig"`
	}
	if err := decodeRequestBody(w, r, &input); err != nil {
		writeDecodeError(w, err, "Invalid JSON request body")
		return
	}

	result := clusterPreviewResult{Applicable: c.UseInCluster, Allowed: true}
	if c.UseInCluster {
		result = c.previewSharedCluster(r, input.Kubeconfig)
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}

func (c *HeadlampConfig) previewSharedCluster(r *http.Request, encoded string) clusterPreviewResult {
	denied := func(reason string) clusterPreviewResult {
		return clusterPreviewResult{Applicable: true, Reason: reason}
	}
	if encoded == "" {
		return denied("invalid_kubeconfig")
	}

	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return denied("invalid_kubeconfig")
	}

	config, err := clientcmd.Load(data)
	if err != nil || len(config.Contexts) == 0 {
		return denied("invalid_kubeconfig")
	}

	if err := kubeconfig.ValidateSharedDynamicKubeconfig(encoded); err != nil {
		return denied("unsupported_credentials")
	}

	allowances, err := c.dynamicClusterAllowances()
	if err != nil {
		return denied("policy_unavailable")
	}

	policy := networkpolicy.Policy{Allowed: allowances.Networks, Ports: allowances.Ports}

	lookupContext, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	if reason := previewConfigDenial(lookupContext, policy, config); reason != "" {
		return denied(reason)
	}

	return clusterPreviewResult{Applicable: true, Allowed: true}
}

// previewConfigDenial checks each distinct cluster used by the contexts once
// and returns the first denial reason, or "" if all destinations are allowed.
func previewConfigDenial(ctx context.Context, policy networkpolicy.Policy, config *clientcmdapi.Config) string {
	checkedClusters := map[string]bool{}

	for _, selectedContext := range config.Contexts {
		if selectedContext == nil {
			return "invalid_kubeconfig"
		}

		cluster := config.Clusters[selectedContext.Cluster]
		if cluster == nil {
			return "invalid_kubeconfig"
		}

		if checkedClusters[selectedContext.Cluster] {
			continue
		}

		checkedClusters[selectedContext.Cluster] = true

		if reason := previewDestinationDenial(ctx, policy, cluster.Server); reason != "" {
			return reason
		}
	}

	return ""
}

// previewDestinationDenial returns the denial reason for a cluster server URL, or "" if it is allowed.
func previewDestinationDenial(ctx context.Context, policy networkpolicy.Policy, rawServer string) string {
	server, err := url.Parse(rawServer)
	if err != nil || server.Hostname() == "" || (server.Scheme != httpScheme && server.Scheme != httpsScheme) {
		return "invalid_destination"
	}

	port := server.Port()
	if port == "" {
		if server.Scheme == httpsScheme {
			port = "443"
		} else {
			port = "80"
		}
	}

	portNumber, err := strconv.ParseUint(port, 10, 16)
	if err != nil || !policy.AllowsPort(uint16(portNumber)) {
		return "blocked_port"
	}

	_, err = policy.Resolve(ctx, "tcp", net.JoinHostPort(server.Hostname(), port))
	if err != nil {
		if errors.Is(err, networkpolicy.ErrDestinationDenied) {
			return "blocked_destination"
		}

		return "unresolved_destination"
	}

	return ""
}
