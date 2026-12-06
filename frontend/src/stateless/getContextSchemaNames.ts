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

import type { KubeconfigObject } from '../lib/k8s/kubeconfig';

/** Cache identities include the raw name, backend-normalized name, and verbatim alias. */
export function getContextSchemaNames(context: KubeconfigObject['contexts'][number]): string[] {
  const name = context?.name;
  const alias = context?.context?.extensions?.find(extension => extension.name === 'headlamp_info')
    ?.extension?.customName;
  return [
    ...new Set(
      [
        name,
        typeof name === 'string' ? name.replace(/\//g, '--').replace(/ /g, '__') : undefined,
        alias,
      ].filter((value): value is string => typeof value === 'string' && Boolean(value))
    ),
  ];
}
