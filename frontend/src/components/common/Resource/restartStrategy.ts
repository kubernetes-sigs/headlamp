/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type DaemonSet from '../../../lib/k8s/daemonSet';
import type StatefulSet from '../../../lib/k8s/statefulSet';
import type { RestartableResource } from './RestartButton';

/**
 * Returns whether a StatefulSet or DaemonSet uses the OnDelete update strategy. Its
 * controller does not replace pods when the template changes, so a restart only takes
 * effect for pods that are deleted afterwards.
 *
 * Kept out of RestartButton so that it is not part of the plugin API.
 */
export function usesOnDeleteStrategy(item: RestartableResource): boolean {
  return (
    (item.kind === 'StatefulSet' || item.kind === 'DaemonSet') &&
    (item as StatefulSet | DaemonSet).spec?.updateStrategy?.type === 'OnDelete'
  );
}
