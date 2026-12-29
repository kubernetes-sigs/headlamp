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

import { IDBFactory } from 'fake-indexeddb';
import jsyaml from 'js-yaml';

import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import * as statelessFunctions from '../stateless';
import { deleteClusterKubeconfig } from '../stateless/deleteClusterKubeconfig';
import {
  getBackstageToken,
  getTrustedBackstageOrigins,
  isTrustedBackstageOrigin,
  setRuntimeBackstageOrigins,
  setupBackstageMessageReceiver,
} from './backstageMessageReceiver';
import { decodeBase64, encodeBase64 } from './base64';

rstest.mock('./isBackstage', () => ({
  isBackstage: () => true,
}));

const TRUSTED_ORIGIN = 'https://backstage.example.com';
const UNTRUSTED_ORIGIN = 'https://evil.example.com';

function dispatchMessage(data: unknown, origin: string) {
  window.dispatchEvent(new MessageEvent('message', { data, origin }));
}

describe('getTrustedBackstageOrigins / isTrustedBackstageOrigin', () => {
  afterEach(() => {
    setRuntimeBackstageOrigins(undefined);
    testRunner.unstubAllEnvs();
  });

  it('trusts runtime origins configured via /config even when REACT_APP_BACKSTAGE_ORIGIN is unset', () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', '');
    setRuntimeBackstageOrigins(`${TRUSTED_ORIGIN}/app/, https://other-backstage.example.com`);

    expect(getTrustedBackstageOrigins()).toEqual([
      TRUSTED_ORIGIN,
      'https://other-backstage.example.com',
    ]);
    expect(isTrustedBackstageOrigin(TRUSTED_ORIGIN)).toBe(true);
    expect(isTrustedBackstageOrigin(UNTRUSTED_ORIGIN)).toBe(false);
  });

  it('trusts no origin when REACT_APP_BACKSTAGE_ORIGIN is unset', () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', '');

    expect(getTrustedBackstageOrigins()).toEqual([]);
    expect(isTrustedBackstageOrigin(TRUSTED_ORIGIN)).toBe(false);
  });

  it('trusts a single configured origin', () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', TRUSTED_ORIGIN);

    expect(getTrustedBackstageOrigins()).toEqual([TRUSTED_ORIGIN]);
    expect(isTrustedBackstageOrigin(TRUSTED_ORIGIN)).toBe(true);
    expect(isTrustedBackstageOrigin(UNTRUSTED_ORIGIN)).toBe(false);
  });

  it('trusts a comma-separated list of origins, trimming whitespace', () => {
    testRunner.stubEnv(
      'REACT_APP_BACKSTAGE_ORIGIN',
      ` ${TRUSTED_ORIGIN} , https://other-backstage.example.com `
    );

    expect(getTrustedBackstageOrigins()).toEqual([
      TRUSTED_ORIGIN,
      'https://other-backstage.example.com',
    ]);
    expect(isTrustedBackstageOrigin('https://other-backstage.example.com')).toBe(true);
  });

  it('normalizes trailing slashes and paths and drops invalid or non-http(s) entries', () => {
    testRunner.stubEnv(
      'REACT_APP_BACKSTAGE_ORIGIN',
      `${TRUSTED_ORIGIN}/app/, not-a-url, javascript:alert(1), https://other-backstage.example.com/`
    );

    expect(getTrustedBackstageOrigins()).toEqual([
      TRUSTED_ORIGIN,
      'https://other-backstage.example.com',
    ]);
    expect(isTrustedBackstageOrigin('null')).toBe(false);
    expect(isTrustedBackstageOrigin('')).toBe(false);
  });
});

