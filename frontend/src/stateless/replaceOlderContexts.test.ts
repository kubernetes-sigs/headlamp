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

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import * as jsyaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from '../helpers/base64';
import { setToken } from '../lib/auth';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import {
  findAndReplaceKubeconfig,
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from './index';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';

vi.mock('../lib/auth', () => ({ setToken: vi.fn() }));

beforeEach(() => {
  vi.mocked(setToken).mockReset();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface Entry {
  name: string;
  token: string;
  server?: string;
  info?: Record<string, unknown>;
}

function document(...entries: Entry[]) {
  return encodeBase64(
    jsyaml.dump({
      contexts: entries.map(({ name, info }) => ({
        name,
        context: {
          cluster: name,
          user: name,
          ...(info ? { extensions: [{ name: 'headlamp_info', extension: info }] } : {}),
        },
      })),
      clusters: entries.map(({ name, server = 'https://old.example.com' }) => ({
        name,
        cluster: { server },
      })),
      users: entries.map(({ name, token }) => ({ name, user: { token } })),
    })
  );
}

/** Adds rows as earlier versions did, without replacing anything. */
async function addRows(...kubeconfigs: string[]) {
  const opening = indexedDB.open('kubeconfigs', 1);
  await new Promise<void>((resolve, reject) => {
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('kubeconfigStore', { keyPath: 'id', autoIncrement: true });
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const transaction = opening.result.transaction('kubeconfigStore', 'readwrite');
      kubeconfigs.forEach(kubeconfig =>
        transaction.objectStore('kubeconfigStore').add({ kubeconfig })
      );
      transaction.oncomplete = () => {
        opening.result.close();
        resolve();
      };
    };
  });
}

async function storedContexts() {
  const stored = await getStatelessClusterKubeConfigs();
  return stored.flatMap(value => {
    const kubeconfig = jsyaml.load(decodeBase64(value)) as KubeconfigObject;
    return kubeconfig.contexts.map(context => ({
      name: context.name,
      token: (kubeconfig.users?.find(user => user.name === context.context.user)?.user as any)
        ?.token,
      info: context.context.extensions?.find(extension => extension.name === 'headlamp_info')
        ?.extension,
    }));
  });
}

describe('storing a kubeconfig for a context that is already stored', () => {
  it('replaces the older copy, so the new one is used', async () => {
    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'OLD' }));
    const updated = document({ name: 'prod', token: 'NEW', server: 'https://new.example.com' });

    await storeStatelessClusterKubeconfig(updated);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([updated]);
    await expect(findKubeconfigByClusterName('prod')).resolves.toBe(updated);
  });

  it('keeps the other contexts of the older kubeconfig', async () => {
    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'OLD' }, { name: 'dev', token: 'DEV' })
    );

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    await expect(storedContexts()).resolves.toEqual([
      { name: 'dev', token: 'DEV', info: undefined },
      { name: 'prod', token: 'NEW', info: undefined },
    ]);
    const [older] = await getStatelessClusterKubeConfigs();
    const parsed = jsyaml.load(decodeBase64(older)) as KubeconfigObject;
    expect(parsed.clusters.map(cluster => cluster.name)).toEqual(['dev']);
    expect(parsed.users?.map(user => user.name)).toEqual(['dev']);
  });

  it('removes every copy left by earlier versions', async () => {
    await addRows(
      document({ name: 'prod', token: 'FIRST' }),
      document({ name: 'prod', token: 'SECOND' })
    );

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'NEW', info: undefined },
    ]);
  });

  it('keeps the custom name and tags of a renamed cluster on the same server', async () => {
    await storeStatelessClusterKubeconfig(
      document({
        name: 'prod',
        token: 'OLD',
        info: { customName: 'Production', tags: { env: 'prod' } },
      })
    );

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    await expect(storedContexts()).resolves.toEqual([
      {
        name: 'prod',
        token: 'NEW',
        info: { customName: 'Production', tags: { env: 'prod' } },
      },
    ]);
  });

  it('prefers the settings of the new kubeconfig over the kept ones', async () => {
    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'OLD', info: { customName: 'Old', tags: { env: 'old' } } })
    );

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'NEW', info: { customName: 'New' } })
    );

    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'NEW', info: { customName: 'New', tags: { env: 'old' } } },
    ]);
  });

  it('leaves a renamed cluster alone when the name arrives for another server', async () => {
    const renamed = document({ name: 'prod', token: 'OLD', info: { customName: 'Production' } });
    await storeStatelessClusterKubeconfig(renamed);
    const other = document({ name: 'prod', token: 'NEW', server: 'https://other.example.com' });

    await storeStatelessClusterKubeconfig(other);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([renamed, other]);
  });

  it.each(['not a url', 'localhost:6443', 'https://'])(
    'keeps the working copy when the new server is %s',
    async server => {
      const working = document({ name: 'prod', token: 'OLD' });
      await storeStatelessClusterKubeconfig(working);
      const broken = document({ name: 'prod', token: 'NEW', server });

      await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
        'already listed as: prod'
      );

      await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
    }
  );

  it('drops a kept name that another incoming context is listed under', async () => {
    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'OLD', info: { customName: 'prod-east', tags: { a: 'b' } } })
    );

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'NEW' }, { name: 'prod-east', token: 'EAST' })
    );

    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'NEW', info: { tags: { a: 'b' } } },
      { name: 'prod-east', token: 'EAST', info: undefined },
    ]);
  });

  it('refuses a new context that has no server', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({ contexts: [{ name: 'prod', context: { cluster: 'missing' } }] })
    );

    await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('refuses a new context that has a broken API proxy', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({
        contexts: [{ name: 'prod', context: { cluster: 'c', user: 'u' } }],
        clusters: [{ name: 'c', cluster: { server: 'https://old.example.com' } }],
        users: [{ name: 'u', user: { 'auth-provider': { config: { 'api-proxy': 'proxy' } } } }],
      })
    );

    await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('refuses an API proxy with no host after "//"', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const user = { 'auth-provider': { config: { 'api-proxy': 'https:proxy.example.com' } } };
    const broken = encodeBase64(
      jsyaml.dump({
        contexts: [{ name: 'prod', context: { cluster: 'c', user: 'u' } }],
        clusters: [{ name: 'c', cluster: { server: 'https://old.example.com' } }],
        users: [{ name: 'u', user }],
      })
    );

    await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('leaves rows it cannot read, and stores a kubeconfig it cannot read', async () => {
    const unreadable = btoa('contexts: [invalid yaml');
    await storeStatelessClusterKubeconfig(unreadable);
    const stored = document({ name: 'prod', token: 'NEW' });

    await storeStatelessClusterKubeconfig(stored);
    await storeStatelessClusterKubeconfig('not base64!');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([
      unreadable,
      stored,
      'not base64!',
    ]);
  });

  it('replaces a copy whose extensions and clusters are not lists', async () => {
    await storeStatelessClusterKubeconfig(
      encodeBase64(
        jsyaml.dump({
          contexts: [{ name: 'prod', context: { cluster: 'prod', extensions: {} } }],
          clusters: {},
          users: {},
        })
      )
    );
    const updated = document({ name: 'prod', token: 'NEW' });

    await storeStatelessClusterKubeconfig(updated);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([updated]);
  });

  it('refuses a kubeconfig whose clusters are not a list', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({ contexts: [{ name: 'prod', context: { cluster: 'prod' } }], clusters: {} })
    );

    await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('replaces a copy stored beside unusable contexts', async () => {
    await storeStatelessClusterKubeconfig(
      encodeBase64(
        jsyaml.dump({
          contexts: [
            null,
            { context: {} },
            { name: 'prod', context: { cluster: 'prod', user: 'prod' } },
          ],
          clusters: [null, { name: 'prod', cluster: { server: 'https://old.example.com' } }],
          users: [{ name: 'prod', user: { token: 'OLD' } }],
        })
      )
    );

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    const [older, newer] = await getStatelessClusterKubeConfigs();
    const parsed = jsyaml.load(decodeBase64(older)) as KubeconfigObject;
    expect(parsed.contexts).toEqual([null, { context: {} }]);
    expect(newer).toBe(document({ name: 'prod', token: 'NEW' }));
  });

  it('keeps the older copy when the new one cannot be written', async () => {
    const older = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(older);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });

    await expect(
      storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }))
    ).rejects.toThrow('quota exceeded');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([older]);
  });
});

