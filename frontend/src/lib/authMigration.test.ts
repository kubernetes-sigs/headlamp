/*
 * Copyright 2026 The Kubernetes Authors.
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { addBackstageAuthHeaders } from '../helpers/addBackstageAuthHeaders';
import { invalidateClusterAuthMigration, migrateClusterAuthCookie } from './authMigration';

vi.mock('../helpers/addBackstageAuthHeaders', () => ({
  addBackstageAuthHeaders: vi.fn((headers: Record<string, string>) => ({
    ...headers,
    'X-Backstage-Token': 'backstage-token',
  })),
}));

describe('migrateClusterAuthCookie', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('visits the legacy slash path before encoded cluster requests', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('team/cluster');

    expect(addBackstageAuthHeaders).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/team/cluster/migrate-auth'),
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({ 'X-Backstage-Token': 'backstage-token' }),
      })
    );
  });

  it('preserves an already-established canonical session', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('team/new-session');
    await migrateClusterAuthCookie('team/new-session');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/team%2Fnew-session/has-auth-cookie'),
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ 'X-Backstage-Token': 'backstage-token' }),
      })
    );
  });

  it('invalidates a completed canonical check when authentication changes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('cache/cluster');
    await migrateClusterAuthCookie('cache/cluster');
    invalidateClusterAuthMigration('cache/cluster');
    await migrateClusterAuthCookie('cache/cluster');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not start migration when authentication changes during the cookie check', async () => {
    let finishCheck!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          finishCheck = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const migration = migrateClusterAuthCookie('racy/check');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    invalidateClusterAuthMigration('racy/check');
    finishCheck({ ok: false, status: 401 } as Response);
    await migration;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight migration POST when authentication changes', async () => {
    let finishPost!: (response: Response) => void;
    let postSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockImplementationOnce((_url: string, init: RequestInit) => {
        postSignal = init.signal as AbortSignal;
        return new Promise<Response>(resolve => {
          finishPost = resolve;
        });
      });
    vi.stubGlobal('fetch', fetchMock);

    const migration = migrateClusterAuthCookie('racy/post');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    invalidateClusterAuthMigration('racy/post');
    expect(postSignal?.aborted).toBe(true);
    finishPost({ ok: true, status: 204, headers: new Headers() } as Response);
    await migration;
  });

  it('does not consult an ambiguous legacy parent for a canonical opaque session', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('prod/@@');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/prod%2F%40%40/has-auth-cookie'),
      expect.objectContaining({ credentials: 'include' })
    );
  });

  it('visits legacy paths whenever percent encoding changes the cookie scope', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('prod@eu');

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/prod@eu/migrate-auth'),
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('migrates bracket-containing legacy cookie paths', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('prod[1]');

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/prod[1]/migrate-auth'),
      expect.objectContaining({ body: JSON.stringify({ cluster: 'prod[1]' }) })
    );
  });

  it('allows requests to continue when no ambiguous legacy cookie exists', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);

    await expect(migrateClusterAuthCookie('stage/@@')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('/clusters/stage/@@/migrate-auth'),
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('skips an ambiguous parent cookie without blocking canonical authentication', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: false, status: 409 });
    vi.stubGlobal('fetch', fetchMock);

    await expect(migrateClusterAuthCookie('qa/@@')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('/clusters/qa/@@/migrate-auth'),
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('checks for newly established legacy sessions after migration settles', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 204 })
      .mockResolvedValueOnce({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('repeat/cluster');
    await migrateClusterAuthCookie('repeat/cluster');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves literal percent escapes and the original cluster identity', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('prod%2Fblue');

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/clusters/prod%2Fblue/migrate-auth'),
      expect.objectContaining({ body: JSON.stringify({ cluster: 'prod%2Fblue' }) })
    );
  });

  it.each(['.', '..', 'team/../prod', '%2E', '%2E%2E', 'team%2F..%2Fprod'])(
    'skips unsafe dot-segment path %s',
    async cluster => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await migrateClusterAuthCookie(cluster);

      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each(['team//cluster', 'team\\cluster', 'team\\\\cluster'] as const)(
    'skips unsafe legacy path %s',
    async cluster => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await migrateClusterAuthCookie(cluster);

      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('respects caller cancellation while a shared migration remains pending', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const migration = migrateClusterAuthCookie('cancel/cluster', controller.signal);
    controller.abort();

    await expect(migration).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cancels a later subscriber without cancelling the shared migration', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    void migrateClusterAuthCookie('shared/cluster');
    const controller = new AbortController();

    const subscriber = migrateClusterAuthCookie('shared/cluster', controller.signal);
    controller.abort();

    await expect(subscriber).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not migrate route-compatible clusters', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await migrateClusterAuthCookie('test');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
