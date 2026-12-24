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

//nolint:testpackage // tests exercise shared discovery state and source adapters.
package clusterdiscovery

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/metadata"
	metadatafake "k8s.io/client-go/metadata/fake"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func capiFixture(t *testing.T) (*unstructured.Unstructured, *unstructured.Unstructured) {
	t.Helper()

	cluster := &unstructured.Unstructured{
		Object: map[string]interface{}{
			"apiVersion": "cluster.x-k8s.io/v1beta2",
			"kind":       "Cluster",
			"metadata":   map[string]interface{}{"name": "spoke", "namespace": "default"},
		},
	}
	cluster.SetUID("cluster-uid")
	cluster.SetResourceVersion("1")

	config := ConfigForCluster(
		"admin",
		&api.Cluster{
			Server:                   "https://spoke.example.com",
			CertificateAuthorityData: testCAPEM(),
			TLSServerName:            "api.internal",
			ProxyURL:                 "http://proxy.example.com:8080",
		},
		"apps",
	)
	config.Contexts["admin"].AuthInfo = "administrator"
	config.AuthInfos = map[string]*api.AuthInfo{
		"administrator": {
			Token:                 "never-forward-this-token",
			ClientCertificateData: []byte("private-client-cert"),
			ClientKeyData:         []byte("private-key"),
			Exec: &api.ExecConfig{
				Command:    "never-run-this",
				APIVersion: "client.authentication.k8s.io/v1",
			},
		},
	}
	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	secret := &corev1.Secret{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"},
		ObjectMeta: metav1.ObjectMeta{
			UID: "secret-uid", ResourceVersion: "1",
			Name:      "spoke-kubeconfig",
			Namespace: "default",
			Labels:    map[string]string{clusterNameLabel: "spoke"},
		},
		Type: "cluster.x-k8s.io/secret",
		Data: map[string][]byte{"value": data},
	}
	obj, err := runtime.DefaultUnstructuredConverter.ToUnstructured(secret)
	require.NoError(t, err)

	return cluster, &unstructured.Unstructured{Object: obj}
}

func capiRunner(t *testing.T, objects ...runtime.Object) (*Runner, *dynamicfake.FakeDynamicClient) {
	t.Helper()

	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		runtime.NewScheme(),
		map[schema.GroupVersionResource]string{
			clusterAPIResource: "ClusterList",
			secretResource:     "SecretList",
		},
		objects...,
	)
	source := NewClusterAPISource().(*clusterAPISource)
	source.clientForConfig = func(*rest.Config) (dynamic.Interface, error) { return client, nil }
	reader := metadatafake.NewSimpleMetadataClient(runtime.NewScheme())
	reader.PrependReactor("get", "*", func(action clienttesting.Action) (bool, runtime.Object, error) {
		obj, err := client.Resource(action.GetResource()).Namespace(action.GetNamespace()).Get(
			context.Background(), action.(clienttesting.GetAction).GetName(), metav1.GetOptions{})
		if err != nil {
			return true, nil, err
		}

		return true, &metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{
			UID: obj.GetUID(), ResourceVersion: obj.GetResourceVersion(),
		}}, nil
	})

	source.metadataForConfig = func(*rest.Config) (metadata.Interface, error) { return reader, nil }
	runner, err := NewRunner(
		Options{
			Store:     kubeconfig.NewContextStore(),
			OIDC:      testOIDCOptions(),
			HubConfig: &rest.Config{Host: "https://hub.example.com"},
		},
		source,
	)
	require.NoError(t, err)

	return runner, client
}

func requireDiscovered(t *testing.T, runner *Runner) *kubeconfig.Context {
	t.Helper()

	var contexts []*kubeconfig.Context

	require.Eventually(
		t,
		func() bool {
			contexts, _ = runner.store.GetContexts()
			return len(contexts) == 1
		},
		5*time.Second,
		10*time.Millisecond,
	)

	return contexts[0]
}

