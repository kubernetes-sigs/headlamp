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
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/portforward"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestDisconnectClusterEndpoint(t *testing.T) { //nolint:funlen // Exercises shared and stateless teardown.
	store := kubeconfig.NewContextStore()
	kCtx := &kubeconfig.Context{
		Name:        "c1",
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://127.0.0.1:6443"},
		AuthInfo:    &api.AuthInfo{Token: "tok"},
	}

	require.NoError(t, kCtx.SetupProxy())
	require.NoError(t, store.AddContext(kCtx))

	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: store,
			},
			Cache: cache.New[interface{}](),
		},
	}

	h := newRemainingTestHandler(t, hc)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/clusters/c1/connection", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"disconnected"`)
	assert.EqualValues(t, 1, kCtx.ProxyGeneration())

	stateless := &kubeconfig.Context{
		Name:        "c1",
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://127.0.0.1:7443"},
		AuthInfo:    &api.AuthInfo{Token: "other-token"},
	}
	resolved := resolvedClusterContext{
		key:     statelessContextKey("c1", "user-a"),
		context: stateless,
	}
	reqStateless := httptest.NewRequestWithContext(
		context.WithValue(context.Background(), resolvedClusterContextKey{}, resolved),
		http.MethodDelete,
		"/clusters/c1/connection",
		nil,
	)
	recStateless := httptest.NewRecorder()
	h.ServeHTTP(recStateless, reqStateless)
	assert.Equal(t, http.StatusOK, recStateless.Code)
	assert.EqualValues(t, 1, stateless.ProxyGeneration())
	assert.EqualValues(t, 1, kCtx.ProxyGeneration(), "the desktop context is reset once")

	reqInvalid := httptest.NewRequestWithContext(
		context.Background(), http.MethodDelete, "/clusters/c1/connection", nil,
	)
	reqInvalid.Header.Set("Authorization", "Bearer invalid")

	recInvalid := httptest.NewRecorder()
	h.ServeHTTP(recInvalid, reqInvalid)
	assert.Equal(t, http.StatusOK, recInvalid.Code)
	assert.EqualValues(t, 2, kCtx.ProxyGeneration())

	hc.UseInCluster = true
	kCtx.Source = kubeconfig.DynamicCluster
	shared := newRemainingTestHandler(t, hc)
	reqShared := httptest.NewRequestWithContext(
		context.Background(), http.MethodDelete, "/clusters/c1/connection", nil,
	)
	reqShared.Header.Set("Authorization", "Bearer invalid")

	recShared := httptest.NewRecorder()
	shared.ServeHTTP(recShared, reqShared)
	assert.Equal(t, http.StatusOK, recShared.Code)
	assert.EqualValues(t, 2, kCtx.ProxyGeneration(), "shared context teardown is caller-scoped")

	callerOwned := *stateless
	callerOwned.Source = kubeconfig.DynamicCluster
	callerResolved := resolvedClusterContext{
		key:     statelessContextKey("c1", "user-b"),
		context: &callerOwned,
	}
	reqCallerOwned := httptest.NewRequestWithContext(
		context.WithValue(context.Background(), resolvedClusterContextKey{}, callerResolved),
		http.MethodDelete,
		"/clusters/c1/connection",
		nil,
	)
	recCallerOwned := httptest.NewRecorder()
	shared.ServeHTTP(recCallerOwned, reqCallerOwned)
	assert.Equal(t, http.StatusOK, recCallerOwned.Code)
	assert.EqualValues(t, 2, callerOwned.ProxyGeneration())

	reqMissing := httptest.NewRequestWithContext(
		context.Background(), http.MethodDelete, "/clusters/missing/connection", nil,
	)
	recMissing := httptest.NewRecorder()
	h.ServeHTTP(recMissing, reqMissing)
	assert.Equal(t, http.StatusNotFound, recMissing.Code)
}

//nolint:funlen // Exercises endpoint identity and owner isolation.
func TestDisconnectSharedContextUsesAuthenticatedOwnerScope(t *testing.T) {
	apiServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/apis/authentication.k8s.io/v1/selfsubjectreviews", r.URL.Path)
		w.Header().Set("Content-Type", "application/json")

		user := authenticationv1.UserInfo{Username: "alice", UID: "alice-id"}

		switch r.Header.Get("Authorization") {
		case "Bearer alice":
		case "Bearer bob":
			user = authenticationv1.UserInfo{Username: "bob", UID: "bob-id"}
		default:
			http.Error(w, "unauthorized", http.StatusUnauthorized)

			return
		}

		review := authenticationv1.SelfSubjectReview{
			Status: authenticationv1.SelfSubjectReviewStatus{
				UserInfo: user,
			},
		}
		review.APIVersion = "authentication.k8s.io/v1"
		review.Kind = "SelfSubjectReview"
		require.NoError(t, json.NewEncoder(w).Encode(review))
	}))
	t.Cleanup(apiServer.Close)

	store := kubeconfig.NewContextStore()
	shared := &kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.KubeConfig,
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		Cluster:     &api.Cluster{Server: apiServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{},
	}
	require.NoError(t, shared.SetupProxy())
	require.NoError(t, store.AddContext(shared))
	aliceOwner, err := portforward.ResolvePortForwardOwnerKey(
		t.Context(), shared, "shared", "alice", false,
	)
	require.NoError(t, err)
	bobOwner, err := portforward.ResolvePortForwardOwnerKey(
		t.Context(), shared, "shared", "bob", false,
	)
	require.NoError(t, err)

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			Cache:       cache.New[interface{}](),
		},
	}
	config.UseInCluster = true
	aliceStopped := portforward.SeedPortForwardForTesting(
		config.Cache, "shared", aliceOwner, "alice", "alice-forward",
	)
	bobStopped := portforward.SeedPortForwardForTesting(
		config.Cache, "shared", bobOwner, "bob", "bob-forward",
	)
	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodDelete, "/clusters/shared/connection", nil,
	)
	request = mux.SetURLVars(request, map[string]string{"clusterName": "shared"})
	request.Header.Set("Authorization", "Bearer alice")

	recorder := httptest.NewRecorder()

	config.handleDisconnectCluster(recorder, request)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.Zero(t, shared.ProxyGeneration(), "shared disconnect must not reset another caller's proxy")
	assertChannelClosed(t, aliceStopped)

	select {
	case <-bobStopped:
		t.Fatal("disconnect stopped another caller's port-forward")
	default:
	}
}

func assertChannelClosed(t *testing.T, ch <-chan struct{}) {
	t.Helper()

	select {
	case <-ch:
	default:
		t.Fatal("expected port-forward channel to be closed")
	}
}
