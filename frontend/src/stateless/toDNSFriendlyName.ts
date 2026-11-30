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

/**
 * Rewrites a context name the way the backend does (MakeDNSFriendly) before it
 * reports it as a cluster name, for example "team/prod" becomes "team--prod".
 *
 * @param contextName - The context name as written in the kubeconfig.
 * @returns The cluster name the backend reports for a context without a custom name.
 */
export function toDNSFriendlyName(contextName: string): string {
  return contextName.replace(/\//g, '--').replace(/ /g, '__');
}