func TestClusterAPIUsesSharedOIDCLifecycle(t *testing.T) { //nolint:funlen // exercises the complete informer lifecycle.
	cluster, secret := capiFixture(t)
	runner, client := capiRunner(t, cluster, secret)
	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	connection := requireDiscovered(t, runner)
	require.Equal(t, "cluster_api", connection.SourceStr())
	require.Equal(t, "apps", connection.KubeContext.Namespace)
	require.True(t, connection.RequiresUserAuthentication())
	require.False(t, connection.CanRename())
	require.Empty(t, connection.AuthInfo.Token)
	require.Empty(t, connection.AuthInfo.ClientKeyData)
	require.Nil(t, connection.AuthInfo.Exec)
	require.Equal(t, "oidc", connection.AuthType())
	require.Equal(t, "api.internal", connection.Cluster.TLSServerName)
	require.Equal(t, "http://proxy.example.com:8080", connection.Cluster.ProxyURL)
	serialized, err := json.Marshal(connection)
	require.NoError(t, err)

	for _, credential := range []string{
		"never-forward-this-token",
		"private-key",
		"never-run-this",
		testOIDCOptions().ClientSecret,
	} {
		require.NotContains(t, string(serialized), credential)
	}

	raw, found, err := unstructured.NestedString(secret.Object, "data", "value")
	require.NoError(t, err)
	require.True(t, found)

	bytes, err := base64.StdEncoding.DecodeString(raw)
	require.NoError(t, err)
	updated, err := clientcmd.Load(bytes)
	require.NoError(t, err)

	updated.Clusters["admin"].Server = "https://replacement.example.com"
	bytes, err = clientcmd.Write(*updated)
	require.NoError(t, err)
	require.NoError(
		t,
		unstructured.SetNestedField(
			secret.Object,
			base64.StdEncoding.EncodeToString(bytes),
			"data",
			"value",
		),
	)
	_, err = client.Resource(secretResource).Namespace("default").Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		contexts, _ := runner.store.GetContexts()

		return len(contexts) == 1 && contexts[0].Cluster.Server == "https://replacement.example.com" &&
			contexts[0].Name == connection.Name &&
			contexts[0].ClusterID == connection.ClusterID
	}, 5*time.Second, 10*time.Millisecond)
	secret.SetLabels(map[string]string{clusterNameLabel: "wrong-cluster"})
	_, err = client.Resource(secretResource).Namespace("default").Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	require.Eventually(
		t,
		func() bool {
			contexts, _ := runner.store.GetContexts()
			return len(contexts) == 0
		},
		5*time.Second,
		10*time.Millisecond,
	)
	secret.SetLabels(map[string]string{clusterNameLabel: "spoke"})
	_, err = client.Resource(secretResource).Namespace("default").Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	restored := requireDiscovered(t, runner)
	require.Equal(t, connection.Name, restored.Name)
	require.Equal(t, connection.ClusterID, restored.ClusterID)
	require.NoError(
		t,
		client.Resource(secretResource).Namespace("default").Delete(
			ctx,
			"spoke-kubeconfig",
			metav1.DeleteOptions{},
		),
	)
	require.Eventually(
		t,
		func() bool {
			contexts, _ := runner.store.GetContexts()
			return len(contexts) == 0
		},
		5*time.Second,
		10*time.Millisecond,
	)

	_, err = client.Resource(secretResource).Namespace("default").Create(ctx, secret, metav1.CreateOptions{})
	require.NoError(t, err)
	requireDiscovered(t, runner)
	require.NoError(
		t,
		client.Resource(clusterAPIResource).Namespace("default").Delete(ctx, "spoke", metav1.DeleteOptions{}),
	)
	require.Eventually(
		t,
		func() bool {
			contexts, _ := runner.store.GetContexts()
			return len(contexts) == 0
		},
		5*time.Second,
		10*time.Millisecond,
	)
}

