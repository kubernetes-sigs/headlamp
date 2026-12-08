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
	"path/filepath"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/yaml"

	"github.com/stretchr/testify/require"
)

//nolint:wsl_v5 // Decoder setup and assertions form one manifest compatibility contract.
func TestRawManifestKeepsBundledPluginDirectoryImageBacked(t *testing.T) {
	_, checkoutErr := os.Stat(filepath.Join("..", "..", "package.json"))
	if os.IsNotExist(checkoutErr) {
		t.Skip("root manifests are unavailable in the isolated backend test environment")
	}

	require.NoError(t, checkoutErr)

	manifest, err := os.Open(filepath.Join("..", "..", "kubernetes-headlamp.yaml")) // #nosec G304 -- fixed repo path
	require.NoError(t, err)

	t.Cleanup(func() {
		require.NoError(t, manifest.Close())
	})

	decoder := yaml.NewYAMLOrJSONDecoder(manifest, 4096)
	for {
		object := &unstructured.Unstructured{}
		err = decoder.Decode(object)
		if errors.Is(err, io.EOF) {
			t.Fatal("Headlamp Deployment not found")
		}

		require.NoError(t, err)
		if object.GetKind() != "Deployment" || object.GetName() != "headlamp" {
			continue
		}

		deployment := appsv1.Deployment{}
		require.NoError(t, runtime.DefaultUnstructuredConverter.FromUnstructured(object.Object, &deployment))
		require.Empty(t, deployment.Spec.Template.Spec.InitContainers)
		require.Len(t, deployment.Spec.Template.Spec.Containers, 1)

		for _, mount := range deployment.Spec.Template.Spec.Containers[0].VolumeMounts {
			require.NotEqual(t, "/headlamp/plugins", mount.MountPath)
		}

		return
	}
}
