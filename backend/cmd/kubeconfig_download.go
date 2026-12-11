// Copyright 2026 The Kubernetes Authors.
//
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

package main

import (
	"encoding/base64"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// kubeloginInstallHint is shown by kubectl when the kubelogin plugin is missing.
const kubeloginInstallHint = "This kubeconfig needs the kubelogin kubectl plugin (kubectl oidc-login). " +
	"Install it from https://github.com/int128/kubelogin"

// kubeconfigDownloadHTTPSError is returned instead of a kubeconfig whose server
// URL is not HTTPS.
const kubeconfigDownloadHTTPSError = "kubeconfig download requires Headlamp to be served over HTTPS, " +
	"because kubectl sends credentials only over HTTPS"

// kubeconfigDownloadOIDCSettings returns the issuer URL and client ID that
// kubelogin uses for kContext. It reads no files, so the cluster list can call
// it for every context.
func (c *HeadlampConfig) kubeconfigDownloadOIDCSettings(kContext *kubeconfig.Context) (string, string) {
	var issuer, clientID string

	switch {
	case kContext.OidcConf != nil:
		issuer = kContext.OidcConf.IdpIssuerURL
		clientID = kContext.OidcConf.ClientID
	case kContext.AuthInfo != nil && kContext.AuthInfo.AuthProvider != nil:
		issuer = kContext.AuthInfo.AuthProvider.Config["idp-issuer-url"]
		clientID = kContext.AuthInfo.AuthProvider.Config["client-id"]
	}

	if c.OidcCLIClientID != "" {
		clientID = c.OidcCLIClientID
	}

	return issuer, clientID
}

// kubeconfigDownloadAvailable reports whether users can download a kubeconfig
// for kContext. The kubeconfig sends kubectl requests through the Headlamp
// cluster proxy with the user's own OIDC token, so it is offered only where
// each user signs in with OIDC and the proxy forwards that token.
func (c *HeadlampConfig) kubeconfigDownloadAvailable(kContext *kubeconfig.Context) bool {
	if !c.EnableKubeconfigDownload || kContext == nil || kContext.Error != "" ||
		kContext.Source == kubeconfig.DynamicCluster || kContext.Internal ||
		!kContext.RequiresUserAuthentication() || c.shouldUseUnsafeServiceAccountTokenForContext(kContext) {
		return false
	}

	// kubectl cannot send the desktop backend token, so the backend would
	// reject its requests before they reach the cluster proxy.
	if !c.UseInCluster && os.Getenv("HEADLAMP_BACKEND_TOKEN") != "" {
		return false
	}

	issuer, clientID := c.kubeconfigDownloadOIDCSettings(kContext)

	return issuer != "" && clientID != ""
}

// kubeconfigDownloadServerURL returns the cluster proxy URL that kubectl talks
// to. The origin of a configured OIDC callback URL is trusted over the request
// Host header.
func (c *HeadlampConfig) kubeconfigDownloadServerURL(r *http.Request, clusterName string) *url.URL {
	scheme := getUrlScheme(r)

	// getUrlScheme treats localhost as HTTP, even when Headlamp serves it over TLS.
	if r.TLS != nil && auth.GetForwardedProto(r) == "" {
		scheme = httpsScheme
	}

	serverURL := &url.URL{Scheme: scheme, Host: r.Host}

	if c.OidcCallbackURL != "" {
		callbackURL, err := url.Parse(c.OidcCallbackURL)
		if err == nil && (callbackURL.Scheme == httpsScheme || callbackURL.Scheme == httpScheme) &&
			callbackURL.Hostname() != "" && callbackURL.User == nil {
			serverURL = &url.URL{Scheme: callbackURL.Scheme, Host: callbackURL.Host}
		}
	}

	serverURL.Path = strings.TrimRight(c.BaseURL, "/") + "/clusters/" + clusterName

	return serverURL
}

// kubeloginArgs returns the kubelogin arguments for the downloaded kubeconfig.
// kubelogin runs as a public client, so the client secret is never included.
// The token type follows -oidc-use-access-token, so kubectl sends the same
// kind of token as the Headlamp UI. kubelogin uses PKCE on its own only when the
// provider advertises it, so -oidc-use-pkce is passed on as well.
func (c *HeadlampConfig) kubeloginArgs(issuer, clientID string, oidcConf *kubeconfig.OidcConfig) []string {
	args := []string{
		"oidc-login",
		"get-token",
		"--oidc-issuer-url=" + issuer,
		"--oidc-client-id=" + clientID,
	}

	// kubelogin always requests the openid scope.
	for _, scope := range oidcConf.Scopes {
		scope = strings.TrimSpace(scope)
		if scope != "" && scope != "openid" {
			args = append(args, "--oidc-extra-scope="+scope)
		}
	}

	if c.OidcUseAccessToken {
		args = append(args, "--oidc-use-access-token")
	}

	if c.OidcUsePKCE {
		args = append(args, "--oidc-pkce-method=S256")
	}

	if oidcConf.CACert != nil && *oidcConf.CACert != "" {
		args = append(args,
			"--certificate-authority-data="+base64.StdEncoding.EncodeToString([]byte(*oidcConf.CACert)))
	}

	return args
}

// newDownloadKubeconfig returns a kubeconfig with one context named after the
// cluster that authenticates with kubelogin.
func newDownloadKubeconfig(clusterName, serverURL string, args []string) *api.Config {
	downloaded := api.NewConfig()
	downloaded.Clusters[clusterName] = &api.Cluster{Server: serverURL}
	downloaded.AuthInfos[clusterName] = &api.AuthInfo{
		Exec: &api.ExecConfig{
			APIVersion:      "client.authentication.k8s.io/v1",
			Command:         "kubectl",
			Args:            args,
			InstallHint:     kubeloginInstallHint,
			InteractiveMode: api.IfAvailableExecInteractiveMode,
		},
	}
	downloaded.Contexts[clusterName] = &api.Context{Cluster: clusterName, AuthInfo: clusterName}
	downloaded.CurrentContext = clusterName

	return downloaded
}

// handleKubeconfigDownload returns a kubeconfig for the cluster in the route.
// It points kubectl at the Headlamp cluster proxy and signs in with kubelogin,
// so every kubectl request carries the user's own OIDC token and takes the
// same proxy path as the Headlamp UI.
func (c *HeadlampConfig) handleKubeconfigDownload(w http.ResponseWriter, r *http.Request) {
	clusterName := mux.Vars(r)["clusterName"]

	contextKey, err := c.getContextKeyForRequest(r)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	_, kContext, err := c.getContextWithWebSocketFallback(r, contextKey)
	if err != nil || !c.kubeconfigDownloadAvailable(kContext) {
		http.NotFound(w, r)
		return
	}

	// kubectl loads no credentials for a server URL that is not HTTPS, so its
	// requests would reach the cluster proxy without the user's token.
	serverURL := c.kubeconfigDownloadServerURL(r, clusterName)
	if serverURL.Scheme != httpsScheme {
		http.Error(w, kubeconfigDownloadHTTPSError, http.StatusConflict)
		return
	}

	// The error can name a CA file path, so it is only logged.
	oidcConf, err := kContext.OidcConfig()
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err,
			"reading OIDC config for kubeconfig download")
		http.Error(w, "kubeconfig download is not available", http.StatusInternalServerError)

		return
	}

	issuer, clientID := c.kubeconfigDownloadOIDCSettings(kContext)
	args := c.kubeloginArgs(issuer, clientID, oidcConf)

	data, err := clientcmd.Write(*newDownloadKubeconfig(clusterName, serverURL.String(), args))
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err, "writing downloaded kubeconfig")
		http.Error(w, "kubeconfig download is not available", http.StatusInternalServerError)

		return
	}

	w.Header().Set("Content-Type", "application/yaml")
	w.Header().Set("Cache-Control", "no-store")

	if disposition := mime.FormatMediaType("attachment",
		map[string]string{"filename": clusterName + "-kubeconfig.yaml"}); disposition != "" {
		w.Header().Set("Content-Disposition", disposition)
	}

	if _, err := w.Write(data); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err, "writing kubeconfig response")
	}
}