// The Cluster identifies the connection. Its kubeconfig Secret can be replaced without
// changing the name, but a Cluster created again under the same name is a new connection.
func TestClusterAPIConnectionNameFollowsClusterUID(t *testing.T) {
	cluster, secret := capiFixture(t)
	cluster.SetUID("cluster-uid")
	secret.SetUID("secret-uid")

	ownerRef := metav1.OwnerReference{
		APIVersion: "cluster.x-k8s.io/v1beta1", Kind: "Cluster", Name: cluster.GetName(), UID: cluster.GetUID(),
	}
	secret.SetOwnerReferences([]metav1.OwnerReference{ownerRef})

	runner, client := capiRunner(t, cluster, secret)
	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)

	original := requireDiscovered(t, runner)
	secrets := client.Resource(secretResource).Namespace("default")
	clusters := client.Resource(clusterAPIResource).Namespace("default")

	require.NoError(t, secrets.Delete(ctx, "spoke-kubeconfig", metav1.DeleteOptions{}))
	requireContextCount(t, runner.store, 0)
	secret.SetUID("secret-uid-rotated")

	_, err := secrets.Create(ctx, secret, metav1.CreateOptions{})
	require.NoError(t, err)
	require.Equal(t, original.Name, requireDiscovered(t, runner).Name)

	// The Secret watch observes the new owner before the Cluster watch.
	ownerRef.UID = "cluster-uid-recreated"
	secret.SetOwnerReferences([]metav1.OwnerReference{ownerRef})
	_, err = secrets.Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	requireContextCount(t, runner.store, 0)

	require.NoError(t, clusters.Delete(ctx, "spoke", metav1.DeleteOptions{}))
	cluster.SetUID(ownerRef.UID)

	_, err = clusters.Create(ctx, cluster, metav1.CreateOptions{})
	require.NoError(t, err)

	recreated := requireDiscovered(t, runner)
	require.NotEqual(t, original.Name, recreated.Name)
	require.Equal(t, original.ClusterID, recreated.ClusterID)
}

func TestClusterAPIConfirmsSecretVersionAndClusterUIDWithoutDirectOwnership(t *testing.T) {
	cluster, secret := capiFixture(t)
	secret.SetOwnerReferences([]metav1.OwnerReference{{
		APIVersion: "controlplane.cluster.x-k8s.io/v1beta2", Kind: "KubeadmControlPlane", Name: "cp", UID: "cp-uid",
	}})
	runner, _ := capiRunner(t, cluster, secret)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	state, ok := runner.newRootState(ctx, inClusterRootID, runner.hubConfig.Host, "test-root", rootConfig{
		restConfig: runner.hubConfig, namespaces: []string{"default"},
	})
	require.True(t, ok)
	runner.activateRoot(state)
	watch := state.watches[0]
	owner := types.NamespacedName{Namespace: cluster.GetNamespace(), Name: cluster.GetName()}
	// Drive both stages explicitly so each interleaving is observable in the actual store.
	syncOwner := func() {
		runner.syncCachedOwner(state, watch, owner)
		require.NoError(t, runner.verifyOwner(state, watch, owner))
		runner.syncCachedOwner(state, watch, owner)
	}

	// The API server has the current pair throughout. Advance the two
	// informer caches independently, as their watch events arrive.
	cachedCluster := cluster.DeepCopy()
	cachedCluster.SetUID("previous-cluster")

	cachedSecret, err := projectClusterAPISecret(secret)
	require.NoError(t, err)
	require.NoError(t, watch.informer.GetIndexer().Add(cachedCluster))
	secrets := watch.resources[1].Informer.GetIndexer()
	require.NoError(t, secrets.Add(cachedSecret))

	syncOwner()

	contexts, err := runner.store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)

	require.NoError(t, watch.informer.GetIndexer().Update(cluster))

	previousSecret := cachedSecret.(*clusterAPISecretConnection).DeepCopyObject().(*clusterAPISecretConnection)
	previousSecret.ResourceVersion = "previous-version"
	require.NoError(t, secrets.Update(previousSecret))

	syncOwner()

	contexts, err = runner.store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)

	require.NoError(t, secrets.Update(cachedSecret))

	syncOwner()
	require.Equal(t, string(cluster.GetUID()), requireDiscovered(t, runner).Discovery.ResourceUID)
}

