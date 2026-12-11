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

import type { KubeEvent } from '../../lib/k8s/event';

export function getEventNode(event: KubeEvent) {
  return (
    (event.involvedObject.kind === 'Node' && event.involvedObject.name) ||
    event.source?.host ||
    ((event.reportingComponent === 'kubelet' || event.source?.component === 'kubelet') &&
      event.reportingInstance) ||
    ''
  );
}
