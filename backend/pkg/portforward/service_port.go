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

package portforward

import (
	"context"
	"fmt"
	"strconv"
	"time"

	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// servicePortNameForPod identifies the selected Service port before its original
// Pod disappears. EndpointSlice port names identify Service ports, whereas their
// numeric ports can differ between Pods, including during a rolling update.
func servicePortNameForPod(client kubernetes.Interface, p portForwardRequest) (string, error) {
	slices, err := listServiceEndpointSlices(client, p.ServiceNamespace, p.Service)
	if err != nil {
		return "", err
	}

	var name string

	found := false

	for _, slice := range slices.Items {
		if !sliceContainsPod(slice, p.Namespace, p.Pod) {
			continue
		}

		for _, port := range slice.Ports {
			if endpointPortNumber(port) != p.TargetPort {
				continue
			}

			candidate := endpointPortName(port)
			if found && name != candidate {
				return "", fmt.Errorf("target port %s matches multiple ports of service %s/%s",
					p.TargetPort, p.ServiceNamespace, p.Service)
			}

			name, found = candidate, true
		}
	}

	if !found {
		return "", fmt.Errorf("no service port matches target port %s on pod %s/%s",
			p.TargetPort, p.Namespace, p.Pod)
	}

	return name, nil
}

func listServiceEndpointSlices(
	client kubernetes.Interface, namespace, service string,
) (*discoveryv1.EndpointSliceList, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	slices, err := client.DiscoveryV1().EndpointSlices(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: discoveryv1.LabelServiceName + "=" + service,
	})
	if err != nil {
		return nil, fmt.Errorf("failed to list endpointslices for service %s/%s: %w", namespace, service, err)
	}

	return slices, nil
}

func sliceContainsPod(slice discoveryv1.EndpointSlice, namespace, pod string) bool {
	for _, endpoint := range slice.Endpoints {
		ref := endpoint.TargetRef
		if ref != nil && ref.Kind == "Pod" && ref.Name == pod &&
			(ref.Namespace == namespace || (ref.Namespace == "" && slice.Namespace == namespace)) {
			return true
		}
	}

	return false
}

func endpointPortName(port discoveryv1.EndpointPort) string {
	if port.Name != nil {
		return *port.Name
	}

	return ""
}

func endpointPortNumber(port discoveryv1.EndpointPort) string {
	if port.Port == nil || *port.Port < 1 || *port.Port > 65535 ||
		(port.Protocol != nil && *port.Protocol != corev1.ProtocolTCP) {
		return ""
	}

	return strconv.Itoa(int(*port.Port))
}

// resolveServicePod returns a ready, non-terminating Pod and its current port from the
// same EndpointSlice, matching the Service port identified at startup. A slice
// without that TCP port cannot supply a replacement for this forward.
func resolveServicePod(
	client kubernetes.Interface, namespace, service string, portName *string,
) (string, string, string, error) {
	if portName == nil {
		return "", "", "", fmt.Errorf("service port was not identified before pod replacement")
	}

	slices, err := listServiceEndpointSlices(client, namespace, service)
	if err != nil {
		return "", "", "", err
	}

	for _, slice := range slices.Items {
		port := servicePortNumber(slice.Ports, *portName)
		if port == "" {
			continue
		}

		for _, endpoint := range slice.Endpoints {
			if endpoint.Conditions.Ready != nil && !*endpoint.Conditions.Ready {
				continue
			}

			// Services with publishNotReadyAddresses can mark terminating endpoints ready.
			if endpoint.Conditions.Terminating != nil && *endpoint.Conditions.Terminating {
				continue
			}

			ref := endpoint.TargetRef
			if ref != nil && ref.Kind == "Pod" {
				podNamespace := namespace
				if ref.Namespace != "" {
					podNamespace = ref.Namespace
				}

				return ref.Name, podNamespace, port, nil
			}
		}
	}

	return "", "", "", fmt.Errorf("no ready endpoints for selected port of service %s/%s", namespace, service)
}

func servicePortNumber(ports []discoveryv1.EndpointPort, name string) string {
	for _, port := range ports {
		number := endpointPortNumber(port)
		if number != "" && endpointPortName(port) == name {
			return number
		}
	}

	return ""
}