func TestClusterAPIRecreatedEndpointUsesNewConnectionName(t *testing.T) {
	cluster, secret := capiFixture(t)
	secret.SetOwnerReferences([]metav1.OwnerReference{{
		APIVersion: "controlplane.cluster.x-k8s.io/v1beta2", Kind: "KubeadmControlPlane", Name: "cp", UID: "cp-uid",
	}})
	runner, client := capiRunner(t, cluster, secret)
	// Delay only the Cluster watch. The management API and Secret watch see current objects.
	clusterEvents := watch.NewRaceFreeFake()

	client.PrependWatchReactor("clusters", func(clienttesting.Action) (bool, watch.Interface, error) {
		return true, clusterEvents, nil
	})

	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	original := requireDiscovered(t, runner)
	originalServer := original.Cluster.Server

	var rebound atomic.Bool

	runner.store.AddListener(func() {
		route, err := runner.store.GetContext(original.Name)
		if err == nil && route.Cluster.Server != originalServer {
			rebound.Store(true)
		}
	})

	replacement := cluster.DeepCopy()
	replacement.SetUID("replacement-cluster")
	replacement.SetResourceVersion("2")

	clusters := client.Resource(clusterAPIResource).Namespace(cluster.GetNamespace())
	require.NoError(t, clusters.Delete(ctx, cluster.GetName(), metav1.DeleteOptions{}))
	_, err := clusters.Create(ctx, replacement, metav1.CreateOptions{})
	require.NoError(t, err)

	const newServer = "https://replacement.example.com"

	data, err := clientcmd.Write(*ConfigForCluster("spoke", &api.Cluster{Server: newServer}, "default"))
	require.NoError(t, err)

	nextSecret := secret.DeepCopy()
	nextSecret.SetResourceVersion("2")
	refs := nextSecret.GetOwnerReferences()
	refs[0].UID = "replacement-control-plane"
	nextSecret.SetOwnerReferences(refs)
	require.NoError(t, unstructured.SetNestedField(nextSecret.Object,
		base64.StdEncoding.EncodeToString(data), "data", "value"))

	secrets := client.Resource(secretResource).Namespace(secret.GetNamespace())
	_, err = secrets.Update(ctx, nextSecret, metav1.UpdateOptions{})
	require.NoError(t, err)
	requireContextCount(t, runner.store, 0)

	clusterEvents.Delete(cluster)
	clusterEvents.Add(replacement)

	current := requireDiscovered(t, runner)
	require.Equal(t, newServer, current.Cluster.Server)
	require.Equal(t, string(replacement.GetUID()), current.Discovery.ResourceUID)
	require.NotEqual(t, original.Name, current.Name)
	require.False(t, rebound.Load(), "the original connection was written with the replacement endpoint")
}

func TestClusterAPIRetriesMetadataReadsWithoutAWatchEvent(t *testing.T) {
	cluster, secret := capiFixture(t)
	runner, client := capiRunner(t, cluster, secret)

	var reads atomic.Int32

	client.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		if reads.Add(1) == 1 {
			return true, nil, errors.New("metadata temporarily unavailable")
		}

		return false, nil, nil
	})

	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	connection := requireDiscovered(t, runner)
	require.Equal(t, string(cluster.GetUID()), connection.Discovery.ResourceUID)
	require.GreaterOrEqual(t, reads.Load(), int32(2))
}

func TestClusterAPIKeepsPublishedConnectionDuringMetadataRetry(t *testing.T) {
	cluster, secret := capiFixture(t)
	runner, client := capiRunner(t, cluster, secret)

	var (
		unavailable atomic.Bool
		failures    atomic.Int32
	)

	client.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		if unavailable.Load() {
			failures.Add(1)
			return true, nil, errors.New("metadata temporarily unavailable")
		}

		return false, nil, nil
	})

	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	original := requireDiscovered(t, runner)

	unavailable.Store(true)
	secret.SetResourceVersion("2")
	_, err := client.Resource(secretResource).Namespace(secret.GetNamespace()).Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return failures.Load() >= 2 }, 5*time.Second, 10*time.Millisecond)

	current, err := runner.store.GetContext(original.Name)
	require.NoError(t, err)
	require.Same(t, original, current)

	unavailable.Store(false)
	require.Eventually(t, func() bool {
		current, err := runner.store.GetContext(original.Name)
		return err == nil && current != original
	}, 5*time.Second, 10*time.Millisecond)
}