describe('deleting a context with several stored copies', () => {
  it('removes every copy', async () => {
    await addRows(
      document({ name: 'prod', token: 'FIRST' }, { name: 'dev', token: 'DEV' }),
      btoa('contexts: [invalid yaml'),
      document({ name: 'prod', token: 'SECOND' })
    );

    await deleteClusterKubeconfig('prod');

    await expect(findKubeconfigByClusterName('dev')).resolves.not.toBeNull();
    const stored = await getStatelessClusterKubeConfigs();
    expect(stored).toHaveLength(2);
    expect(stored).toContain(btoa('contexts: [invalid yaml'));
  });

  it('keeps a context of the same name that is listed under another name', async () => {
    const renamed = document({ name: 'prod', token: 'ONE', info: { customName: 'Production' } });
    await addRows(document({ name: 'prod', token: 'TWO' }), renamed);

    await deleteClusterKubeconfig('prod');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([renamed]);
  });
});

describe('a renamed cluster and another server under its original name', () => {
  const serverA = 'https://a.example.com';
  const serverB = 'https://b.example.com';
  const info = { customName: 'Production' };
  const renamed = document({ name: 'prod', token: 'A', server: serverA, info });
  const other = document({ name: 'prod', token: 'B', server: serverB });

  beforeEach(() => addRows(renamed, other));

  it('looks each one up by the name it is listed under', async () => {
    await expect(findKubeconfigByClusterName('prod')).resolves.toBe(other);
    await expect(findKubeconfigByClusterName('Production')).resolves.toBe(renamed);
  });

  it.each([
    ['prod', 'Production'],
    ['Production', 'prod'],
  ])('deletes only %s', async (deleted, kept) => {
    await deleteClusterKubeconfig(deleted);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([
      kept === 'prod' ? other : renamed,
    ]);
  });

  it('renames only the one listed under the name', async () => {
    await updateStatelessClusterKubeconfig('', 'Staging', 'prod');

    const [first, second] = await getStatelessClusterKubeConfigs();
    expect(first).toBe(renamed);
    await expect(findKubeconfigByClusterName('Staging')).resolves.toBe(second);
  });

  it('keeps the other server when the renamed cluster is set again', async () => {
    const stored = await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'A2', server: serverA })
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([other, stored]);
    await expect(findKubeconfigByClusterName('Production')).resolves.toBe(stored);
    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'B', info: undefined },
      { name: 'prod', token: 'A2', info },
    ]);
  });

  it('replaces both when the new kubeconfig resets the name to the context name', async () => {
    const info = { customName: '' };

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'A2', server: serverA, info })
    );

    await expect(storedContexts()).resolves.toEqual([{ name: 'prod', token: 'A2', info }]);
  });

  it('replaces both when the new kubeconfig takes the name of one on the other server', async () => {
    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'A2', server: serverA, info: { customName: 'prod' } })
    );

    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'A2', info: { customName: 'prod' } },
    ]);
  });
});

