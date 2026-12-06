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
	"fmt"

	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"golang.org/x/sync/errgroup"
)

type PodEvictionAuthorizer func(context.Context, kubernetes.Interface, *corev1.Pod) error

func AuthorizePodEvictions(
	ctx context.Context,
	clientset kubernetes.Interface,
	pods []*corev1.Pod,
	authorizer PodEvictionAuthorizer,
) error {
	return authorizePodsConcurrently(ctx, pods, func(groupCtx context.Context, pod *corev1.Pod) error {
		if authorizer != nil {
			return authorizer(groupCtx, clientset, pod)
		}

		return AuthorizePodEviction(groupCtx, clientset, pod)
	})
}

func authorizePodsConcurrently[T any](
	ctx context.Context,
	items []T,
	authorize func(context.Context, T) error,
) error {
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(5)

	for _, item := range items {
		item := item

		group.Go(func() error {
			select {
			case <-groupCtx.Done():
				return groupCtx.Err()
			default:
				return authorize(groupCtx, item)
			}
		})
	}

	return group.Wait()
}

func AuthorizePodEviction(
	ctx context.Context,
	clientset kubernetes.Interface,
	pod *corev1.Pod,
) error {
	return authorizePodEviction(ctx, clientset, pod.Namespace, pod.Name)
}

func authorizePodEviction(
	ctx context.Context,
	clientset kubernetes.Interface,
	namespace, name string,
) error {
	allowed, reason, err := requestPodEvictionAuthorization(ctx, clientset, namespace, name)
	if err != nil {
		return fmt.Errorf("checking eviction permission for %s/%s: %w", namespace, name, err)
	}

	if !allowed {
		if reason == "" {
			reason = "permission denied"
		}

		return fmt.Errorf("evicting pod %s/%s: %s", namespace, name, reason)
	}

	return nil
}

func requestPodEvictionAuthorization(
	ctx context.Context,
	clientset kubernetes.Interface,
	namespace, name string,
) (bool, string, error) {
	review := &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Namespace:   namespace,
				Version:     corev1.SchemeGroupVersion.Version,
				Verb:        "create",
				Resource:    "pods",
				Subresource: "eviction",
				Name:        name,
			},
		},
	}

	result, err := clientset.AuthorizationV1().SelfSubjectAccessReviews().
		Create(ctx, review, metav1.CreateOptions{})
	if err != nil {
		return false, "", err
	}

	if !result.Status.Allowed && result.Status.EvaluationError != "" {
		return false, result.Status.Reason, fmt.Errorf("%s", result.Status.EvaluationError)
	}

	return result.Status.Allowed, result.Status.Reason, nil
}
