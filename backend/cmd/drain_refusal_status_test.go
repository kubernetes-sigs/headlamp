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
	"fmt"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func drainRefusalPods(count int, kind string) ([]corev1.Pod, []string) {
	pods := make([]corev1.Pod, 0, count)
	reasons := make([]string, 0, count)

	for i := 1; i <= count; i++ {
		pod := corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("refused-%d", i), Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		}
		reason := "cannot delete Pods that declare no controller: default/" + pod.Name

		if kind == "local storage" || (kind == "mixed" && i%2 == 0) {
			pod.OwnerReferences = managedOwnerRefs()
			pod.Spec.Volumes = []corev1.Volume{{
				Name:         "scratch",
				VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
			}}
			reason = "cannot delete Pods with local storage: default/" + pod.Name
		}

		pods = append(pods, pod)
		reasons = append(reasons, reason)
	}

	return pods, reasons
}

func drainExemptPods() []corev1.Pod {
	controller := true
	owner := func(kind string) []metav1.OwnerReference {
		return []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: kind, Name: "owner", Controller: &controller}}
	}

	return []corev1.Pod{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "managed", Namespace: "other", OwnerReferences: managedOwnerRefs()},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "daemon", Namespace: "default", OwnerReferences: owner("DaemonSet")},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		{
			ObjectMeta: metav1.ObjectMeta{
				Name: "mirror", Namespace: "default",
				Annotations: map[string]string{"kubernetes.io/config.mirror": "mirror-hash"},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "finished", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodSucceeded},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "failed", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodFailed},
		},
	}
}

func TestDrainNodePodsLimitsSafetyRefusalStatus(t *testing.T) {
	for _, kind := range []string{"unmanaged", "local storage", "mixed"} {
		for _, count := range []int{1, 4, 5, 6, 7, 12} {
			t.Run(fmt.Sprintf("%s/%d", kind, count), func(t *testing.T) {
				refused, reasons := drainRefusalPods(count, kind)
				exempt := drainExemptPods()
				// Interleave exempt pods to check that only refused pods are named and counted.
				pods := append([]corev1.Pod{}, exempt[:1]...)
				pods = append(pods, refused[:count/2]...)
				pods = append(pods, exempt[1:3]...)
				pods = append(pods, refused[count/2:]...)
				pods = append(pods, exempt[3:]...)

				objects := make([]k8sruntime.Object, 0, len(pods))
				for i := range pods {
					objects = append(objects, pods[i].DeepCopy())
				}

				client := fake.NewClientset(objects...)

				var logs []string

				original := logger.SetLogFunc(func(level uint, _ map[string]string, _ interface{}, msg string) {
					if strings.HasPrefix(msg, "node drain:") {
						assert.Equal(t, uint(logger.LevelError), level)

						logs = append(logs, msg)
					}
				})

				t.Cleanup(func() { logger.SetLogFunc(original) })

				var statuses []string

				(&HeadlampConfig{}).drainNodePods(context.Background(), client, pods, func(status string) {
					statuses = append(statuses, status)
				})

				expected := strings.Join(reasons[:min(count, 5)], "; ")
				if count > 5 {
					expected += fmt.Sprintf("; and %d more", count-5)
				}

				assert.Equal(t, []string{
					fmt.Sprintf("error: failed to evict %d pod(s): %s", count, expected),
				}, statuses)
				assert.Equal(t, []string{
					fmt.Sprintf("node drain: refused to evict %d pod(s): %s", count, strings.Join(reasons, "; ")),
				}, logs)
				assert.Empty(t, client.Actions(), "a refused drain must not send requests to Kubernetes")

				for _, pod := range pods {
					_, err := client.CoreV1().Pods(pod.Namespace).Get(context.Background(), pod.Name, metav1.GetOptions{})
					require.NoError(t, err, "pod %s/%s must remain", pod.Namespace, pod.Name)
				}
			})
		}
	}
}

func TestDrainNodePodsWithOnlyExemptPodsSucceeds(t *testing.T) {
	pods := drainExemptPods()

	client := fake.NewClientset()
	for i := range pods {
		require.NoError(t, client.Tracker().Add(pods[i].DeepCopy()))
	}

	evictionRemovesPod(client)

	var statuses []string

	(&HeadlampConfig{}).drainNodePods(context.Background(), client, pods, func(status string) {
		statuses = append(statuses, status)
	})

	assert.Equal(t, []string{"success"}, statuses)

	var evicted []string

	for _, action := range client.Actions() {
		if action.GetSubresource() == "eviction" {
			create, ok := action.(k8stesting.CreateAction)
			require.True(t, ok)

			eviction, ok := create.GetObject().(*policyv1.Eviction)
			require.True(t, ok)

			evicted = append(evicted, eviction.Name)
		}
	}

	assert.Equal(t, []string{"managed", "finished", "failed"}, evicted)
}