describe('other stored copies', () => {
  it('deletes every context listed under the name, whatever its original name', async () => {
    await addRows(
      document({ name: 'first', token: '1', info: { customName: 'Shared' } }),
      document({ name: 'second', token: '2', info: { customName: 'Shared' } })
    );

    await deleteClusterKubeconfig('Shared');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([]);
  });

  it('keeps the working copy when the new one names a user it does not have', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const incomplete = encodeBase64(
      jsyaml.dump({
        contexts: [{ name: 'prod', context: { cluster: 'prod', user: 'missing' } }],
        clusters: [{ name: 'prod', cluster: { server: 'https://old.example.com' } }],
        users: [],
      })
    );

    await expect(storeStatelessClusterKubeconfig(incomplete)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it.each([
    ['a server that is not text', { cluster: 'prod', user: 'prod' }, ['https://old.example.com']],
    ['a user that is false', { cluster: 'prod', user: false }, 'https://old.example.com'],
    ['a user that is a number', { cluster: 'prod', user: 0 }, 'https://old.example.com'],
  ])('does not let a context with %s replace a working one', async (_case, context, server) => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({
        contexts: [{ name: 'prod', context }],
        clusters: [{ name: 'prod', cluster: { server } }],
        users: [{ name: 'prod', user: { token: 'NEW' } }],
      })
    );

    await expect(storeStatelessClusterKubeconfig(broken)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('stores an unusable context again when no working one has its name', async () => {
    const unusable = document({ name: 'prod', token: 'A', server: 'not a url' });
    await storeStatelessClusterKubeconfig(unusable);

    await storeStatelessClusterKubeconfig(unusable);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([unusable, unusable]);
  });

  it('finds the replacement behind a row that cannot be read', async () => {
    await addRows(document({ name: 'prod', token: 'OLD' }), btoa('contexts: [invalid yaml'));
    const updated = document({ name: 'prod', token: 'NEW' });

    await storeStatelessClusterKubeconfig(updated);

    await expect(findKubeconfigByClusterName('prod')).resolves.toBe(updated);
  });

  it('drops a removed user even if a cluster that stays has its name', async () => {
    await addRows(
      encodeBase64(
        jsyaml.dump({
          contexts: [
            { name: 'prod', context: { cluster: 'prod', user: 'shared' } },
            { name: 'dev', context: { cluster: 'shared', user: 'dev' } },
          ],
          clusters: [
            { name: 'prod', cluster: { server: 'https://old.example.com' } },
            { name: 'shared', cluster: { server: 'https://dev.example.com' } },
          ],
          users: [
            { name: 'shared', user: { token: 'PROD' } },
            { name: 'dev', user: { token: 'DEV' } },
          ],
        })
      )
    );

    await deleteClusterKubeconfig('prod');

    const [stored] = await getStatelessClusterKubeConfigs();
    const parsed = jsyaml.load(decodeBase64(stored)) as KubeconfigObject;
    expect(parsed.users?.map(user => user.name)).toEqual(['dev']);
    expect(parsed.clusters.map(cluster => cluster.name)).toEqual(['shared']);
  });
});

describe('the names clusters are listed under', () => {
  const other = 'https://other.example.com';

  it('refuses a name that a stored cluster is listed under, with nothing checked before', async () => {
    const stored = document({ name: 'team--prod', token: 'A' });
    await addRows(stored);

    // The backend lists "team/prod" as "team--prod" too.
    await expect(
      storeStatelessClusterKubeconfig(document({ name: 'team/prod', token: 'B', server: other }))
    ).rejects.toThrow('already listed as: team--prod');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([stored]);
  });

  it('refuses a kubeconfig that lists two clusters under one name', async () => {
    const info = { customName: 'Shared' };

    await expect(
      storeStatelessClusterKubeconfig(
        document({ name: 'first', token: 'A', info }, { name: 'second', token: 'B', info })
      )
    ).rejects.toThrow('lists more than one cluster as: Shared');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([]);
  });

  it('refuses a kubeconfig whose names are the same once listed', async () => {
    await expect(
      storeStatelessClusterKubeconfig(
        document({ name: 'team/prod', token: 'A' }, { name: 'team--prod', token: 'B' })
      )
    ).rejects.toThrow('lists more than one cluster as: team--prod');
  });

  it('refuses a custom name that is not text', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const numeric = document({ name: 'prod', token: 'NEW', info: { customName: 5 } });

    await expect(storeStatelessClusterKubeconfig(numeric)).rejects.toThrow(
      'already listed as: prod'
    );

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working]);
  });

  it('finds a context by the name the backend lists it under', async () => {
    const stored = document({ name: 'team/prod', token: 'A' });
    await addRows(stored);

    await expect(findKubeconfigByClusterName('team--prod')).resolves.toBe(stored);
  });

  it('finds a renamed context by its original name behind an entry that is not a context', async () => {
    const stored = encodeBase64(
      jsyaml.dump({
        contexts: [
          null,
          { name: 'prod', context: null },
          {
            name: 'prod',
            context: {
              cluster: 'prod',
              user: 'prod',
              extensions: [
                null,
                { name: 'headlamp_info', extension: { customName: 'Production' } },
              ],
            },
          },
        ],
        clusters: [{ name: 'prod', cluster: { server: 'https://old.example.com' } }],
        users: [{ name: 'prod', user: { token: 'A' } }],
      })
    );
    await addRows(stored);

    await expect(findKubeconfigByClusterName('prod')).resolves.toBe(stored);
  });
});

