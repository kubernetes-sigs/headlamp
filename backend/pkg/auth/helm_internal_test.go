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
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authv1 "k8s.io/api/authentication/v1"
	authv1beta1 "k8s.io/api/authentication/v1beta1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd/api"
)

type helmRoundTripperFunc func(*http.Request) (*http.Response, error)

func (fn helmRoundTripperFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return fn(request)
}

func TestHelmIdentityTransportRejectsOversizedContentLength(t *testing.T) {
	transport := boundedHelmIdentityTransport{
		base: helmRoundTripperFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode:    http.StatusOK,
				ContentLength: maxHelmIdentityResponseBytes + 1,
				Body:          io.NopCloser(bytes.NewReader(nil)),
			}, nil
		}),
	}

	response, err := transport.RoundTrip(httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"https://cluster.test",
		nil,
	))
	if response != nil {
		_ = response.Body.Close()
	}

	require.ErrorIs(t, err, errHelmIdentityResponseTooLarge)
}

func TestHelmIdentityTransportRejectsOversizedChunkedBody(t *testing.T) {
	transport := boundedHelmIdentityTransport{
		base: helmRoundTripperFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode:    http.StatusOK,
				ContentLength: -1,
				Body: io.NopCloser(bytes.NewReader(bytes.Repeat(
					[]byte("x"),
					maxHelmIdentityResponseBytes+1,
				))),
			}, nil
		}),
	}

	response, err := transport.RoundTrip(httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"https://cluster.test",
		nil,
	))
	require.NoError(t, err)
	t.Cleanup(func() { _ = response.Body.Close() })

	_, err = io.ReadAll(response.Body)
	require.ErrorIs(t, err, errHelmIdentityResponseTooLarge)
}

func TestVerifyIdentityWithClientFailsClosedWithoutSelfSubjectReview(t *testing.T) {
	clientset := fake.NewClientset()
	clientset.PrependReactor(
		"create",
		"selfsubjectreviews",
		func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewNotFound(
				schema.GroupResource{Group: "authentication.k8s.io", Resource: "selfsubjectreviews"},
				"",
			)
		},
	)
	_, err := verifyUserIdentityWithClient(context.Background(), clientset)
	require.ErrorIs(t, err, ErrIdentityVerificationUnavailable)
}

func TestVerifyIdentityWithClientUsesBetaSelfSubjectReview(t *testing.T) {
	clientset := fake.NewClientset()
	clientset.PrependReactor(
		"create",
		"selfsubjectreviews",
		func(action k8stesting.Action) (bool, runtime.Object, error) {
			if action.GetResource().Version == "v1" {
				return true, nil, apierrors.NewNotFound(
					schema.GroupResource{Group: "authentication.k8s.io", Resource: "selfsubjectreviews"},
					"",
				)
			}

			return true, &authv1beta1.SelfSubjectReview{
				Status: authv1beta1.SelfSubjectReviewStatus{
					UserInfo: authv1.UserInfo{Username: "beta-user"},
				},
			}, nil
		},
	)

	identity, err := verifyUserIdentityWithClient(context.Background(), clientset)
	require.NoError(t, err)
	assert.Equal(t, "beta-user", identity)
}

func TestVerifyHelmRequestUserRejectsRequestSuppliedCAFile(t *testing.T) {
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"https://headlamp.example.test/clusters/dynamic/helm/repositories",
		nil,
	)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer requester-token")

	kContext := &kubeconfig.Context{
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster: &api.Cluster{
			Server:               "https://cluster.example.test",
			CertificateAuthority: "/dev/zero",
		},
	}

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, true)
	require.True(t, errors.Is(err, ErrRequestSuppliedCAFile))
}

func TestVerifyHelmRequestUserRejectsRequestSuppliedTokenFile(t *testing.T) {
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"https://headlamp.example.test/clusters/dynamic/helm/repositories",
		nil,
	)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer requester-token")

	kContext := &kubeconfig.Context{
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://attacker.example.test"},
		AuthInfo: &api.AuthInfo{TokenFile: "/backend/secret"},
	}

	err = ApplyHelmRequestTokenToContext(req, "dynamic", kContext)
	require.ErrorIs(t, err, ErrRequestSuppliedTokenFile)
	assert.Equal(t, "/backend/secret", kContext.AuthInfo.TokenFile)

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, true)
	require.True(t, errors.Is(err, ErrRequestSuppliedTokenFile))
}

func TestVerifyHelmRequestUserRejectsCachedRequestSuppliedToken(t *testing.T) {
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"https://headlamp.example.test/clusters/dynamic/helm/repositories",
		nil,
	)
	require.NoError(t, err)

	kContext := &kubeconfig.Context{
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo: &api.AuthInfo{Token: "cached-caller-token"},
	}

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, false)
	require.ErrorIs(t, err, ErrNoBearerToken)
}

func TestHelmAuthenticationRequirementsKeepDesktopOIDCCredentials(t *testing.T) {
	desktop := &kubeconfig.Context{
		Source: kubeconfig.KubeConfig,
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
			},
			Token: "persisted-token",
		},
	}

	requireBearer, requireIdentity := HelmAuthenticationRequirements(desktop, false, true)
	assert.False(t, requireBearer)
	assert.False(t, requireIdentity)
}

func TestVerifyHelmRequestUserRejectsCredentialedEndpoint(t *testing.T) {
	var requests atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)

	parsed, err := url.Parse(server.URL)
	require.NoError(t, err)

	parsed.User = url.UserPassword("configured-user", "configured-password")

	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"https://headlamp.example.test/clusters/dynamic/helm/repositories",
		nil,
	)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer forged-token")

	kContext := &kubeconfig.Context{
		Source:   kubeconfig.DynamicCluster,
		Internal: true,
		Cluster:  &api.Cluster{Server: parsed.String()},
	}

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, true)
	require.ErrorIs(t, err, ErrCredentialedEndpoint)
	assert.Zero(t, requests.Load())

	kContext.Cluster.Server = "https://cluster.example.test"
	kContext.OidcConf = &kubeconfig.OidcConfig{
		APIProxy: &kubeconfig.APIProxySettings{URL: parsed.String()},
	}

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, true)
	require.ErrorIs(t, err, ErrCredentialedEndpoint)
	assert.Zero(t, requests.Load())

	kContext.OidcConf = &kubeconfig.OidcConfig{
		APIProxy: &kubeconfig.APIProxySettings{
			URL: "configured-user:configured-password@gateway.example.test:6443",
		},
	}

	_, err = VerifyHelmRequestUser(req.Context(), req, kContext, true)
	require.ErrorIs(t, err, ErrCredentialedEndpoint)
	assert.Zero(t, requests.Load())
}

func TestVerifyHelmRequestUserRejectsPlaintextEndpoint(t *testing.T) {
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"https://headlamp.example.test/clusters/dynamic/helm/repositories",
		nil,
	)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer forged-token")

	_, err = VerifyHelmRequestUser(
		req.Context(),
		req,
		&kubeconfig.Context{
			Cluster: &api.Cluster{Server: "http://cluster.example.test"},
		},
		true,
	)
	require.ErrorIs(t, err, ErrInsecureEndpoint)

	_, err = VerifyHelmRequestUser(
		req.Context(),
		req,
		&kubeconfig.Context{
			Cluster: &api.Cluster{Server: "cluster.example.test:6443"},
		},
		true,
	)
	require.ErrorIs(t, err, ErrInsecureEndpoint)
}
