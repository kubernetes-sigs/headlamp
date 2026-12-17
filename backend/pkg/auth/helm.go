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
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"

	authv1 "k8s.io/api/authentication/v1"
	authv1beta1 "k8s.io/api/authentication/v1beta1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	helmVerificationTimeout      = 10 * time.Second
	maxHelmIdentityResponseBytes = 64 << 10
)

var (
	// ErrNoBearerToken reports that a Helm request requiring caller credentials has none.
	ErrNoBearerToken = errors.New("no authentication token provided")
	// ErrInvalidAuthorization reports a supplied Authorization value that is not a Bearer credential.
	ErrInvalidAuthorization = errors.New("invalid authorization header")
	// ErrUnauthorizedUser reports an anonymous or invalid Kubernetes identity.
	ErrUnauthorizedUser = errors.New("user is not authorized to perform this operation")
	// ErrIdentityVerificationUnavailable reports that no authoritative identity endpoint exists.
	ErrIdentityVerificationUnavailable = errors.New("kubernetes identity verification is unavailable")
	// ErrRequestSuppliedCAFile reports a request-supplied cluster CA file path.
	ErrRequestSuppliedCAFile = errors.New("request-supplied cluster CA files are not supported")
	// ErrRequestSuppliedTokenFile reports a request-supplied Kubernetes token file path.
	ErrRequestSuppliedTokenFile = errors.New("request-supplied token files are not supported")
	// ErrCredentialedEndpoint reports a cluster or gateway URL with userinfo.
	ErrCredentialedEndpoint = errors.New("cluster endpoint URLs must not contain credentials")
	// ErrInsecureEndpoint reports a bearer-authenticated plaintext endpoint.
	ErrInsecureEndpoint             = errors.New("cluster endpoint URLs must use HTTPS")
	errHelmIdentityResponseTooLarge = errors.New("helm identity response exceeds size limit")
)

// verifyUserIdentityWithClient authenticates the client with SelfSubjectReview,
// falling back to v1beta1 only when v1 is absent. It never accepts an
// unavailable identity API as anonymous success.
func verifyUserIdentityWithClient(ctx context.Context, cs kubernetes.Interface) (string, error) {
	review, err := cs.AuthenticationV1().SelfSubjectReviews().Create(
		ctx,
		&authv1.SelfSubjectReview{},
		metav1.CreateOptions{},
	)
	if err == nil {
		return verifiedUsername(review.Status.UserInfo.Username)
	}

	if !apierrors.IsNotFound(err) {
		return "", err
	}

	return verifyLegacyIdentityWithClient(ctx, cs)
}

// verifyLegacyIdentityWithClient retries SelfSubjectReview through v1beta1 only
// after v1 is confirmed absent. Any other failure is authoritative and is not
// downgraded to anonymous or unavailable success.
func verifyLegacyIdentityWithClient(
	ctx context.Context,
	cs kubernetes.Interface,
) (string, error) {
	betaReview, err := cs.AuthenticationV1beta1().SelfSubjectReviews().Create(
		ctx,
		&authv1beta1.SelfSubjectReview{},
		metav1.CreateOptions{},
	)
	if err == nil {
		return verifiedUsername(betaReview.Status.UserInfo.Username)
	}

	if !apierrors.IsNotFound(err) {
		return "", err
	}

	return "", ErrIdentityVerificationUnavailable
}

// verifiedUsername rejects empty and system:anonymous results because neither
// can safely name an isolated Helm repository owner.
func verifiedUsername(user string) (string, error) {
	if user == "" || user == "system:anonymous" {
		return "", ErrUnauthorizedUser
	}

	return user, nil
}

// VerifyUserWithClient returns the non-anonymous Kubernetes identity authenticated
// by cs. It returns ErrUnauthorizedUser for an empty or system:anonymous identity
// and ErrIdentityVerificationUnavailable when neither supported SelfSubjectReview
// version is served.
func VerifyUserWithClient(ctx context.Context, cs kubernetes.Interface) (string, error) {
	return verifyUserIdentityWithClient(ctx, cs)
}

// helmRequestBearerToken strictly parses a single Bearer field. It returns
// ErrNoBearerToken only when requireBearerToken is true, and rejects malformed or
// non-Bearer authorization instead of treating it as absent.
func helmRequestBearerToken(r *http.Request, requireBearerToken bool) (string, error) {
	authorization := strings.TrimSpace(r.Header.Get("Authorization"))
	if authorization == "" && requireBearerToken {
		return "", ErrNoBearerToken
	}

	parts := strings.Fields(authorization)
	if authorization == "" {
		return "", nil
	}

	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", ErrInvalidAuthorization
	}

	token := BearerTokenValue(authorization)
	if token == "" {
		return "", ErrInvalidAuthorization
	}

	return token, nil
}

