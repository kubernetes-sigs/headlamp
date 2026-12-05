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
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import { getStatelessClusterKubeConfigs, storeStatelessClusterKubeconfig } from './index';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.spyOn(console, 'debug').mockImplementation(() => {});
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

      await storeStatelessClusterKubeconfig(broken);

      await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working, broken]);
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

  it('replaces nothing when the new context has no server', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({ contexts: [{ name: 'prod', context: { cluster: 'missing' } }] })
    );

    await storeStatelessClusterKubeconfig(broken);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working, broken]);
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

  it('stores a kubeconfig whose clusters are not a list, replacing nothing', async () => {
    const working = document({ name: 'prod', token: 'OLD' });
    await storeStatelessClusterKubeconfig(working);
    const broken = encodeBase64(
      jsyaml.dump({ contexts: [{ name: 'prod', context: { cluster: 'prod' } }], clusters: {} })
    );

    await storeStatelessClusterKubeconfig(broken);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working, broken]);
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

    await storeStatelessClusterKubeconfig(incomplete);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([working, incomplete]);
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
