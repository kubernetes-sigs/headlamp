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
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	authenticationv1 "k8s.io/api/authentication/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd/api"
)

var (
	errDynamicOwnerAuthentication = errors.New("dynamic cluster owner authentication failed")
	errDynamicOwnerTokenRequired  = errors.New("dynamic cluster owner credential required")
	errDynamicOwnerUnavailable    = errors.New("dynamic cluster owner authentication unavailable")
)

// dynamicOwnerID returns a stable, non-reversible owner key. In shared mode
// the identity is confirmed by the trusted hosting cluster, never by
// X-HEADLAMP-USER-ID.
func (c *HeadlampConfig) dynamicOwnerID(r *http.Request, clusterName string) (string, error) {
	if !c.UseInCluster {
		return r.Header.Get("X-HEADLAMP-USER-ID"), nil
	}

	authContext, err := c.trustedAuthenticationContext(clusterName)
	if err != nil {
		if !dynamicOwnerHeaderCredential(r, c) {
			return "", fmt.Errorf("%w: %v", errDynamicOwnerTokenRequired, err)
		}

		return "", fmt.Errorf("%w: %v", errDynamicOwnerAuthentication, err)
	}

	token, err := dynamicOwnerToken(r, authContext, c)
	if err != nil {
		return "", err
	}

	reviewContext, err := authenticationReviewContext(authContext, token)
	if err != nil {
		return "", err
	}

	client, err := reviewContext.ClientSetWithToken(token)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	review, err := client.AuthenticationV1().SelfSubjectReviews().Create(
		ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		status := ""

		switch {
		case apierrors.IsUnauthorized(err):
			status = "invalid credential"
		case apierrors.IsForbidden(err):
			status = "credential is not allowed to authenticate"
		case apierrors.IsTimeout(err), apierrors.IsServerTimeout(err),
			apierrors.IsServiceUnavailable(err), apierrors.IsInternalError(err):
			return "", fmt.Errorf("%w: %s", errDynamicOwnerUnavailable, err)
		default:
			return "", fmt.Errorf("%w: %s", errDynamicOwnerUnavailable, err)
		}

		return "", fmt.Errorf("%w: %s", errDynamicOwnerAuthentication, status)
	}

	return reviewedDynamicOwnerID(authContext, review.Status.UserInfo)
}

func authenticationReviewContext(
	authContext *kubeconfig.Context,
	token string,
) (*kubeconfig.Context, error) {
	apiProxy, err := authContext.APIProxy()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	reviewContext := authContext.Copy()
	reviewContext.AuthInfo = &api.AuthInfo{Token: token}
	reviewContext.OidcConf = nil

	if apiProxy != nil {
		proxyCopy := *apiProxy
		reviewContext.OidcConf = &kubeconfig.OidcConfig{APIProxy: &proxyCopy}
	}

	return reviewContext, nil
}

func reviewedDynamicOwnerID(
	authContext *kubeconfig.Context,
	user authenticationv1.UserInfo,
) (string, error) {
	if user.Username == "" || user.Username == "system:anonymous" {
		return "", fmt.Errorf("%w: anonymous identity", errDynamicOwnerAuthentication)
	}

	groups := append([]string(nil), user.Groups...)
	slices.Sort(groups)

	realm, err := trustedAuthenticationRealm(authContext)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	identity := strings.Join([]string{
		realm,
		user.Username,
		user.UID,
		strings.Join(groups, "\x00"),
	}, "\x01")

	digest := sha256.Sum256([]byte(identity))

	return "auth-" + hex.EncodeToString(digest[:]), nil
}

func dynamicOwnerHeaderCredential(r *http.Request, c *HeadlampConfig) bool {
	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" &&
		strings.TrimSpace(r.Header.Get(c.ProxyAuthTokenHeader)) != "" {
		return true
	}

	return strings.TrimSpace(r.Header.Get("Authorization")) != ""
}

