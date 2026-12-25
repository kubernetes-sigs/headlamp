/*
 * Copyright 2026 The Kubernetes Authors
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

import type { KubeCondition } from '../../lib/k8s/cluster';
import type { StatusLabelProps } from '../common/Label';

/** Returns the label status to show for a Deployment condition. */
export function getConditionStatus(condition: KubeCondition): StatusLabelProps['status'] {
  const type = condition.type?.toLowerCase();
  const status = String(condition.status)?.toLowerCase();

  if (!type || !status) {
    return '';
  }

  // ReplicaFailure is True when the controller cannot create pods.
  if (type === 'replicafailure') {
    return status === 'false' ? 'success' : 'error';
  }

  return status === 'true' ? 'success' : status === 'false' ? 'warning' : 'error';
}
