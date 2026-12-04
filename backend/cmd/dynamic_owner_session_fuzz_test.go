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
	"strings"
	"testing"
	"time"
)

// FuzzOwnerSessionVerify checks that arbitrary cookie values never verify as
// owner sessions and that issued sessions round-trip to their owner.
func FuzzOwnerSessionVerify(f *testing.F) {
	f.Add("v1.auth-alice.4102444800.AAAA", "alice")
	f.Add("", "")
	f.Add("v1.auth-a.b.c.d", "a.b")
	f.Add("", "0.2000000000")

	signer := newOwnerSessionSigner()
	now := time.Now()

	f.Fuzz(func(t *testing.T, value, owner string) {
		if ownerID, ok := signer.verify(value, now); ok {
			t.Fatalf("unsigned value %q verified as %q", value, ownerID)
		}

		ownerID := "auth-" + owner
		issued := signer.issue(ownerID, now.Add(time.Minute))

		verified, ok := signer.verify(issued, now)
		if owner == "" || strings.Contains(owner, ".") {
			if ok {
				t.Fatalf("owner %q with a separator verified", ownerID)
			}

			return
		}

		if !ok || verified != ownerID {
			t.Fatalf("issued session for %q verified as %q, %v", ownerID, verified, ok)
		}
	})
}
