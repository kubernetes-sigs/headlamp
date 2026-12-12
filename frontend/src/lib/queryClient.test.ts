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

import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearExecAuthNotification,
  invalidateClusterUserInfo,
  notifyExecAuthError,
  queryClient,
  registerIdentityQueryClient,
  shouldRetryQuery,
} from './queryClient';

describe('queryClient', () => {
  it('keeps the existing query defaults', () => {
    expect(queryClient.getDefaultOptions().queries).toMatchObject({
      staleTime: 3 * 60_000,
      refetchOnWindowFocus: false,
      retry: shouldRetryQuery,
    });
  });
});

describe('shouldRetryQuery', () => {
  it.each([400, 401, 403, 404])('does not immediately retry HTTP %s responses', status => {
    expect(shouldRetryQuery(0, { status })).toBe(false);
  });

  it.each([408, 429, 500])('retries transient HTTP %s responses up to three times', status => {
    expect(shouldRetryQuery(2, { status })).toBe(true);
    expect(shouldRetryQuery(3, { status })).toBe(false);
  });

  it.each([
    null,
    'network error',
    new Error('network error'),
    { message: 'network error' },
    { status: '403' },
    { status: Number.NaN },
  ])('retries errors without a numeric HTTP status up to three times', error => {
    expect(shouldRetryQuery(2, error)).toBe(true);
    expect(shouldRetryQuery(3, error)).toBe(false);
  });

  it('retries responses outside the permanent client-error range', () => {
    expect(shouldRetryQuery(2, { status: 399 })).toBe(true);
    expect(shouldRetryQuery(2, { status: undefined })).toBe(true);
  });
});

describe('invalidateClusterUserInfo', () => {
  beforeEach(() => {
    queryClient.clear();
  });

  it('invalidates the cached identity of every cluster, not only the one logged into', async () => {
    // Alice has been browsing cluster B; her identity is cached there. Cluster A
    // is cached too. Then Bob logs into A. With token broadcast, B's cookie is
    // now Bob's — so B's cached "alice" must not be served for its staleTime.
    queryClient.setQueryData(['clusterMe', 'cluster-a'], { name: 'alice' });
    queryClient.setQueryData(['clusterMe', 'cluster-b'], { name: 'alice' });
    // An unrelated cache entry must be left alone.
    queryClient.setQueryData(['auth', 'cluster-b'], { ok: true });

    await invalidateClusterUserInfo();

    expect(queryClient.getQueryState(['clusterMe', 'cluster-a'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['clusterMe', 'cluster-b'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['auth', 'cluster-b'])?.isInvalidated).toBe(false);
  });
});

describe('exec auth error gating', () => {
  afterEach(() => {
    clearExecAuthNotification();
    window.history.pushState({}, '', '/');
    vi.useRealTimers();
    queryClient.clear();
  });

  it('stops shouldRetryQuery immediately when isExecAuthError is set', () => {
    expect(shouldRetryQuery(0, { status: 500, isExecAuthError: true })).toBe(false);
    expect(shouldRetryQuery(0, { status: 401, isExecAuthError: true })).toBe(false);
  });

  it('invalidates only the affected cluster auth query with cooldown on non-auth routes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:10.000Z'));

    const client = new QueryClient();
    registerIdentityQueryClient(client);
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    window.history.pushState({}, '', '/c/exec-cluster/pods');
    notifyExecAuthError('exec-cluster');
    notifyExecAuthError('exec-cluster');
    notifyExecAuthError('other-cluster');

    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenNthCalledWith(1, {
      queryKey: ['auth', 'exec-cluster'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenNthCalledWith(2, {
      queryKey: ['auth', 'other-cluster'],
      exact: true,
    });

    vi.advanceTimersByTime(3500);
    notifyExecAuthError('exec-cluster');
    expect(invalidateSpy).toHaveBeenCalledTimes(3);

    clearExecAuthNotification('exec-cluster');
    notifyExecAuthError('exec-cluster');
    expect(invalidateSpy).toHaveBeenCalledTimes(4);
  });

  it.each(['/', '/c/exec-cluster/login', '/c/exec-cluster/token', '/c/exec-cluster/auth'])(
    'skips invalidating auth query on %s',
    path => {
      const client = new QueryClient();
      registerIdentityQueryClient(client);
      const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

      window.history.pushState({}, '', path);
      notifyExecAuthError('exec-cluster');

      expect(invalidateSpy).not.toHaveBeenCalled();
    }
  );
});
