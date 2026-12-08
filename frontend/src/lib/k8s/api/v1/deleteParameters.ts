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

// @todo: DeleteParameters should be specific to different resources.
//        Because some only support some parameters.

/**
 * The preconditions a delete or an eviction can carry, so the API server only
 * acts on the object the request was made for.
 *
 * @see https://kubernetes.io/docs/reference/using-api/api-concepts/#resource-versions
 */
export interface DeletePreconditions {
  /**
   * Only act when the stored object still has this UID, which leaves a resource
   * that was deleted and recreated under the same name alone.
   */
  uid?: string;
  /** Only act when the stored object still has this resourceVersion. */
  resourceVersion?: string;
}

/**
 * DeleteParameters is a map of delete parameters for the Kubernetes API.
 */
export interface DeleteParameters {
  gracePeriodSeconds?: number;
  /**
   * dryRun causes apiserver to simulate the request, and report whether the object would be modified.
   * Can be '' or 'All'
   *
   * @see https://kubernetes.io/docs/reference/using-api/api-concepts/#dry-run
   */
  dryRun?: string;
  propagationPolicy?: 'Foreground' | 'Background' | 'Orphan';
  preconditions?: DeletePreconditions;
}

/**
 * Split the parameters the API server reads from the query string of a DELETE
 * from the ones it only reads from the DeleteOptions body. preconditions is part
 * of DeleteOptions, so it cannot travel in the query string.
 */
export function splitDeleteParameters(deleteParams?: DeleteParameters) {
  const { preconditions, ...queryParams } = deleteParams ?? {};
  return { preconditions, queryParams };
}

/**
 * Serialize the body of a DELETE request, which is empty unless the delete
 * carries preconditions.
 */
export function deleteRequestBody(preconditions?: DeletePreconditions): string | undefined {
  return preconditions ? JSON.stringify({ preconditions }) : undefined;
}