// ApplyHelmRequestTokenToContext promotes a Headlamp cookie only when no
// Authorization header is present, preserves OIDC routing, and replaces
// mutable AuthInfo with the requester's bearer. It rejects request-supplied
// OIDC CA file paths so client-go cannot read caller-selected local files.
func ApplyHelmRequestTokenToContext(
	r *http.Request,
	clusterName string,
	context *kubeconfig.Context,
) error {
	if strings.TrimSpace(r.Header.Get("Authorization")) == "" {
		SetTokenFromCookie(r, clusterName)
	}

	authorization := strings.TrimSpace(r.Header.Get("Authorization"))
	parts := strings.Fields(authorization)

	bearerToken := ""
	if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
		bearerToken = BearerTokenValue(authorization)
	}

	if bearerToken == "" {
		return nil
	}

	requestSuppliedContext := context.Source == kubeconfig.DynamicCluster && context.Internal
	if requestSuppliedContext &&
		context.AuthInfo != nil &&
		context.AuthInfo.AuthProvider != nil &&
		context.AuthInfo.AuthProvider.Config["idp-certificate-authority"] != "" {
		return ErrRequestSuppliedCAFile
	}

	if requestSuppliedContext &&
		context.AuthInfo != nil &&
		context.AuthInfo.TokenFile != "" {
		return ErrRequestSuppliedTokenFile
	}

	if context.OidcConf == nil &&
		context.AuthInfo != nil &&
		context.AuthInfo.AuthProvider != nil &&
		context.AuthInfo.AuthProvider.Name == "oidc" {
		oidcConf, err := context.OidcConfig()
		if err != nil {
			return fmt.Errorf("preserving OIDC connection settings: %w", err)
		}

		context.OidcConf = oidcConf
	}

	context.AuthInfo = &api.AuthInfo{Token: bearerToken}

	return nil
}

// HelmAuthenticationRequirements reports whether a Helm route requires a
// current caller bearer and authoritative identity verification. Request
// supplied or manually added dynamic connections cannot reuse cached identity.
func HelmAuthenticationRequirements(
	kContext *kubeconfig.Context,
	useInCluster bool,
	requireUserCheck bool,
) (bool, bool) {
	requestManagedDynamicContext := kContext.Source == kubeconfig.DynamicCluster &&
		(kContext.Internal || kContext.KubeConfigPath == "")
	requireBearerToken := useInCluster ||
		requestManagedDynamicContext ||
		kContext.RequiresUserAuthentication()

	return requireBearerToken, requireUserCheck && requireBearerToken
}

// prepareHelmVerificationContext builds the context used for identity
// verification. Request-supplied dynamic contexts may not use CA/token file
// paths, and always receive bearer-only AuthInfo so exec, certificates, or
// impersonation cannot authenticate as a different caller.
func prepareHelmVerificationContext(
	kContext *kubeconfig.Context,
	requestToken string,
) (*kubeconfig.Context, string, error) {
	if err := rejectCredentialedHelmEndpoints(kContext); err != nil {
		return nil, "", err
	}

	if kContext.Source == kubeconfig.DynamicCluster &&
		kContext.Internal &&
		kContext.Cluster != nil &&
		kContext.Cluster.CertificateAuthority != "" {
		return nil, "", ErrRequestSuppliedCAFile
	}

	requestSuppliedContext := kContext.Source == kubeconfig.DynamicCluster && kContext.Internal

	if requestSuppliedContext &&
		kContext.AuthInfo != nil &&
		kContext.AuthInfo.TokenFile != "" {
		return nil, "", ErrRequestSuppliedTokenFile
	}

	if requestSuppliedContext &&
		requestToken == "" {
		return nil, "", ErrNoBearerToken
	}

	identityToken := requestToken
	if identityToken == "" && kContext.AuthInfo != nil {
		identityToken = kContext.AuthInfo.Token
	}

	clientContext := kContext
	if identityToken == "" && kContext.AuthInfo != nil && kContext.AuthInfo.TokenFile != "" {
		data, readErr := kubeconfig.ReadBoundedRegularFile(
			kContext.AuthInfo.TokenFile,
			64<<10,
			"Kubernetes token",
		)
		if readErr != nil {
			return nil, "", readErr
		}

		identityToken = strings.TrimSpace(string(data))
	}

	if requestSuppliedContext || requestToken != "" {
		clientContext = kContext.Copy()
		clientContext.AuthInfo = &api.AuthInfo{Token: identityToken}
	}

	return clientContext, identityToken, nil
}

