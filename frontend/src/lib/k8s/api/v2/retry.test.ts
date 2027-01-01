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

import { describe, expect, it } from 'vitest';
import { ApiError } from './ApiError';
import { shouldRetryKubeRequest } from './retry';

describe('shouldRetryKubeRequest', () => {
  it('does not retry unauthorized or forbidden requests', () => {
    expect(shouldRetryKubeRequest(0, new ApiError('Unauthorized', { status: 401 }))).toBe(false);
    expect(shouldRetryKubeRequest(0, new ApiError('Forbidden', { status: 403 }))).toBe(false);
    expect(shouldRetryKubeRequest(2, new ApiError('Forbidden', { status: 403 }))).toBe(false);
  });

  it.each([400, 404, 409, 422])('does not retry HTTP %s responses', status => {
    expect(shouldRetryKubeRequest(0, new ApiError('Client error', { status }))).toBe(false);
  });

  it.each([408, 429])('retries HTTP %s responses up to the limit', status => {
    expect(shouldRetryKubeRequest(2, new ApiError('Try again', { status }))).toBe(true);
    expect(shouldRetryKubeRequest(3, new ApiError('Try again', { status }))).toBe(false);
  });

  it('keeps the default retry limit for other errors', () => {
    expect(shouldRetryKubeRequest(0, new ApiError('Unavailable', { status: 503 }))).toBe(true);
    expect(shouldRetryKubeRequest(2, new Error('Network error'))).toBe(true);
    expect(shouldRetryKubeRequest(3, new ApiError('Unavailable', { status: 503 }))).toBe(false);
  });
});
