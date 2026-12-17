//go:build darwin && !cgo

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

package kubeconfig

import (
	"fmt"
	"os"
)

// captureDarwinACLFromFile returns an error because Darwin ACL preservation requires cgo.
func captureDarwinACLFromFile(*os.File) ([]byte, error) {
	return nil, fmt.Errorf("preserving kubeconfig Darwin ACLs requires cgo")
}

// applyDarwinACLFromFile returns an error because Darwin ACL preservation requires cgo.
func applyDarwinACLFromFile(*os.File, []byte) error {
	return fmt.Errorf("preserving kubeconfig Darwin ACLs requires cgo")
}
