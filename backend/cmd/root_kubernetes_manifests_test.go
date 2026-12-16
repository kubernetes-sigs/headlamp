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
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/apimachinery/pkg/util/yaml"

	"github.com/stretchr/testify/require"
)

//nolint:wsl_v5 // Decoder lifecycle checks remain clearer as one loading routine.
func loadRootManifestDeployments(t *testing.T, filename string) map[string]appsv1.Deployment {
	t.Helper()

	manifestPath := filepath.Join("..", "..", filename)
	return loadManifestDeployments(t, manifestPath)
}

//nolint:wsl_v5 // Decoder lifecycle checks remain clearer as one loading routine.
func loadManifestDeployments(t *testing.T, manifestPath string) map[string]appsv1.Deployment {
	t.Helper()

	repositoryMarker := filepath.Join("..", "..", "package.json")
	_, checkoutErr := os.Stat(repositoryMarker)
	if os.IsNotExist(checkoutErr) {
		t.Skip("root manifests are unavailable in the isolated backend test environment")
	}

	require.NoError(t, checkoutErr)

	_, err := os.Stat(manifestPath)
	require.NoError(t, err, "requested manifest fixture must exist")

	manifest, err := os.Open(manifestPath) // #nosec G304 -- test accepts only repository manifest filenames.
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, manifest.Close())
	})

	decoder := yaml.NewYAMLOrJSONDecoder(manifest, 4096)
	deployments := map[string]appsv1.Deployment{}

	for {
		object := &unstructured.Unstructured{}
		err = decoder.Decode(object)
		if errors.Is(err, io.EOF) {
			break
		}
		require.NoError(t, err)

		if object.GetKind() != "Deployment" {
			continue
		}

		deployment := appsv1.Deployment{}
		require.NoError(t, runtime.DefaultUnstructuredConverter.FromUnstructured(object.Object, &deployment))
		deployments[deployment.Name] = deployment
	}

	return deployments
}

//nolint:funlen,wsl_v5 // Keeps the security contract's related manifest assertions together.
func TestRootHeadlampManifestUsesNarrowWritableStorage(t *testing.T) {
	deployments := loadRootManifestDeployments(t, "kubernetes-headlamp.yaml")
	require.Len(t, deployments, 1)

	deployment, found := deployments["headlamp"]
	require.True(t, found)
	require.Len(t, deployment.Spec.Template.Spec.Containers, 1)

	headlamp := deployment.Spec.Template.Spec.Containers[0]
	require.Equal(t, "headlamp", headlamp.Name)
	require.Contains(t, headlamp.Args, "-in-cluster")
	require.Contains(t, headlamp.Args, "-plugins-dir=/headlamp/plugins")
	require.NotNil(t, headlamp.SecurityContext)
	require.NotNil(t, headlamp.SecurityContext.ReadOnlyRootFilesystem)
	require.True(t, *headlamp.SecurityContext.ReadOnlyRootFilesystem)
	require.NotNil(t, headlamp.SecurityContext.AllowPrivilegeEscalation)
	require.False(t, *headlamp.SecurityContext.AllowPrivilegeEscalation)
	require.Equal(t, []corev1.Capability{"ALL"}, headlamp.SecurityContext.Capabilities.Drop)
	require.NotNil(t, headlamp.SecurityContext.SeccompProfile)
	require.Equal(t, corev1.SeccompProfileTypeRuntimeDefault, headlamp.SecurityContext.SeccompProfile.Type)
	require.NotNil(t, headlamp.SecurityContext.RunAsNonRoot)
	require.True(t, *headlamp.SecurityContext.RunAsNonRoot)
	require.NotNil(t, headlamp.SecurityContext.RunAsUser)
	require.EqualValues(t, 100, *headlamp.SecurityContext.RunAsUser)
	require.NotNil(t, headlamp.SecurityContext.RunAsGroup)
	require.EqualValues(t, 101, *headlamp.SecurityContext.RunAsGroup)
	require.NotNil(t, headlamp.ReadinessProbe)
	require.NotNil(t, headlamp.ReadinessProbe.HTTPGet)
	require.Equal(t, "/", headlamp.ReadinessProbe.HTTPGet.Path)
	require.Equal(t, intstr.FromInt32(4466), headlamp.ReadinessProbe.HTTPGet.Port)
	require.EqualValues(t, 30, headlamp.ReadinessProbe.InitialDelaySeconds)
	require.EqualValues(t, 30, headlamp.ReadinessProbe.TimeoutSeconds)

	environment := map[string]string{}
	runtimeValues := map[string]bool{}
	for _, entry := range headlamp.Env {
		environment[entry.Name] = entry.Value
		runtimeValues[entry.Name] = entry.ValueFrom != nil
	}

	expectedEnvironment := map[string]string{
		"XDG_CONFIG_HOME": "/tmp/.config",
	}
	for name, expected := range expectedEnvironment {
		require.Equal(t, expected, environment[name], "%s must point at its writable /tmp location", name)
		require.False(t, runtimeValues[name], "%s must have a literal writable path", name)
	}
	require.NotContains(t, environment, "XDG_CACHE_HOME")
	require.NotContains(t, environment, "XDG_DATA_HOME")
	require.NotContains(t, environment, "HELM_CONFIG_HOME")
	require.NotContains(t, environment, "HELM_CACHE_HOME")
	require.NotContains(t, environment, "HELM_DATA_HOME")
	require.NotContains(t, headlamp.Args, "-enable-helm")

	userPluginPath := path.Join(environment["XDG_CONFIG_HOME"], "Headlamp", "user-plugins")
	require.True(t, strings.HasPrefix(userPluginPath, "/tmp/"), "user plugin storage must remain below /tmp")

	foundTmpMount := false
	foundPluginMount := false
	for _, mount := range headlamp.VolumeMounts {
		if mount.ReadOnly {
			continue
		}
		require.True(t,
			mount.MountPath == "/tmp" ||
				strings.HasPrefix(mount.MountPath, "/tmp/") ||
				mount.MountPath == "/headlamp/plugins",
			"writable mount %s is broader than the required temporary storage", mount.MountPath)
		if mount.MountPath == "/tmp" {
			require.False(t, foundTmpMount, "the manifest must not duplicate the /tmp mount")
			require.Equal(t, "headlamp-tmp", mount.Name)
			foundTmpMount = true
		}
		if mount.MountPath == "/headlamp/plugins" {
			require.False(t, foundPluginMount, "the manifest must not duplicate the plugin mount")
			require.Equal(t, "plugins-dir", mount.Name)
			foundPluginMount = true
		}
	}
	require.True(t, foundTmpMount, "the Headlamp container must have writable temporary storage")
	require.False(t, foundPluginMount, "the bundled plugin directory must remain image-backed and read-only")
	require.Empty(t, deployment.Spec.Template.Spec.InitContainers)

	foundTmpVolume := false
	foundPluginVolume := false
	for _, volume := range deployment.Spec.Template.Spec.Volumes {
		if volume.Name == "headlamp-tmp" {
			require.NotNil(t, volume.EmptyDir)
			foundTmpVolume = true
		}
		if volume.Name == "plugins-dir" {
			require.NotNil(t, volume.EmptyDir)
			foundPluginVolume = true
		}
	}
	require.True(t, foundTmpVolume, "the /tmp mount must use a narrowly scoped emptyDir")
	require.False(t, foundPluginVolume, "the image-backed plugin directory must not be replaced")
}