// rejectCredentialedHelmEndpoints requires the effective Kubernetes and OIDC
// gateway endpoints to be absolute HTTPS URLs without userinfo. Operators must
// configure credentials separately instead of embedding them in endpoint URLs.
func rejectCredentialedHelmEndpoints(kContext *kubeconfig.Context) error {
	endpoints := make([]string, 0, 3)

	originalEndpoint := ""

	if kContext.Cluster != nil {
		originalEndpoint = kContext.Cluster.Server
		endpoints = append(endpoints, originalEndpoint)
	}

	effectiveEndpoint := originalEndpoint
	if kContext.OidcConf != nil && kContext.OidcConf.APIProxy != nil {
		effectiveEndpoint = kContext.OidcConf.APIProxy.URL
		endpoints = append(endpoints, effectiveEndpoint)
	}

	if kContext.AuthInfo != nil &&
		kContext.AuthInfo.AuthProvider != nil &&
		kContext.AuthInfo.AuthProvider.Name == "oidc" {
		configuredProxy := kContext.AuthInfo.AuthProvider.Config["api-proxy"]
		if configuredProxy != "" {
			effectiveEndpoint = configuredProxy
			endpoints = append(endpoints, configuredProxy)
		}
	}

	for _, endpoint := range endpoints {
		if endpoint == "" {
			continue
		}

		parsed, err := url.Parse(endpoint)
		if err == nil && parsed.User != nil {
			return ErrCredentialedEndpoint
		}

		if !strings.Contains(endpoint, "://") {
			normalized, err := url.Parse("https://" + endpoint)
			if err == nil && normalized.User != nil {
				return ErrCredentialedEndpoint
			}
		}
	}

	parsed, err := url.Parse(effectiveEndpoint)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		!strings.EqualFold(parsed.Scheme, "https") {
		return ErrInsecureEndpoint
	}

	return nil
}

// VerifyHelmRequestUser validates the effective Helm caller credential and
// returns the authoritative Kubernetes username. The request bearer is
// preferred; trusted persisted contexts may use their configured token or token
// file. Request-supplied dynamic contexts require a current bearer and reject
// local credential and CA file references. Errors are suitable for the route's
// 400/401/403/503 mapping but may contain implementation details, so callers
// must not expose them directly.
func VerifyHelmRequestUser(
	ctx context.Context,
	r *http.Request,
	kContext *kubeconfig.Context,
	requireBearerToken bool,
) (string, error) {
	requestToken, err := helmRequestBearerToken(r, requireBearerToken)
	if err != nil {
		return "", err
	}

	clientContext, identityToken, err := prepareHelmVerificationContext(kContext, requestToken)
	if err != nil {
		return "", err
	}

	clientset, err := helmVerificationClientSet(clientContext, identityToken)
	if err != nil {
		return "", err
	}

	reviewCtx, cancel := context.WithTimeout(ctx, helmVerificationTimeout)
	defer cancel()

	return verifyUserIdentityWithClient(reviewCtx, clientset)
}

// helmVerificationClientSet preserves the selected connection's TLS and proxy
// policy while replacing token-file credentials for request verification.
func helmVerificationClientSet(
	clientContext *kubeconfig.Context,
	token string,
) (*kubernetes.Clientset, error) {
	restConfig, err := clientContext.RESTConfig()
	if err != nil {
		return nil, err
	}

	if token != "" {
		restConfig.BearerToken = token
		restConfig.BearerTokenFile = ""
	}

	return NewHelmVerificationClient(restConfig)
}

// NewHelmVerificationClient creates a Kubernetes client whose identity
// responses are bounded before client-go decodes or buffers them.
func NewHelmVerificationClient(restConfig *rest.Config) (*kubernetes.Clientset, error) {
	config := rest.CopyConfig(restConfig)
	config.Wrap(func(base http.RoundTripper) http.RoundTripper {
		return boundedHelmIdentityTransport{base: base}
	})

	httpClient, err := kubeconfig.HTTPClientFor(config)
	if err != nil {
		return nil, err
	}

	return kubernetes.NewForConfigAndClient(config, httpClient)
}