func TestClusterAPICacheChangesWhileAllMetadataWorkersAreBusy(t *testing.T) {
	ready, readySecret := capiFixture(t)
	readySecret.SetOwnerReferences([]metav1.OwnerReference{{
		APIVersion: ready.GetAPIVersion(), Kind: ready.GetKind(), Name: ready.GetName(), UID: ready.GetUID(),
	}})

	runner, client := capiRunner(t, ready, readySecret)

	var activeRequests atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, req *http.Request) {
		activeRequests.Add(1)
		defer activeRequests.Add(-1)

		<-req.Context().Done()
	}))
	t.Cleanup(server.Close)

	runner.source.(*clusterAPISource).metadataForConfig = func(*rest.Config) (metadata.Interface, error) {
		return metadata.NewForConfig(&rest.Config{Host: server.URL})
	}
	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	original := requireDiscovered(t, runner)
	clusters := client.Resource(clusterAPIResource).Namespace(ready.GetNamespace())
	secrets := client.Resource(secretResource).Namespace(ready.GetNamespace())

	for i := range ownerVerificationWorkers {
		cluster, secret := capiFixture(t)
		name := fmt.Sprintf("slow-%d", i)
		cluster.SetName(name)
		cluster.SetUID(types.UID(name))
		secret.SetName(name + clusterKubeconfigSuffix)
		secret.SetLabels(map[string]string{clusterNameLabel: name})

		_, err := clusters.Create(ctx, cluster, metav1.CreateOptions{})
		require.NoError(t, err)
		_, err = secrets.Create(ctx, secret, metav1.CreateOptions{})
		require.NoError(t, err)
	}

	require.Eventually(t, func() bool {
		return activeRequests.Load() == ownerVerificationWorkers
	}, 5*time.Second, 10*time.Millisecond)

	require.NoError(t, secrets.Delete(ctx, readySecret.GetName(), metav1.DeleteOptions{}))
	requireContextCount(t, runner.store, 0)

	_, err := secrets.Create(ctx, readySecret, metav1.CreateOptions{})
	require.NoError(t, err)
	require.Equal(t, original.Name, requireDiscovered(t, runner).Name)
	require.NoError(t, clusters.Delete(ctx, ready.GetName(), metav1.DeleteOptions{}))
	requireContextCount(t, runner.store, 0)
}

func TestClusterAPISecretCache(t *testing.T) { //nolint:funlen // checks initial sync and invalidation.
	cluster, secret := capiFixture(t)
	secret.SetUID("kubeconfig-uid")
	secret.SetResourceVersion("1")
	secret.SetAnnotations(map[string]string{"test.example.com/annotation": "discarded-annotation"})

	unusedData := base64.StdEncoding.EncodeToString([]byte("unused Secret data"))
	require.NoError(t, unstructured.SetNestedField(secret.Object, unusedData, "data", "unused"))

	certificate := secret.DeepCopy()
	certificate.SetName("spoke-ca")
	certificate.SetUID("certificate-uid")
	require.NoError(t, unstructured.SetNestedStringMap(certificate.Object, map[string]string{
		"tls.key": base64.StdEncoding.EncodeToString([]byte("signing key")),
	}, "data"))

	runner, client := capiRunner(t, cluster, secret, certificate)
	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	requireDiscovered(t, runner)
	runner.mu.Lock()
	watch := runner.roots[inClusterRootID].watches[0]
	runner.mu.Unlock()

	key := types.NamespacedName{Namespace: "default", Name: "spoke-kubeconfig"}
	cached, exists := watch.Get(secretResource, key)
	require.True(t, exists)
	require.Equal(t, &clusterAPISecretConnection{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"},
		ObjectMeta: metav1.ObjectMeta{
			Name:            key.Name,
			Namespace:       key.Namespace,
			UID:             "kubeconfig-uid",
			ResourceVersion: "1",
		},
		cluster: &api.Cluster{
			Server:                   "https://spoke.example.com",
			CertificateAuthorityData: testCAPEM(),
			TLSServerName:            "api.internal",
			ProxyURL:                 "http://proxy.example.com:8080",
		},
		defaultNamespace: "apps",
	}, cached)
	cached, exists = watch.Get(secretResource, types.NamespacedName{Namespace: "default", Name: "spoke-ca"})
	require.True(t, exists)
	require.Equal(t, &clusterAPISecretConnection{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"},
		ObjectMeta: metav1.ObjectMeta{
			Name:            "spoke-ca",
			Namespace:       "default",
			UID:             "certificate-uid",
			ResourceVersion: "1",
		},
	}, cached)

	secret.SetResourceVersion("2")

	invalidKubeconfig := base64.StdEncoding.EncodeToString([]byte("malformed kubeconfig"))
	require.NoError(t, unstructured.SetNestedField(secret.Object, invalidKubeconfig, "data", "value"))
	_, err := client.Resource(secretResource).Namespace(key.Namespace).Update(ctx, secret, metav1.UpdateOptions{})
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		contexts, _ := runner.store.GetContexts()
		return len(contexts) == 0
	}, 5*time.Second, 10*time.Millisecond)

	cached, exists = watch.Get(secretResource, key)
	require.True(t, exists)

	connection := cached.(*clusterAPISecretConnection)
	require.Equal(t, "2", connection.ResourceVersion)
	require.Empty(t, connection.Annotations)
	require.Nil(t, connection.cluster)
	require.ErrorContains(t, connection.validationErr, "invalid kubeconfig")
}

