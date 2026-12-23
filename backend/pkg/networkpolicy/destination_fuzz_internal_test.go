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

package networkpolicy

import (
	"net/netip"
	"testing"
)

// FuzzDestinationPolicy checks that no operator allowance can reach a
// metadata endpoint and that the default API ports stay allowed.
func FuzzDestinationPolicy(f *testing.F) {
	f.Add("10.0.0.0/8", "8443", "10.1.2.3")
	f.Add("0.0.0.0/0,::/0", "1-65535", "169.254.169.254")
	f.Add("::/96", "", "::a9fe:a9fe")
	f.Add("fd00::/8", "30000-32767", "fd00:ec2::254")
	f.Add("", "", "::ffff:100.100.100.200")

	f.Fuzz(func(t *testing.T, networks, ports, address string) {
		allowances, err := ParseAllowances(networks, ports)
		if err != nil {
			return
		}

		policy := Policy{Allowed: allowances.Networks, Ports: allowances.Ports}
		for _, port := range DefaultAllowedPorts {
			if !policy.AllowsPort(port.First) {
				t.Fatalf("default port %d rejected", port.First)
			}
		}

		parsed, err := netip.ParseAddr(address)
		if err != nil {
			return
		}

		if (alwaysDenied(parsed.WithZone("")) || alwaysDenied(parsed.WithZone("").Unmap())) &&
			policy.Allows(parsed) {
			t.Fatalf("allowances %q reached always-denied address %s", networks, parsed)
		}
	})
}