func dynamicOwnerToken(
	r *http.Request, trusted *kubeconfig.Context, c *HeadlampConfig,
) (string, error) {
	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" {
		values := r.Header.Values(c.ProxyAuthTokenHeader)
		if len(values) > 1 {
			return "", fmt.Errorf("%w: multiple proxy credential headers", errDynamicOwnerAuthentication)
		}

		if len(values) == 1 && auth.BearerTokenValue(values[0]) != "" {
			return auth.BearerTokenValue(values[0]), nil
		}
	}

	authorizations := r.Header.Values("Authorization")
	if len(authorizations) > 1 {
		return "", fmt.Errorf("%w: multiple authorization headers", errDynamicOwnerAuthentication)
	}

	if len(authorizations) == 1 && requestBearerToken(r) != "" {
		return requestBearerToken(r), nil
	}

	// A destination-bound stateless cookie is not a hosting-cluster login.
	// Only the cookie belonging to the trusted authentication context may
	// establish the principal that owns shared state.
	if trusted != nil {
		if token := tokenFromCookie(r, trusted.Name); token != "" {
			return token, nil
		}
	}

	return "", fmt.Errorf("%w: %w",
		errDynamicOwnerAuthentication, errDynamicOwnerTokenRequired)
}

func (c *HeadlampConfig) trustedAuthenticationContext(clusterName string) (*kubeconfig.Context, error) {
	return trustedAuthenticationContextFromStore(c.KubeConfigStore, clusterName)
}

func trustedAuthenticationContextFromStore(
	store kubeconfig.ContextStore,
	clusterName string,
) (*kubeconfig.Context, error) {
	contexts, err := store.GetContexts()
	if err != nil {
		return nil, err
	}

	if clusterName != "" {
		if selected, err := store.GetContext(clusterName); err == nil &&
			isTrustedDynamicAuthenticationSource(selected) {
			return selected.Copy(), nil
		}
	}

	for _, source := range []int{
		kubeconfig.InCluster,
		kubeconfig.KubeConfig,
	} {
		for _, context := range contexts {
			if context.Source == source && isTrustedDynamicAuthenticationSource(context) {
				return context.Copy(), nil
			}
		}
	}

	return nil, errors.New("no trusted authentication connection")
}

func isTrustedDynamicAuthenticationSource(context *kubeconfig.Context) bool {
	return context != nil &&
		!context.Internal &&
		context.Error == "" &&
		(context.Source == kubeconfig.InCluster ||
			context.Source == kubeconfig.KubeConfig ||
			context.Source == kubeconfig.ClusterInventory ||
			context.Source == kubeconfig.DiscoveredCluster)
}

func (c *HeadlampConfig) mayForwardRequestCredentials(
	ownerID string, dynamic *kubeconfig.Context, clusterName string,
) bool {
	if !strings.HasPrefix(ownerID, "auth-") {
		return false
	}

	trusted, err := c.trustedAuthenticationContext(clusterName)
	if err != nil || trusted == nil {
		return false
	}

	return dynamicConnectionsMatch(dynamic, trusted)
}

func currentDynamicCredentialBinding(
	store kubeconfig.ContextStore,
	ownerID string,
	dynamic *kubeconfig.Context,
	clusterName string,
) (*kubeconfig.Context, bool) {
	if !strings.HasPrefix(ownerID, "auth-") {
		return nil, false
	}

	trusted, err := trustedAuthenticationContextFromStore(store, clusterName)
	if err != nil || trusted == nil {
		return nil, false
	}

	binding := dynamic.Copy()
	if !dynamicConnectionsMatch(binding, trusted) {
		return nil, false
	}

	binding.ForwardRequestCredentials = true

	return binding, true
}

func (c *HeadlampConfig) revalidateDynamicCredentialBinding(
	context *kubeconfig.Context,
	clusterName string,
) *kubeconfig.Context {
	if context == nil || !context.SharedDynamicCluster {
		return context
	}

	binding, forwardRequestCredentials := currentDynamicCredentialBinding(
		c.KubeConfigStore, context.OwnerID, context, clusterName)
	if (forwardRequestCredentials == context.ForwardRequestCredentials) &&
		(binding == nil || sameTrustedBinding(context, binding)) {
		return context
	}

	resolved := binding
	if resolved == nil {
		resolved = context.Copy()
	}

	resolved.ForwardRequestCredentials = forwardRequestCredentials

	return resolved
}

