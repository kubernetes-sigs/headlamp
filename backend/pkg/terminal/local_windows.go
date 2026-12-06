//go:build windows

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

package terminal

import (
	"context"
	"time"
)

// LocalPTYConfig configures a local PTY shell session.
type LocalPTYConfig struct {
	// Context would cancel a local shell on supported platforms.
	Context context.Context
	// KubeConfigYAML is the isolated kubeconfig payload on supported platforms.
	KubeConfigYAML []byte
	// ContextName names the selected kubeconfig context.
	ContextName string
	// Shell is an optional allow-listed shell on supported platforms.
	Shell string
	// IdleTimeout would close an inactive session.
	IdleTimeout time.Duration
	// MaxDuration would bound the session lifetime.
	MaxDuration time.Duration
}

// NewLocalPTYSession returns ErrUnsupportedPlatform on Windows.
func NewLocalPTYSession(_ LocalPTYConfig) (Session, error) {
	return nil, ErrUnsupportedPlatform
}
