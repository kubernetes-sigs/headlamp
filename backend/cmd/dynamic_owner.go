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
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	authenticationv1 "k8s.io/api/authentication/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

var (
	errDynamicOwnerAuthentication = errors.New("dynamic cluster owner authentication failed")
	errDynamicOwnerTokenRequired  = errors.New("dynamic cluster owner credential required")
)

// dynamicOwnerID returns a stable, non-reversible owner key. In shared mode
// the identity is confirmed by the trusted hosting cluster, never by
// X-HEADLAMP-USER-ID.
func (c *HeadlampConfig) dynamicOwnerID(r *http.Request, clusterName string) (string, error) {
	if !c.UseInCluster {
		return r.Header.Get("X-HEADLAMP-USER-ID"), nil
	}

	token, err := dynamicOwnerToken(r, clusterName, c)
	if err != nil {
		return "", err
	}

	authContext, err := c.trustedAuthenticationContext(clusterName)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerAuthentication, err)
	}

	client, err := authContext.ClientSetWithToken(token)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerAuthentication, err)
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
		default:
			status = "authentication review failed"
		}

		return "", fmt.Errorf("%w: %s", errDynamicOwnerAuthentication, status)
	}

	user := review.Status.UserInfo
	if user.Username == "" || user.Username == "system:anonymous" {
		return "", fmt.Errorf("%w: anonymous identity", errDynamicOwnerAuthentication)
	}

	groups := append([]string(nil), user.Groups...)
	slices.Sort(groups)
	identity := strings.Join([]string{
		user.Username,
		user.UID,
		strings.Join(groups, "\x00"),
	}, "\x01")

	digest := sha256.Sum256([]byte(identity))

	return "auth-" + hex.EncodeToString(digest[:]), nil
}

func dynamicOwnerToken(r *http.Request, clusterName string, c *HeadlampConfig) (string, error) {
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

	if clusterName != "" {
		if token := tokenFromCookie(r, clusterName); token != "" {
			return token, nil
		}
	}

	return "", fmt.Errorf("%w: %w",
		errDynamicOwnerAuthentication, errDynamicOwnerTokenRequired)
}

func (c *HeadlampConfig) trustedAuthenticationContext(clusterName string) (*kubeconfig.Context, error) {
	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		return nil, err
	}

	if clusterName != "" {
		if selected, err := c.KubeConfigStore.GetContext(clusterName); err == nil &&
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

func dynamicConnectionsMatch(dynamic, trusted *kubeconfig.Context) bool {
	if dynamic == nil || trusted == nil || dynamic.Cluster == nil || trusted.Cluster == nil {
		return false
	}

	destination := dynamic.Cluster
	authority := trusted.Cluster
	hasExplicitTrust := destination.InsecureSkipTLSVerify ||
		destination.TLSServerName != "" ||
		destination.CertificateAuthority != "" ||
		len(destination.CertificateAuthorityData) > 0

	if destination.Server != authority.Server {
		return false
	}

	if hasExplicitTrust &&
		(destination.InsecureSkipTLSVerify != authority.InsecureSkipTLSVerify ||
			destination.TLSServerName != authority.TLSServerName ||
			destination.CertificateAuthority != authority.CertificateAuthority ||
			!bytes.Equal(destination.CertificateAuthorityData, authority.CertificateAuthorityData)) {
		return false
	}

	// A browser-delivered kubeconfig commonly includes the server but omits
	// private cluster CA data. Bind it to the trusted server's complete TLS
	// identity instead of accepting a looser authority for a replacement.
	destination.InsecureSkipTLSVerify = authority.InsecureSkipTLSVerify
	destination.TLSServerName = authority.TLSServerName
	destination.CertificateAuthority = authority.CertificateAuthority
	destination.CertificateAuthorityData = append(
		[]byte(nil), authority.CertificateAuthorityData...)

	return true
}

// dynamicOwnerIDBestEffort preserves unauthenticated /config bootstrap while
// adding only state owned by an identity that can be server-validated.
func (c *HeadlampConfig) dynamicOwnerIDBestEffort(r *http.Request) string {
	ownerID, err := c.dynamicOwnerID(r, "")
	if err == nil {
		return ownerID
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
		return ownerID, nil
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