describe('stored copies that are not valid', () => {
  it('keeps the settings of a copy but not a custom name that is not text', async () => {
    await addRows(
      document({ name: 'prod', token: 'OLD', info: { customName: 5, tags: { env: 'prod' } } })
    );

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    // The backend rejects a custom name that is not text, so it must not reach the new copy.
    await expect(storedContexts()).resolves.toEqual([
      { name: 'prod', token: 'NEW', info: { tags: { env: 'prod' } } },
    ]);
  });

  it('does not let a context whose name is not text block a save', async () => {
    await addRows(
      encodeBase64(
        jsyaml.dump({
          contexts: [
            { name: 5, context: { cluster: 'x' } },
            { name: 'kept', context: { cluster: 'x' } },
          ],
          clusters: [{ name: 'x', cluster: { server: 'https://old.example.com' } }],
        })
      )
    );

    await expect(
      storeStatelessClusterKubeconfig(document({ name: 'other', token: 'A' }))
    ).resolves.toBeTruthy();
  });

  it('refuses a name that an incomplete context is listed under too', async () => {
    const info = { customName: 'Shared' };

    // The backend selects the first context of a name, even if it cannot be used.
    await expect(
      storeStatelessClusterKubeconfig(
        document(
          { name: 'broken', token: 'A', server: 'ftp://broken.example.com', info },
          { name: 'working', token: 'B', info }
        )
      )
    ).rejects.toThrow('lists more than one cluster as: Shared');
  });
});

