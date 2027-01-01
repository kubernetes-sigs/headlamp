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

package plugins

import (
	"context"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/require"
)

func TestReloadNotifierIgnoresReplacedTimer(t *testing.T) {
	ch := cache.New[interface{}]()
	require.NoError(t, ch.Set(context.Background(), PluginRefreshKey, true))

	notifier := NewReloadNotifier(ch, time.Hour)
	page, _ := notifier.addPage()

	notifier.Notify()
	replaced := notifier.scheduled
	notifier.Notify()

	t.Cleanup(func() { notifier.timer.Stop() })

	// The first timer had already fired and was waiting for the lock.
	notifier.send(replaced)
	require.Empty(t, page)
	require.Zero(t, notifier.version)

	notifier.send(notifier.scheduled)
	require.Len(t, page, 1)
	require.Equal(t, 1, notifier.version)
}
