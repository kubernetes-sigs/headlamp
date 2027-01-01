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

import { expect, it } from 'vitest';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { findMatchingContexts, kubeconfigContextNames } from './findMatchingContexts';

const parsed = {
  contexts: [
    { name: 'team/prod', context: { cluster: 'team/prod' } },
    { name: 'developer cluster', context: { cluster: 'developer cluster' } },
    {
      name: 'custom/raw',
      context: {
        cluster: 'custom/raw',
        extensions: [{ name: 'headlamp_info', extension: { customName: 'Custom' } }],
      },
    },
    {
      name: 'empty/custom',
      context: {
        cluster: 'empty/custom',
        extensions: [{ name: 'headlamp_info', extension: { customName: '' } }],
      },
    },
  ],
} as KubeconfigObject;

it.each([
  ['team--prod', 'team/prod'],
  ['developer__cluster', 'developer cluster'],
  ['Custom', 'custom/raw'],
  ['empty--custom', 'empty/custom'],
])('matches the backend-exposed context name %s', (cluster, rawName) => {
  expect(findMatchingContexts(cluster, parsed).matchingContext?.name).toBe(rawName);
});

it('includes raw, normalized, and custom mutation aliases without exposing stale custom raw aliases', () => {
  expect(kubeconfigContextNames(parsed.contexts[0]).aliases).toEqual(['team--prod']);
  expect(kubeconfigContextNames(parsed.contexts[0]).mutationAliases).toEqual([
    'team/prod',
    'team--prod',
  ]);
  expect(kubeconfigContextNames(parsed.contexts[2]).aliases).toEqual(['Custom']);
  expect(kubeconfigContextNames(parsed.contexts[2]).mutationAliases).toEqual([
    'custom/raw',
    'Custom',
  ]);
  expect(kubeconfigContextNames(parsed.contexts[3]).aliases).toEqual(['empty--custom']);
  expect(kubeconfigContextNames(parsed.contexts[3]).mutationAliases).toEqual([
    'empty/custom',
    'empty--custom',
  ]);
  expect(findMatchingContexts('custom/raw', parsed).matchingContext).toBeUndefined();
  expect(findMatchingContexts('custom/raw', parsed, undefined, true).matchingContext?.name).toBe(
    'custom/raw'
  );
});

it.each([false, true])(
  'prioritizes the effective context over a raw collision (reversed: %s)',
  reversed => {
    const contexts = [
      {
        name: 'prod',
        context: { extensions: [{ name: 'headlamp_info', extension: { customName: 'renamed' } }] },
      },
      {
        name: 'second',
        context: { extensions: [{ name: 'headlamp_info', extension: { customName: 'prod' } }] },
      },
    ];
    const document = { contexts: reversed ? contexts.reverse() : contexts } as KubeconfigObject;
    expect(findMatchingContexts('prod', document).matchingContext?.name).toBe('second');
    expect(findMatchingContexts('prod', document, undefined, true).matchingContext?.name).toBe(
      'second'
    );
  }
);

it.each([
  [
    'last entry sets customName',
    [
      { name: 'headlamp_info', extension: { customName: 'decoy' } },
      { name: 'headlamp_info', extension: { customName: 'prod' } },
    ],
    'prod',
    'prod',
  ],
  [
    'last entry clears customName with empty object',
    [
      { name: 'headlamp_info', extension: { customName: 'decoy' } },
      { name: 'headlamp_info', extension: {} },
    ],
    'team--prod',
    undefined,
  ],
  [
    'last entry clears customName with null extension',
    [
      { name: 'headlamp_info', extension: { customName: 'decoy' } },
      { name: 'headlamp_info', extension: null },
    ],
    'team--prod',
    undefined,
  ],
  [
    'trailing entry without extension field is ignored like Go',
    [{ name: 'headlamp_info', extension: { customName: 'decoy' } }, { name: 'headlamp_info' }],
    'decoy',
    'decoy',
  ],
])(
  'resolves duplicate headlamp_info entries using last valid entry: %s',
  (_label, extensions, expectedEffective, expectedCustomName) => {
    const document = {
      contexts: [
        {
          name: 'team/prod',
          context: { extensions },
        },
      ],
    } as KubeconfigObject;
    expect(kubeconfigContextNames(document.contexts[0])).toEqual({
      aliases: [expectedEffective],
      mutationAliases: ['team/prod', expectedEffective],
      effective: expectedEffective,
      customName: expectedCustomName,
    });
    expect(findMatchingContexts(expectedEffective, document).matchingContext?.name).toBe(
      'team/prod'
    );
  }
);
