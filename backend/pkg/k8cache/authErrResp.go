/*
Copyright 2025 The Kubernetes Authors.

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

package k8cache

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/gorilla/mux"
)

// Details provides information about a specific resource kind.
type Details struct {
	Kind string `json:"kind"` // The resource Kind ie, Pods, Nodes etc.
}

// Metadata holds core data about a resource, such as its version.
type Metadata struct {
	ResourceVersion string `json:"resourceVersion"`
}

// AuthErrResponse is the Unauthorized Error message that can be used
// for sending 403 or Unauthorized error when the user is not allowed
// to access resources.
type AuthErrResponse struct {
	Kind       string   `json:"kind"`       // The Kubernetes resource kind.
	APIVersion string   `json:"apiVersion"` // APIVersion is version for the resource.
	MetaData   Metadata `json:"metadata"`   // Metadata for the resource.
	Message    string   `json:"message"`    // A human-readable error message.
	Reason     string   `json:"reason"`     // Reason for the error.
	Details    Details  `json:"details"`    // Details about the resource kind.
	Code       int      `json:"code"`       // The HTTP status code, typically 403.
}

// IsAuthBypassURL returns true if the given URL path should be checked for authorization errors,
// excluding known public, health-check, or self-subject review endpoints.
func IsAuthBypassURL(urlPath string) bool {
	urlPath = strings.TrimRight(urlPath, "/")

	if isDirectOrProxiedEndpoint(urlPath, "version") ||
		isDirectOrProxiedEndpoint(urlPath, "healthz") ||
		IsSelfSubjectReviewAPIPath(urlPath) {
		return false
	}

	return true
}

// IsSelfSubjectReviewAPIPath returns true when path targets a self-subject review API endpoint
// under /apis/authorization.k8s.io/{version} or /apis/authentication.k8s.io/{version}
// (either directly, or proxied via /clusters/{name}/...). The version segment is intentionally
// not enumerated so future API versions keep the same cache-bypass behavior.
//
// This is the single answer to "is this a self-subject review", so that the cache bypass and
// the store path cannot disagree about which requests it covers.
func IsSelfSubjectReviewAPIPath(urlPath string) bool {
	apiPath, ok := apiRequestPath(&url.URL{Path: urlPath})
	if !ok {
		return false
	}

	request, ok := parseAPIResourceRequest(apiPath)
	if !ok {
		return false
	}

	switch request.group {
	case "authorization.k8s.io":
		return request.resource == "selfsubjectaccessreviews" ||
			request.resource == "selfsubjectrulesreviews"
	case "authentication.k8s.io":
		return request.resource == "selfsubjectreviews"
	default:
		return false
	}
}

func isDirectOrProxiedEndpoint(urlPath, endpoint string) bool {
	parts := strings.Split(urlPath, "/")

	return len(parts) == 2 && parts[1] == endpoint ||
		len(parts) == 4 && parts[1] == "clusters" && parts[3] == endpoint
}

// ReturnAuthErrorResponse return the AuthErrorResponse if the user is not Authorized
// this will returns directly without asking to K8's Server.
//
// The message intentionally does not name a user: the cache only knows that the caller was
// denied, not which identity the cluster resolved the credentials to, so naming one would
// be fabricated.
func ReturnAuthErrorResponse(w http.ResponseWriter, r *http.Request) error {
	last, kubeVerb := GetKindAndVerb(r)
	group, namespace := GetGroupAndNamespace(r)

	scope := "at the cluster scope"
	if namespace != "" {
		scope = fmt.Sprintf("in the namespace %q", namespace)
	}

	message := fmt.Sprintf("%s is forbidden: cannot ", last) +
		fmt.Sprintf("%s resource %q in API group %q %s", kubeVerb, last, group, scope)
	if last == "" || kubeVerb == unknownVerb {
		last = requestPathSubject(r)
		kubeVerb = "access"
		message = fmt.Sprintf("%s is forbidden: cannot ", last) +
			fmt.Sprintf("%s path %q %s", kubeVerb, last, scope)
	}

	// AuthErrorResponse will be the actual message which will be
	// further transformed into JSON body for sending to the client.
	authErrorResponse := AuthErrResponse{
		Kind:       "Status",
		APIVersion: "v1",
		MetaData:   Metadata{}, // In this case the Metadata will always be empty.
		Message:    message,
		Reason:     "Forbidden", // For this scenario the reason should be forbidden.
		Details: Details{
			Kind: last,
		},
		Code: http.StatusForbidden,
	}

	response, err := json.Marshal(authErrorResponse)
	if err != nil {
		return err
	}

	err = WriteResponseToClient(response, w) // returning the error message to client.
	if err != nil {
		return err
	}

	return nil
}

func requestPathSubject(r *http.Request) string {
	if apiPath := strings.Trim(mux.Vars(r)["api"], "/"); apiPath != "" {
		return apiPath
	}

	if path := strings.Trim(r.URL.Path, "/"); path != "" {
		return path
	}

	return "request path"
}

// WriteResponseToClient returns UnAuthorized error response when the user Unauthorized
// This helps to prevent requests to make actual call to clusterAPI.
func WriteResponseToClient(response []byte, w http.ResponseWriter) error {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-HEADLAMP-CACHE", "true") // For debugging and testing purpose.
	w.WriteHeader(http.StatusForbidden)

	_, err := w.Write(response)

	return err
}
