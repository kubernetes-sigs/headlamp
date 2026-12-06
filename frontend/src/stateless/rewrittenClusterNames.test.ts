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

import { IDBFactory } from 'fake-indexeddb';
import * as jsyaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from '../helpers/base64';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import {
  findAndReplaceKubeconfig,
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from './index';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function document(...names: string[]) {
  return encodeBase64(
    jsyaml.dump({
      contexts: names.map(name => ({ name, context: { cluster: name, user: name } })),
      clusters: names.map(name => ({ name, cluster: {} })),
      users: names.map(name => ({ name, user: {} })),
    })
  );
}

async function storedContextNames() {
  const stored = await getStatelessClusterKubeConfigs();
  return stored.map(value =>
    (jsyaml.load(decodeBase64(value)) as KubeconfigObject).contexts.map(context => context.name)
  );
}

describe.each([
  ['a slash', 'team/prod', 'team--prod'],
  ['spaces', 'my prod cluster', 'my__prod__cluster'],
  [
    'an EKS ARN',
    'arn:aws:eks:eu-west-1:123456789012:cluster/prod',
    'arn:aws:eks:eu-west-1:123456789012:cluster--prod',
  ],
])('a context name with %s', (_, contextName, clusterName) => {
  it('is found by the cluster name the backend reports', async () => {
    const stored = document(contextName);
    await storeStatelessClusterKubeconfig(stored);

    await expect(findKubeconfigByClusterName(clusterName)).resolves.toBe(stored);
  });

  it('is deleted by the cluster name the backend reports', async () => {
    const stored = document(contextName);
    await storeStatelessClusterKubeconfig(stored);

    await expect(deleteClusterKubeconfig(clusterName)).resolves.toBe(stored);
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([]);
  });

  it('can be renamed, and is then found by its new name only', async () => {
    await storeStatelessClusterKubeconfig(document(contextName));

    await updateStatelessClusterKubeconfig('', 'renamed', clusterName);

    const [stored] = await getStatelessClusterKubeConfigs();
    await expect(findKubeconfigByClusterName('renamed')).resolves.toBe(stored);
    await expect(findKubeconfigByClusterName(clusterName)).resolves.toBeNull();
    await expect(findKubeconfigByClusterName(contextName)).resolves.toBeNull();
  });
});

describe.each([
  ['a slash', 'team/prod'],
  ['the same name', 'team--prod'],
])('a context with %s that was renamed', (_, oldName) => {
  beforeEach(async () => {
    await storeStatelessClusterKubeconfig(document(oldName));
    await updateStatelessClusterKubeconfig('', 'archive', oldName.replace('/', '--'));
    await storeStatelessClusterKubeconfig(document('team--prod'));
  });

  it('leaves its old name to the context that has it now', async () => {
    await expect(findKubeconfigByClusterName('team--prod')).resolves.toBe(document('team--prod'));
    await deleteClusterKubeconfig('team--prod');

    const stored = await getStatelessClusterKubeConfigs();
    expect(stored).toHaveLength(1);
    await expect(findKubeconfigByClusterName('archive')).resolves.toBe(stored[0]);
  });
});

it('keeps a kubeconfig that only a rewritten name matches when replacing one', async () => {
  await storeStatelessClusterKubeconfig(document('team/prod'));

  await findAndReplaceKubeconfig('team--prod', document('team--prod'), true);

  await expect(storedContextNames()).resolves.toEqual([['team/prod'], ['team--prod']]);
});

it('replaces a renamed kubeconfig by the name written in it', async () => {
  await storeStatelessClusterKubeconfig(document('prod'));
  await updateStatelessClusterKubeconfig('', 'archive', 'prod');

  await findAndReplaceKubeconfig('prod', document('prod'), true);

  await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([document('prod')]);
});

describe('a stored name and a rewritten name that are the same', () => {
  // The rewritten match is stored first, so returning the first match of any kind would pick it.
  beforeEach(async () => {
    await storeStatelessClusterKubeconfig(document('team/prod'));
    await storeStatelessClusterKubeconfig(document('team--prod'));
  });

  it('looks up the stored name', async () => {
    await expect(findKubeconfigByClusterName('team--prod')).resolves.toBe(document('team--prod'));
  });

  it('deletes the stored name', async () => {
    await deleteClusterKubeconfig('team--prod');

    await expect(storedContextNames()).resolves.toEqual([['team/prod']]);
  });

  it('renames the stored name', async () => {
    await updateStatelessClusterKubeconfig('', 'renamed', 'team--prod');

    const [untouched] = await getStatelessClusterKubeConfigs();
    expect(untouched).toBe(document('team/prod'));
  });
});

it('keeps the other contexts when deleting by a rewritten name', async () => {
  await storeStatelessClusterKubeconfig(document('team/prod', 'team/dev'));

  await deleteClusterKubeconfig('team--prod');

  await expect(storedContextNames()).resolves.toEqual([['team/dev']]);
});

it('skips stored contexts that have no usable name', async () => {
  const unnamed = encodeBase64(
    jsyaml.dump({ contexts: [{ context: {} }, { name: 1234, context: {} }] })
  );
  await storeStatelessClusterKubeconfig(unnamed);
  const stored = document('team/prod');
  await storeStatelessClusterKubeconfig(stored);

  await expect(findKubeconfigByClusterName('team--prod')).resolves.toBe(stored);
  await expect(findKubeconfigByClusterName('missing')).resolves.toBeNull();
});

it.each([
  ['are not a list', {}],
  ['have no payload', [{ name: 'headlamp_info' }]],
  ['hold an empty entry', [null]],
])('finds and deletes a context whose extensions %s', async (_, extensions) => {
  const stored = encodeBase64(
    jsyaml.dump({ contexts: [{ name: 'prod', context: { extensions } }] })
  );
  await storeStatelessClusterKubeconfig(stored);

  await expect(findKubeconfigByClusterName('prod')).resolves.toBe(stored);
  await expect(deleteClusterKubeconfig('prod')).resolves.toBe(stored);
});

it('does not match a name that only differs in other characters', async () => {
  await storeStatelessClusterKubeconfig(document('team/prod'));

  await expect(findKubeconfigByClusterName('team__prod')).resolves.toBeNull();
  await expect(deleteClusterKubeconfig('team-prod')).resolves.toBeNull();
});
