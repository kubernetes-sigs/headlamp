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

	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// DrainStatusAccessResult distinguishes identity review failures, access review
// failures and the final access decision for the HTTP integration point.
// A zero value does not grant access.
type DrainStatusAccessResult struct {
	IdentityError error
	AccessError   error
	Allowed       bool
}

// VerifyDrainStatusAccess verifies the caller identity before checking node
// access. Both review failures and missing or denied access results fail closed.
func VerifyDrainStatusAccess(
	ctx context.Context,
	clientset kubernetes.Interface,
	nodeName string,
) DrainStatusAccessResult {
	if _, err := VerifyUserWithClient(ctx, clientset); err != nil {
		return DrainStatusAccessResult{IdentityError: err}
	}

	review := &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:     "get",
				Resource: "nodes",
				Name:     nodeName,
			},
		},
	}

	result, err := clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(
		ctx, review, metav1.CreateOptions{})
	if err != nil {
		return DrainStatusAccessResult{AccessError: err}
	}

	return DrainStatusAccessResult{Allowed: result != nil && result.Status.Allowed}
}