describe('setupBackstageMessageReceiver', () => {
  let cleanup: () => void;

  beforeEach(() => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', TRUSTED_ORIGIN);
    testRunner.useFakeTimers();
    testRunner.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    cleanup = setupBackstageMessageReceiver();
  });

  afterEach(() => {
    cleanup();
    testRunner.useRealTimers();
    testRunner.restoreAllMocks();
    testRunner.unstubAllEnvs();
    localStorage.clear();
  });

  it('accepts a BACKSTAGE_AUTH_TOKEN message from the trusted origin', async () => {
    dispatchMessage(
      { type: 'BACKSTAGE_AUTH_TOKEN', payload: { token: 'trusted-token' } },
      TRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBe('trusted-token');
  });

  it('ignores a message from an untrusted origin and does not store its token', async () => {
    dispatchMessage(
      { type: 'BACKSTAGE_AUTH_TOKEN', payload: { token: 'malicious-token' } },
      UNTRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('sends the acknowledgement only to the validated trusted origin', async () => {
    dispatchMessage(
      { type: 'BACKSTAGE_AUTH_TOKEN', payload: { token: 'trusted-token' } },
      TRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(window.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'BACKSTAGE_AUTH_TOKEN_ACK' },
      TRUSTED_ORIGIN
    );
  });

  it('stores the kubeconfig and acknowledges a BACKSTAGE_KUBECONFIG message from the trusted origin', async () => {
    const findAndReplaceKubeconfig = rs
      .spyOn(statelessFunctions, 'findAndReplaceKubeconfig')
      .mockResolvedValue(undefined as any);

    const kubeconfig = {
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'test-context',
      contexts: [{ name: 'test-context', context: { cluster: 'test-cluster', user: 'test-user' } }],
      clusters: [{ name: 'test-cluster', cluster: {} }],
      users: [{ name: 'test-user', user: {} }],
    };
    const kubeconfigBase64 = encodeBase64(jsyaml.dump(kubeconfig));

    dispatchMessage(
      { type: 'BACKSTAGE_KUBECONFIG', payload: { kubeconfig: kubeconfigBase64 } },
      TRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(findAndReplaceKubeconfig).toHaveBeenCalledWith('test-context', expect.any(String), true);
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'BACKSTAGE_KUBECONFIG_ACK' },
      TRUSTED_ORIGIN
    );
  });

  it('ignores a BACKSTAGE_KUBECONFIG message from an untrusted origin', async () => {
    const findAndReplaceKubeconfig = rs
      .spyOn(statelessFunctions, 'findAndReplaceKubeconfig')
      .mockResolvedValue(undefined as any);

    dispatchMessage(
      { type: 'BACKSTAGE_KUBECONFIG', payload: { kubeconfig: 'irrelevant' } },
      UNTRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(findAndReplaceKubeconfig).not.toHaveBeenCalled();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a null event.data from the trusted origin', async () => {
    dispatchMessage(null, TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a primitive event.data from the trusted origin', async () => {
    dispatchMessage('not-an-object', TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a message with a null payload field', async () => {
    dispatchMessage({ type: 'BACKSTAGE_AUTH_TOKEN', payload: null }, TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a message with a primitive payload field', async () => {
    dispatchMessage({ type: 'BACKSTAGE_AUTH_TOKEN', payload: 'trusted-token' }, TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a message with an unknown type', async () => {
    dispatchMessage(
      { type: 'BACKSTAGE_UNKNOWN_TYPE', payload: { token: 'trusted-token' } },
      TRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a BACKSTAGE_AUTH_TOKEN message with no token', async () => {
    dispatchMessage({ type: 'BACKSTAGE_AUTH_TOKEN', payload: {} }, TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a BACKSTAGE_AUTH_TOKEN message with a non-string token', async () => {
    dispatchMessage({ type: 'BACKSTAGE_AUTH_TOKEN', payload: { token: 12345 } }, TRUSTED_ORIGIN);
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBeNull();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a BACKSTAGE_KUBECONFIG message with a non-string kubeconfig', async () => {
    const findAndReplaceKubeconfig = rs
      .spyOn(statelessFunctions, 'findAndReplaceKubeconfig')
      .mockResolvedValue(undefined as any);

    dispatchMessage(
      { type: 'BACKSTAGE_KUBECONFIG', payload: { kubeconfig: 12345 } },
      TRUSTED_ORIGIN
    );
    await testRunner.runAllTimersAsync();

    expect(findAndReplaceKubeconfig).not.toHaveBeenCalled();
    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });
});

describe('Backstage kubeconfig storage', () => {
  let cleanup: () => void;

  beforeEach(() => {
    testRunner.stubGlobal('indexedDB', new IDBFactory());
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', TRUSTED_ORIGIN);
    testRunner.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    cleanup = setupBackstageMessageReceiver();
  });

  afterEach(() => {
    cleanup();
    testRunner.restoreAllMocks();
    testRunner.unstubAllGlobals();
    testRunner.unstubAllEnvs();
  });

  const document = (names: string[], token: string) =>
    encodeBase64(
      jsyaml.dump({
        apiVersion: 'v1',
        kind: 'Config',
        'current-context': names[0],
        contexts: names.map(name => ({ name, context: { cluster: name, user: name } })),
        clusters: names.map(name => ({ name, cluster: { server: `https://${name}.example` } })),
        users: names.map(name => ({ name, user: { token: `${token}-${name}` } })),
      })
    );
  const inventory = async () =>
    (await statelessFunctions.getStatelessClusterKubeConfigs()).map(
      kubeconfig => jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject
    );
  const contexts = (configs: KubeconfigObject[]) =>
    configs.flatMap(config =>
      config.contexts.map(context => [context.name, config.users[0].user.token])
    );

  it('refreshes two contexts from a shared document without leaving the old context after removal', async () => {
    await statelessFunctions.storeStatelessClusterKubeconfig(document(['a', 'b'], 'old'));
    dispatchMessage(
      { type: 'BACKSTAGE_KUBECONFIG', payload: { kubeconfig: document(['a', 'b'], 'updated') } },
      TRUSTED_ORIGIN
    );

    await testRunner.waitFor(async () => {
      expect(contexts(await inventory())).toEqual(
        expect.arrayContaining([
          ['a', 'updated-a'],
          ['b', 'updated-b'],
        ])
      );
    });
    expect(await inventory()).toHaveLength(2);
    await deleteClusterKubeconfig('b');
    expect(contexts(await inventory())).toEqual([['a', 'updated-a']]);
    await testRunner.waitFor(
      () =>
        expect(window.parent.postMessage).toHaveBeenCalledWith(
          { type: 'BACKSTAGE_KUBECONFIG_ACK' },
          TRUSTED_ORIGIN
        ),
      { timeout: 3000 }
    );
  });

  it('adds a replacement when the exact context is genuinely missing from a changed document', async () => {
    const original = document(['a', 'b'], 'old');
    const replacement = document(['b'], 'updated');
    await statelessFunctions.storeStatelessClusterKubeconfig(original);
    await deleteClusterKubeconfig('b');
    const remaining = await statelessFunctions.getStatelessClusterKubeConfigs();
    expect(contexts(await inventory())).toEqual([['a', 'old-a']]);

    await expect(
      deleteClusterKubeconfig(
        'b',
        undefined,
        true,
        original,
        { raw: 'b', effective: 'b' },
        {
          kubeconfig: replacement,
          assertActive: () => {},
        }
      )
    ).resolves.toBeNull();
    await expect(statelessFunctions.getStatelessClusterKubeConfigs()).resolves.toEqual([
      ...remaining,
      replacement,
    ]);
  });
});
