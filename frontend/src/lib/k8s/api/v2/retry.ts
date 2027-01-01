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

import { ApiError } from './ApiError';

const MAX_RETRIES = 3;

export function shouldRetryKubeRequest(failureCount: number, error: unknown) {
  // A 4xx answer will not change if we ask again (not found, forbidden, bad
  // request), so only 408 and 429 are worth retrying. This is the same rule as
  // shouldRetryQuery in lib/queryClient.ts, which these hooks override.
  const status = error instanceof ApiError ? error.status : undefined;
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }

  return failureCount < MAX_RETRIES;
}

export const kubeRequestRetry =
  import.meta.env.UNDER_TEST === 'true' ? false : shouldRetryKubeRequest;