func setSecretClusterTLS(t *testing.T, secret *corev1.Secret, ca []byte, insecure bool) {
	t.Helper()

	config, err := clientcmd.Load(secret.Data["value"])
	require.NoError(t, err)

	for _, cluster := range config.Clusters {
		cluster.CertificateAuthorityData = ca
		cluster.InsecureSkipTLSVerify = insecure
	}

	secret.Data["value"], err = clientcmd.Write(*config)
	require.NoError(t, err)
}

func capiNamedFixture(
	t *testing.T, name string, clusterUID, secretUID types.UID,
) (*unstructured.Unstructured, *unstructured.Unstructured) {
	t.Helper()

	cluster, obj := capiFixture(t)
	cluster.SetName(name)
	cluster.SetUID(clusterUID)

	secret := &corev1.Secret{}
	require.NoError(t, runtime.DefaultUnstructuredConverter.FromUnstructured(obj.Object, secret))
	secret.Name = name + "-kubeconfig"
	secret.UID = secretUID
	secret.Labels[clusterNameLabel] = name

	data, err := runtime.DefaultUnstructuredConverter.ToUnstructured(secret)
	require.NoError(t, err)

	return cluster, &unstructured.Unstructured{Object: data}
}

func TestClusterAPIRejectsInvalidSecrets(t *testing.T) {
	for name, change := range map[string]func(*testing.T, *corev1.Secret){
		"wrong type":         func(_ *testing.T, s *corev1.Secret) { s.Type = "Opaque" },
		"missing data":       func(_ *testing.T, s *corev1.Secret) { s.Data = nil },
		"invalid kubeconfig": func(_ *testing.T, s *corev1.Secret) { s.Data["value"] = []byte("not-a-kubeconfig") },
		"wrong label":        func(_ *testing.T, s *corev1.Secret) { s.Labels[clusterNameLabel] = "other" },
		"invalid CA": func(t *testing.T, s *corev1.Secret) {
			setSecretClusterTLS(t, s, []byte("not a certificate"), false)
		},
		"CA with insecure TLS": func(t *testing.T, s *corev1.Secret) { setSecretClusterTLS(t, s, testCAPEM(), true) },
	} {
		t.Run(name, func(t *testing.T) {
			cluster, obj := capiFixture(t)
			canary, canarySecret := capiNamedFixture(t, "canary", "canary-uid", "canary-secret-uid")
			runner, client := capiRunner(t, cluster, obj, canary, canarySecret)
			ctx := testRunnerContext(t, runner)
			reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
			// Each owner has independent verification work. Wait for both publications.
			requireContextCount(t, runner.store, 2)

			secret := &corev1.Secret{}
			require.NoError(t, runtime.DefaultUnstructuredConverter.FromUnstructured(obj.Object, secret))
			change(t, secret)
			secret.ResourceVersion = "2"
			data, err := runtime.DefaultUnstructuredConverter.ToUnstructured(secret)
			require.NoError(t, err)
			_, err = client.Resource(secretResource).Namespace(secret.Namespace).Update(
				ctx, &unstructured.Unstructured{Object: data}, metav1.UpdateOptions{})
			require.NoError(t, err)
			require.Equal(t, canary.GetName(), requireDiscovered(t, runner).Discovery.Name)
		})
	}
}