func sameTrustedBinding(
	current, candidate *kubeconfig.Context,
) bool {
	if current == nil || candidate == nil ||
		current.Cluster == nil || candidate.Cluster == nil {
		return false
	}

	a := current.Cluster

	b := candidate.Cluster
	if a.InsecureSkipTLSVerify != b.InsecureSkipTLSVerify ||
		a.TLSServerName != b.TLSServerName ||
		a.CertificateAuthority != b.CertificateAuthority ||
		!bytes.Equal(a.CertificateAuthorityData, b.CertificateAuthorityData) {
		return false
	}

	currentProxy := current.TrustedDynamicAPIProxy
	candidateProxy := candidate.TrustedDynamicAPIProxy

	switch {
	case currentProxy == nil && candidateProxy == nil:
		return true
	case currentProxy == nil || candidateProxy == nil:
		return false
	default:
		return currentProxy.URL == candidateProxy.URL &&
			currentProxy.CACert == candidateProxy.CACert &&
			currentProxy.SkipTLSVerify == candidateProxy.SkipTLSVerify
	}
}

//nolint:gocyclo,funlen // URL, proxy, TLS, and CA checks form one trust decision.
func dynamicConnectionsMatch(dynamic, trusted *kubeconfig.Context) bool {
	if dynamic == nil || trusted == nil || dynamic.Cluster == nil || trusted.Cluster == nil {
		return false
	}

	dynamicURL, err := dynamic.UpstreamURL()
	if err != nil {
		return false
	}

	trustedURL, err := trusted.UpstreamURL()
	if err != nil || dynamicURL.String() != trustedURL.String() {
		return false
	}

	destination := dynamic.Cluster
	authority := trusted.Cluster

	dynamicProxy, err := dynamic.APIProxy()
	if err != nil {
		return false
	}

	trustedProxy, err := trusted.APIProxy()
	if err != nil {
		return false
	}

	hasExplicitTrust := dynamicProxy != nil ||
		destination.InsecureSkipTLSVerify ||
		destination.TLSServerName != "" ||
		destination.CertificateAuthority != "" ||
		len(destination.CertificateAuthorityData) > 0

	if trustedProxy != nil && dynamicProxy == nil {
		hasExplicitProxyTrust := destination.InsecureSkipTLSVerify ||
			destination.TLSServerName != "" ||
			destination.CertificateAuthority != "" ||
			len(destination.CertificateAuthorityData) > 0
		if hasExplicitProxyTrust &&
			(destination.InsecureSkipTLSVerify != trustedProxy.SkipTLSVerify ||
				destination.TLSServerName != "" ||
				destination.CertificateAuthority != "" ||
				!bytes.Equal(destination.CertificateAuthorityData, []byte(trustedProxy.CACert))) {
			return false
		}

		dynamic.TrustedDynamicAPIProxy = trustedProxy.Copy()
		destination.InsecureSkipTLSVerify = trustedProxy.SkipTLSVerify
		destination.TLSServerName = ""
		destination.CertificateAuthority = ""
		destination.CertificateAuthorityData = []byte(trustedProxy.CACert)

		return true
	}

	dynamicTLS, err := connectionTLSIdentity(dynamic, false)
	if err != nil && hasExplicitTrust {
		return false
	}

	trustedTLS, err := connectionTLSIdentity(trusted, true)
	if err != nil {
		return false
	}

	if hasExplicitTrust && dynamicTLS != trustedTLS {
		return false
	}

	// A browser-delivered kubeconfig commonly includes the server but omits
	// private cluster CA data. Bind it to the trusted server's complete TLS
	// identity instead of accepting a looser authority for a replacement.
	destination.InsecureSkipTLSVerify = authority.InsecureSkipTLSVerify
	destination.TLSServerName = authority.TLSServerName
	destination.CertificateAuthority = ""

	caData := append([]byte(nil), authority.CertificateAuthorityData...)
	if authority.CertificateAuthority != "" {
		caData, err = readTrustedCA(authority.CertificateAuthority)
		if err != nil {
			return false
		}
	}

	destination.CertificateAuthorityData = caData

	return true
}

