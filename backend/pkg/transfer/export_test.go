// Copyright 2025 The Kubernetes Authors.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package transfer

import (
	"net/url"
	"testing"

	restclient "k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
)

// SetExecutorForTesting runs container commands with the executors newExec
// returns for the rest of the test, instead of through a Kubernetes API server.
func SetExecutorForTesting(t *testing.T, newExec func(execURL *url.URL) remotecommand.Executor) {
	t.Helper()

	previous := newExecutor

	t.Cleanup(func() { newExecutor = previous })

	newExecutor = func(_ *restclient.Config, _ string, execURL *url.URL) (remotecommand.Executor, error) {
		return newExec(execURL), nil
	}
}
