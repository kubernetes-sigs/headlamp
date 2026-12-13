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
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
)

// helmRepositoryAuthority contains only non-secret connection and trust inputs
// that distinguish per-user Helm repository stores. Credentials are excluded
// so tokens cannot affect file-system layout or appear in serialized scope.
type helmRepositoryAuthority struct {
	ContextKey      string `json:"contextKey"`
	Source          string `json:"source"`
	ClusterID       string `json:"clusterID"`
	Server          string `json:"server"`
	TLSServerName   string `json:"tlsServerName"`
	CAData          []byte `json:"caData"`
	CAFile          string `json:"caFile"`
	CAFileData      []byte `json:"caFileData"`
	Insecure        bool   `json:"insecure"`
	ProxyURL        string `json:"proxyURL"`
	OIDCIssuer      string `json:"oidcIssuer"`
	OIDCClientID    string `json:"oidcClientID"`
	OIDCCACert      string `json:"oidcCACert"`
	OIDCInsecure    *bool  `json:"oidcInsecure"`
	OIDCProxyURL    string `json:"oidcProxyURL"`
	OIDCProxyCACert string `json:"oidcProxyCACert"`
	OIDCProxyUnsafe bool   `json:"oidcProxyUnsafe"`
}

// maxHelmScopeCAFileSize bounds configured CA material used in scope hashing.
const maxHelmScopeCAFileSize int64 = 1 << 20

// readHelmScopeCAFile bounds trusted configured CA reads used in storage
// authority hashing; caller-supplied dynamic paths are rejected earlier.
func readHelmScopeCAFile(path string) ([]byte, error) {
	return kubeconfig.ReadBoundedRegularFile(path, maxHelmScopeCAFileSize, "cluster CA")
}

// effectiveHelmOIDCConfig materializes legacy auth-provider OIDC settings when
// needed and leaves non-OIDC contexts without an effective OIDC scope.
func effectiveHelmOIDCConfig(kContext *kubeconfig.Context) (*kubeconfig.OidcConfig, error) {
	if kContext.OidcConf != nil {
		return kContext.OidcConf, nil
	}

	if kContext.AuthInfo == nil ||
		kContext.AuthInfo.AuthProvider == nil ||
		kContext.AuthInfo.AuthProvider.Name != "oidc" {
		return nil, nil
	}

	return kContext.OidcConfig()
}

// addCluster adds only connection trust/proxy inputs that affect Kubernetes
// authority to scope. OIDC API proxies replace cluster TLS transport and
// therefore suppress the original cluster trust fields.
func (scope *helmRepositoryAuthority) addCluster(
	kContext *kubeconfig.Context,
	oidcConf *kubeconfig.OidcConfig,
) error {
	if kContext.Cluster == nil {
		return nil
	}

	scope.Server = kContext.Cluster.Server
	scope.ProxyURL = kContext.Cluster.ProxyURL

	// An OIDC API proxy replaces the cluster TLS transport entirely.
	if oidcConf != nil && oidcConf.APIProxy != nil {
		return nil
	}

	scope.TLSServerName = kContext.Cluster.TLSServerName
	scope.CAData = kContext.Cluster.CertificateAuthorityData
	scope.CAFile = kContext.Cluster.CertificateAuthority
	scope.Insecure = kContext.Cluster.InsecureSkipTLSVerify

	if scope.CAFile == "" {
		return nil
	}

	caData, err := readHelmScopeCAFile(scope.CAFile)
	if err != nil {
		return fmt.Errorf("reading cluster CA for Helm repository scope: %w", err)
	}

	scope.CAFileData = caData

	return nil
}

// addOIDC adds issuer, client, and API-proxy trust inputs to a repository
// authority scope without including caller credentials or tokens.
func (scope *helmRepositoryAuthority) addOIDC(oidcConf *kubeconfig.OidcConfig) {
	if oidcConf == nil {
		return
	}

	scope.OIDCIssuer = oidcConf.IdpIssuerURL

	scope.OIDCClientID = oidcConf.ClientID
	scope.OIDCInsecure = oidcConf.SkipTLSVerify

	if oidcConf.CACert != nil {
		scope.OIDCCACert = *oidcConf.CACert
	}

	if oidcConf.APIProxy != nil {
		scope.OIDCProxyURL = oidcConf.APIProxy.URL
		scope.OIDCProxyCACert = oidcConf.APIProxy.CACert
		scope.OIDCProxyUnsafe = oidcConf.APIProxy.SkipTLSVerify
	}
}

// helmRepositoryClusterID derives the same stable path-and-name identity used
// by file reloads while an imported kubeconfig is still in its request context.
func helmRepositoryClusterID(kContext *kubeconfig.Context) string {
	if kContext.ClusterID != "" {
		return kContext.ClusterID
	}

	if kContext.KubeConfigPath == "" {
		return ""
	}

	contextName := kContext.Name
	if contextName == "" {
		contextName = kContext.KubeConfigContextName
	}

	return fmt.Sprintf("%s+%s", kContext.KubeConfigPath, contextName)
}

// helmRepositoryAuthorityScope hashes neither the token nor user input into a
// response; it serializes the connection authority so Handler.ForUser can
// isolate identical usernames across clusters, sources, and trust changes.
func helmRepositoryAuthorityScope(
	_ *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
) (string, error) {
	scope := helmRepositoryAuthority{
		ContextKey: clusterName,
		Source:     kContext.SourceStr(),
		ClusterID:  helmRepositoryClusterID(kContext),
	}

	oidcConf, err := effectiveHelmOIDCConfig(kContext)
	if err != nil {
		return "", err
	}

	if err := scope.addCluster(kContext, oidcConf); err != nil {
		return "", err
	}

	scope.addOIDC(oidcConf)

	encoded, err := json.Marshal(scope)
	if err != nil {
		return "", fmt.Errorf("encoding Helm repository authority scope: %w", err)
	}

	return string(encoded), nil
}

// helmRepositoryTemplatesTrusted permits administrator defaults only for
// connections selected by the operator. A request-cached dynamic context is
// caller-controlled and may not expose trusted indexes or credentials.
func (c *HeadlampConfig) helmRepositoryTemplatesTrusted(kContext *kubeconfig.Context) bool {
	if kContext.Source != kubeconfig.DynamicCluster {
		return true
	}

	return !c.UseInCluster && !kContext.Internal && kContext.KubeConfigPath != ""
}