func trustedAuthenticationRealm(context *kubeconfig.Context) (string, error) {
	upstream, err := context.UpstreamURL()
	if err != nil {
		return "", err
	}

	tlsIdentity, err := connectionTLSIdentity(context, true)
	if err != nil {
		return "", err
	}

	digest := sha256.Sum256([]byte(upstream.String() + "\x00" + tlsIdentity))

	return hex.EncodeToString(digest[:]), nil
}

func connectionTLSIdentity(context *kubeconfig.Context, allowCAFile bool) (string, error) {
	if context == nil {
		return "", errors.New("connection is nil")
	}

	proxy, err := context.APIProxy()
	if err != nil {
		return "", err
	}

	if proxy != nil {
		return fmt.Sprintf("proxy\x00%t\x00%s", proxy.SkipTLSVerify, proxy.CACert), nil
	}

	cluster := context.Cluster
	if cluster == nil {
		return "", errors.New("connection cluster is nil")
	}

	caData := append([]byte(nil), cluster.CertificateAuthorityData...)
	if cluster.CertificateAuthority != "" {
		if !allowCAFile {
			return "", errors.New("caller-supplied CA file is not trusted")
		}

		caData, err = readTrustedCA(cluster.CertificateAuthority)
		if err != nil {
			return "", err
		}
	}

	return fmt.Sprintf(
		"cluster\x00%t\x00%s\x00%s",
		cluster.InsecureSkipTLSVerify,
		cluster.TLSServerName,
		hex.EncodeToString(caData),
	), nil
}

func readTrustedCA(path string) ([]byte, error) {
	const maxTrustedCABytes = 1 << 20

	file, err := os.Open(path) //nolint:gosec // Path comes from operator-loaded kubeconfig.
	if err != nil {
		return nil, err
	}

	data, readErr := io.ReadAll(io.LimitReader(file, maxTrustedCABytes+1))

	closeErr := file.Close()
	if readErr != nil {
		return nil, errors.Join(readErr, closeErr)
	}

	if closeErr != nil {
		return nil, closeErr
	}

	if len(data) > maxTrustedCABytes {
		return nil, fmt.Errorf("trusted CA file exceeds %d bytes", maxTrustedCABytes)
	}

	return data, nil
}

// dynamicOwnerIDBestEffort preserves unauthenticated /config bootstrap while
// adding only state owned by an identity that can be server-validated.
func (c *HeadlampConfig) dynamicOwnerIDBestEffort(r *http.Request) string {
	ownerID, err := c.dynamicOwnerID(r, "")
	if err == nil {
		if ownerID != "" {
			return ownerID
		}

		return statelessKubeconfigOwner(r.Header.Get("KUBECONFIG"))
	}

	if errors.Is(err, errDynamicOwnerTokenRequired) {
		return statelessKubeconfigOwner(r.Header.Get("KUBECONFIG"))
	}

	return ""
}

func statelessKubeconfigOwner(kubeconfig string) string {
	if kubeconfig == "" {
		return ""
	}

	digest := sha256.Sum256([]byte(kubeconfig))

	return "kubeconfig-" + hex.EncodeToString(digest[:])
}

func (c *HeadlampConfig) statelessRequestOwner(
	r *http.Request, kubeconfig string,
) (string, error) {
	ownerID, err := c.dynamicOwnerID(r, mux.Vars(r)["clusterName"])
	if err == nil {
		if ownerID != "" {
			return ownerID, nil
		}

		ownerID = statelessKubeconfigOwner(kubeconfig)
		if ownerID != "" {
			return ownerID, nil
		}
	}

	// Without a Headlamp login token, the stateless kubeconfig itself is the
	// ownership capability. Its content is not accepted as global management
	// authentication; it only scopes the per-request destination and remains
	// hidden from other clients.
	if errors.Is(err, errDynamicOwnerTokenRequired) {
		ownerID = statelessKubeconfigOwner(kubeconfig)
		if ownerID != "" {
			return ownerID, nil
		}
	}

	return "", err
}
