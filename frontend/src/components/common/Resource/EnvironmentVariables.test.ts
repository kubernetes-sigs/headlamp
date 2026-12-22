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

import { Base64 } from 'js-base64';
import { describe, expect, it, vi } from 'vitest';
import { KubeContainer } from '../../../lib/k8s/cluster';
import { KubePod } from '../../../lib/k8s/pod';

const { MockKubeObject } = vi.hoisted(() => {
  class MockKubeObject {
    jsonData: any;
    static kind = '';
    constructor(data: any) {
      this.jsonData = data;
    }
  }
  return { MockKubeObject };
});

vi.mock('../../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));
vi.mock('../../../lib/k8s/deployment', () => ({ default: class extends MockKubeObject {} }));
vi.mock('../../../lib/k8s/replicaSet', () => ({ default: class extends MockKubeObject {} }));
vi.mock('../../../lib/k8s/statefulSet', () => ({ default: class extends MockKubeObject {} }));
vi.mock('../../../lib/k8s/daemonSet', () => ({ default: class extends MockKubeObject {} }));
vi.mock('../../../lib/k8s/job', () => ({ default: class extends MockKubeObject {} }));
vi.mock('../../../lib/k8s/pod', () => ({ default: class extends MockKubeObject {} }));

import { buildEnvironmentVariables, extractEnvVarReferences } from './Resource';

describe('buildEnvironmentVariables', () => {
  const dummyPod = {
    metadata: {
      name: 'test-pod',
      namespace: 'default',
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
  } as unknown as KubePod;

  const dummyContainer: KubeContainer = {
    name: 'test-container',
    image: 'nginx',
    imagePullPolicy: 'IfNotPresent',
  };

  it('correctly decodes secrets with multibyte UTF-8 data for secretKeyRef', () => {
    const utf8SecretValue = 'pässwörd_🚀_日本語_العربية';
    const base64Encoded = Base64.encode(utf8SecretValue);

    const container: KubeContainer = {
      ...dummyContainer,
      env: [
        {
          name: 'UTF8_SECRET_KEY',
          valueFrom: {
            secretKeyRef: {
              name: 'my-utf8-secret',
              key: 'API_KEY',
            },
          },
        },
      ],
    };

    const references = extractEnvVarReferences(container);

    const fetchedSecrets = new Map([
      [
        'my-utf8-secret',
        {
          resource: {
            metadata: { creationTimestamp: '2025-01-01T00:00:00Z' },
            data: {
              API_KEY: base64Encoded,
            },
          } as any,
          error: null,
        },
      ],
    ]);

    const fetchedConfigMaps = new Map();

    const variables = buildEnvironmentVariables(
      references,
      fetchedSecrets,
      fetchedConfigMaps,
      dummyPod,
      container,
      '2025-01-01T00:00:00Z'
    );

    expect(variables).toHaveLength(1);
    expect(variables[0]).toEqual({
      key: 'UTF8_SECRET_KEY',
      value: utf8SecretValue,
      from: expect.anything(),
      isError: false,
      isSecret: true,
      isOutOfSync: false,
    });
  });

  it('correctly decodes secrets with multibyte UTF-8 data for secretRef (envFrom)', () => {
    const utf8SecretValue1 = 'token_with_accent_éèà';
    const utf8SecretValue2 = 'emoji_secret_🔑✨';

    const container: KubeContainer = {
      ...dummyContainer,
      envFrom: [
        {
          secretRef: {
            name: 'app-secrets',
          },
          prefix: 'APP_',
        },
      ],
    };

    const references = extractEnvVarReferences(container);

    const fetchedSecrets = new Map([
      [
        'app-secrets',
        {
          resource: {
            metadata: { creationTimestamp: '2025-01-01T00:00:00Z' },
            data: {
              SECRET_ONE: Base64.encode(utf8SecretValue1),
              SECRET_TWO: Base64.encode(utf8SecretValue2),
            },
          } as any,
          error: null,
        },
      ],
    ]);

    const fetchedConfigMaps = new Map();

    const variables = buildEnvironmentVariables(
      references,
      fetchedSecrets,
      fetchedConfigMaps,
      dummyPod,
      container,
      '2025-01-01T00:00:00Z'
    );

    expect(variables).toHaveLength(2);
    expect(variables.find(v => v.key === 'APP_SECRET_ONE')?.value).toBe(utf8SecretValue1);
    expect(variables.find(v => v.key === 'APP_SECRET_TWO')?.value).toBe(utf8SecretValue2);
  });

  it('keeps env vars with an empty value, also when the API leaves the value out', () => {
    const container: KubeContainer = {
      ...dummyContainer,
      env: [
        { name: 'VISIBLE', value: 'present' },
        { name: 'EMPTY_SETTING', value: '' },
        // This is how the API returns an env var that was set to "".
        { name: 'NO_VALUE' },
      ],
    };

    const variables = buildEnvironmentVariables(
      extractEnvVarReferences(container),
      new Map(),
      new Map(),
      dummyPod,
      container,
      '2025-01-01T00:00:00Z'
    );

    expect(variables.map(v => [v.key, v.value, v.from])).toEqual([
      ['EMPTY_SETTING', '', 'manifest'],
      ['NO_VALUE', '', 'manifest'],
      ['VISIBLE', 'present', 'manifest'],
    ]);
  });

  it('lets env replace a variable of the same name from envFrom, as the kubelet does', () => {
    const container: KubeContainer = {
      ...dummyContainer,
      env: [{ name: 'LOG_LEVEL', value: 'debug' }],
      envFrom: [{ configMapRef: { name: 'app-config' } }],
    };
    const fetchedConfigMaps = new Map([
      [
        'app-config',
        {
          resource: {
            metadata: { creationTimestamp: '2025-01-01T00:00:00Z' },
            data: { LOG_LEVEL: 'info', PORT: '8080' },
          } as any,
          error: null,
        },
      ],
    ]);

    const variables = buildEnvironmentVariables(
      extractEnvVarReferences(container),
      new Map(),
      fetchedConfigMaps,
      dummyPod,
      container,
      '2025-01-01T00:00:00Z'
    );

    expect(variables.map(v => [v.key, v.value])).toEqual([
      ['LOG_LEVEL', 'debug'],
      ['PORT', '8080'],
    ]);
    expect(variables.find(v => v.key === 'LOG_LEVEL')?.from).toBe('manifest');
  });

  it.each([
    ['secretKeyRef', 'secretRef'],
    ['configMapKeyRef', 'configMapRef'],
  ] as const)(
    'keeps the envFrom value when an optional %s names a key its source lacks',
    (keyRef, sourceRef) => {
      const container: KubeContainer = {
        ...dummyContainer,
        env: ['MODE', 'EMPTY'].map(name => ({
          name,
          valueFrom: { [keyRef]: { name: 'extra', key: name, optional: true } } as any,
        })),
        envFrom: [{ [sourceRef]: { name: 'base' } } as any],
      };
      const isSecret = keyRef === 'secretKeyRef';
      const encode = (value: string) => (isSecret ? Base64.encode(value) : value);
      const source = (data: Record<string, string>) => ({
        resource: { metadata: { creationTimestamp: '2025-01-01T00:00:00Z' }, data } as any,
        error: null,
      });
      // "extra" has EMPTY set to "", which still wins, but no MODE at all.
      const fetched = new Map([
        ['base', source({ MODE: encode('fast'), EMPTY: encode('base-value') })],
        ['extra', source({ EMPTY: '' })],
      ]);

      const variables = buildEnvironmentVariables(
        extractEnvVarReferences(container),
        isSecret ? fetched : new Map(),
        isSecret ? new Map() : fetched,
        dummyPod,
        container,
        '2025-01-01T00:00:00Z'
      );

      expect(variables.map(v => [v.key, v.value])).toEqual([
        ['EMPTY', ''],
        ['MODE', 'fast'],
      ]);
    }
  );

  it('keeps the envFrom value when an optional configMapKeyRef names a key only in binaryData', () => {
    const container: KubeContainer = {
      ...dummyContainer,
      env: [
        {
          name: 'MODE',
          valueFrom: { configMapKeyRef: { name: 'extra', key: 'MODE', optional: true } } as any,
        },
      ],
      envFrom: [{ configMapRef: { name: 'base' } } as any],
    };
    const source = (fields: Record<string, object>) => ({
      resource: { metadata: { creationTimestamp: '2025-01-01T00:00:00Z' }, ...fields } as any,
      error: null,
    });
    const configMaps = new Map([
      ['base', source({ data: { MODE: 'fast' } })],
      ['extra', source({ data: {}, binaryData: { MODE: 'c2xvdw==' } })],
    ]);

    const variables = buildEnvironmentVariables(
      extractEnvVarReferences(container),
      new Map(),
      configMaps,
      dummyPod,
      container,
      '2025-01-01T00:00:00Z'
    );

    expect(variables.map(v => [v.key, v.value])).toEqual([['MODE', 'fast']]);
  });
});
