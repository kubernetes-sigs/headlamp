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

import Deployment from '../../../lib/k8s/deployment';
import type { RestartableResource } from './RestartButton';

// Kept out of RestartButton so these helpers are not exported to plugins.

/** A paused Deployment does not roll out template changes, so it cannot be restarted. */
export function isPausedDeployment(item: RestartableResource): item is Deployment {
  return item instanceof Deployment && item.spec?.paused === true;
}

export function getRestartableResources(items: RestartableResource[]) {
  return items.filter(item => !isPausedDeployment(item));
}