func TestWorkloadKubeconfigContextSelection(t *testing.T) {
	config := ConfigForCluster("one", &api.Cluster{Server: "https://one.example.com"}, "")
	config.CurrentContext = ""
	selected, err := selectedKubeconfigContext(config)
	require.NoError(t, err)
	require.Equal(t, "one", selected.Cluster)
	config.Contexts["two"] = &api.Context{Cluster: "two"}
	_, err = selectedKubeconfigContext(config)
	require.Error(t, err)

	config.CurrentContext = "missing"
	_, err = selectedKubeconfigContext(config)
	require.Error(t, err)

	config.CurrentContext = "two"
	selected, err = selectedKubeconfigContext(config)
	require.NoError(t, err)
	require.Equal(t, "two", selected.Cluster)
}

// A third source uses the same engine, publication, OIDC and root filtering without built-in source branches.
type testSource struct{ Source }

func (s testSource) Descriptor() Descriptor {
	d := s.Source.Descriptor()
	d.ID = "third_source"
	d.DisplayName = "Third source"
	d.ContextSource = 0
	d.View = SourceView{
		NameLabel: "Fleet", Columns: []SourceColumn{{Key: "secret", Label: "Credential reference"}},
		SummaryFields: []string{"namespace", "secret"},
	}

	return d
}

func TestRegistryAcceptsAnotherSource(t *testing.T) {
	cluster, secret := capiFixture(t)
	runner, client := capiRunner(t, cluster, secret)
	source := testSource{runner.source}
	registry := BuiltinSources()
	require.NoError(t, registry.Register(source))
	require.Error(t, registry.Register(source))
	runner.source = registry.Sources()[2]
	runner.discoverFromStore = true
	ctx := testRunnerContext(t, runner)
	reconcileAndWaitForRoot(t, ctx, runner, inClusterRootID)
	connection := requireDiscovered(t, runner)
	require.Equal(t, "third_source", connection.SourceStr())
	require.Equal(t, "spoke", connection.Presentation.DisplayName)
	require.Equal(t, "default", connection.Presentation.Fields["namespace"])
	require.Equal(t, "in-cluster", connection.Presentation.Fields["root"])
	require.Equal(t, "spoke-kubeconfig", connection.Presentation.Fields["secret"])

	views := ClientSourceViews(registry, map[string]Settings{"third_source": {Enabled: true}})
	require.Len(t, views, 4)
	require.Equal(t, "third_source", views[3].ID)
	require.Equal(t, "Fleet", views[3].NameLabel)
	require.Equal(t, []SourceColumn{{Key: "secret", Label: "Credential reference"}}, views[3].Columns)
	require.True(t, views[3].Configured)
	require.True(t, connection.IsDiscovered())
	runner.reconcileRoots(ctx)
	runner.mu.Lock()
	require.Len(t, runner.roots, 1)
	runner.mu.Unlock()
	require.NoError(
		t,
		client.Resource(clusterAPIResource).Namespace("default").Delete(ctx, "spoke", metav1.DeleteOptions{}),
	)
	require.Eventually(
		t,
		func() bool {
			contexts, _ := runner.store.GetContexts()
			return len(contexts) == 0
		},
		5*time.Second,
		10*time.Millisecond,
	)
	require.True(t, strings.HasPrefix(connection.Name, "cluster-api-"))
}
