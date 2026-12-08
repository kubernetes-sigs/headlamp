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

/*
 * Kept out of workloadFields.tsx so the CreateResourceForm barrel doesn't expose it to plugins.
 */

/** Returns whether another container in `containers` has the same non-empty trimmed name. */
export function isDuplicateContainerName(containers: readonly unknown[], index: number): boolean {
  const nameOf = (c: unknown) => {
    const name =
      c && typeof c === 'object' && !Array.isArray(c) ? (c as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? name.trim() : '';
  };
  const name = nameOf(containers[index]);
  if (name === '') {
    return false;
  }
  return containers.some((c, i) => i !== index && nameOf(c) === name);
}