describe('logins of a server that is replaced', () => {
  it('are cleared for a replacement another tab made after the caller looked', async () => {
    await addRows(document({ name: 'prod', token: 'OLD' }));

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'NEW', server: 'https://new.example.com' })
    );

    expect(setToken).toHaveBeenCalledWith('prod', null);
  });

  it('are not cleared again once the caller has', async () => {
    await addRows(document({ name: 'prod', token: 'OLD' }));

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'NEW', server: 'https://new.example.com' }),
      ['prod']
    );

    expect(setToken).not.toHaveBeenCalled();
  });

  it('are cleared for a name that no cluster is listed under any more', async () => {
    await addRows(document({ name: 'prod', token: 'OLD', info: { customName: 'Production' } }));

    await storeStatelessClusterKubeconfig(
      document({ name: 'prod', token: 'NEW', info: { customName: 'Live' } })
    );

    expect(setToken).toHaveBeenCalledWith('Production', null);
  });

  it('are cleared for a replaced cluster that comes back under another name', async () => {
    await addRows(document({ name: 'prod', token: 'OLD' }));

    await findAndReplaceKubeconfig('prod', document({ name: 'production', token: 'NEW' }));

    expect(setToken).toHaveBeenCalledWith('prod', null);
  });

  it('are kept when the server stays', async () => {
    await addRows(document({ name: 'prod', token: 'OLD' }));

    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'NEW' }));

    expect(setToken).not.toHaveBeenCalled();
  });
});

describe('finding and replacing a kubeconfig', () => {
  it('replaces the stored cluster in one step', async () => {
    await storeStatelessClusterKubeconfig(document({ name: 'prod', token: 'OLD' }));
    const updated = document({ name: 'prod', token: 'NEW' });

    await findAndReplaceKubeconfig('prod', updated);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([updated]);
  });

  it('keeps the stored cluster when the new kubeconfig is refused', async () => {
    const stored = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(stored);
    const info = { customName: 'Shared' };

    await expect(
      findAndReplaceKubeconfig(
        'prod',
        document({ name: 'first', token: 'A', info }, { name: 'second', token: 'B', info })
      )
    ).rejects.toThrow('lists more than one cluster as: Shared');

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([stored]);
  });

  it('does not store a cluster that is not found unless it is created', async () => {
    await expect(
      findAndReplaceKubeconfig('prod', document({ name: 'prod', token: 'A' }))
    ).rejects.toThrow('No existing kubeconfig found for cluster prod and create is false');
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([]);

    await findAndReplaceKubeconfig('prod', document({ name: 'prod', token: 'A' }), true);
    await expect(storedContexts()).resolves.toHaveLength(1);
  });
});
