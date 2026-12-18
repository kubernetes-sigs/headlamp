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

import { getExcludedAdmissionWebhookResources } from './mutatingWebhookConfiguration';

describe('getExcludedAdmissionWebhookResources', () => {
  it('handles configurations without webhooks', () => {
    expect(getExcludedAdmissionWebhookResources(undefined)).toEqual([]);
    expect(getExcludedAdmissionWebhookResources([{}])).toEqual([]);
  });

  it('finds virtual review resources in create rules', () => {
    const resources = getExcludedAdmissionWebhookResources([
      {
        rules: [
          {
            apiGroups: ['authentication.k8s.io'],
            apiVersions: ['v1'],
            operations: ['CREATE'],
            resources: ['tokenreviews', 'selfsubjectreviews', 'pods'],
          },
          {
            apiGroups: ['authorization.k8s.io'],
            apiVersions: ['v1'],
            operations: ['*'],
            resources: ['subjectaccessreviews'],
          },
        ],
      },
    ]);

    expect(resources).toEqual(['selfsubjectreviews', 'subjectaccessreviews', 'tokenreviews']);
  });

  it('supports wildcard groups and resources', () => {
    const resources = getExcludedAdmissionWebhookResources([
      {
        rules: [
          {
            apiGroups: ['*'],
            apiVersions: ['*'],
            operations: ['CREATE'],
            resources: ['*'],
          },
        ],
      },
    ]);

    expect(resources).toEqual([
      'localsubjectaccessreviews',
      'selfsubjectaccessreviews',
      'selfsubjectreviews',
      'selfsubjectrulesreviews',
      'subjectaccessreviews',
      'tokenreviews',
    ]);
  });

  it.each([
    ['*/*', ['selfsubjectreviews', 'tokenreviews']],
    ['tokenreviews/*', ['tokenreviews']],
    ['tokenreviews/', []],
    ['tokenreviews/*/status', []],
    ['*/status', []],
  ])('matches resource and subresource wildcard %s', (resource, expected) => {
    expect(
      getExcludedAdmissionWebhookResources([
        {
          rules: [
            {
              apiGroups: ['authentication.k8s.io'],
              apiVersions: ['v1'],
              operations: ['CREATE'],
              resources: [resource],
            },
          ],
        },
      ])
    ).toEqual(expected);
  });

  it('matches LocalSubjectAccessReview rules at namespace scope', () => {
    const resources = getExcludedAdmissionWebhookResources([
      {
        rules: [
          {
            apiGroups: ['authorization.k8s.io'],
            apiVersions: ['v1'],
            operations: ['CREATE'],
            resources: ['localsubjectaccessreviews'],
            scope: 'Namespaced',
          },
        ],
      },
    ]);

    expect(resources).toEqual(['localsubjectaccessreviews']);
  });

  it.each([
    ['authentication.k8s.io', 'tokenreviews', 'v1beta1', 'Cluster'],
    ['authentication.k8s.io', 'selfsubjectreviews', 'v1alpha1', 'Cluster'],
    ['authorization.k8s.io', 'subjectaccessreviews', 'v1beta1', 'Cluster'],
    ['authorization.k8s.io', 'selfsubjectaccessreviews', 'v1beta1', 'Cluster'],
    ['authorization.k8s.io', 'localsubjectaccessreviews', 'v1beta1', 'Namespaced'],
    ['authorization.k8s.io', 'selfsubjectrulesreviews', 'v1beta1', 'Cluster'],
  ])('matches supported %s/%s API version %s', (apiGroup, resource, apiVersion, scope) => {
    expect(
      getExcludedAdmissionWebhookResources([
        {
          rules: [
            {
              apiGroups: [apiGroup],
              apiVersions: [apiVersion],
              operations: ['CREATE'],
              resources: [resource],
              scope,
            },
          ],
        },
      ])
    ).toEqual([resource]);
  });

  it('ignores non-create rules and resources from unrelated API groups', () => {
    expect(
      getExcludedAdmissionWebhookResources([
        {
          rules: [
            {
              apiGroups: ['authentication.k8s.io'],
              apiVersions: ['v1'],
              operations: ['UPDATE'],
              resources: ['tokenreviews'],
            },
            {
              apiGroups: ['example.com'],
              apiVersions: ['v1'],
              operations: ['CREATE'],
              resources: ['subjectaccessreviews'],
            },
          ],
        },
      ])
    ).toEqual([]);
  });

  it('matches review resources across API versions and checks their scope', () => {
    expect(
      getExcludedAdmissionWebhookResources([
        {
          rules: [
            {
              apiGroups: ['authentication.k8s.io'],
              apiVersions: ['v1beta1'],
              operations: ['CREATE'],
              resources: ['selfsubjectreviews'],
            },
            {
              apiGroups: ['authorization.k8s.io'],
              apiVersions: ['v1'],
              operations: ['CREATE'],
              resources: ['subjectaccessreviews'],
              scope: 'Namespaced',
            },
            {
              apiGroups: ['authorization.k8s.io'],
              apiVersions: ['v1'],
              operations: ['CREATE'],
              resources: ['localsubjectaccessreviews'],
              scope: 'Cluster',
            },
          ],
        },
      ])
    ).toEqual(['selfsubjectreviews']);
  });

  it('ignores rules for unsupported API versions', () => {
    expect(
      getExcludedAdmissionWebhookResources([
        {
          rules: [
            {
              apiGroups: ['authentication.k8s.io'],
              apiVersions: ['v999'],
              operations: ['CREATE'],
              resources: ['tokenreviews'],
            },
            {
              apiGroups: ['authorization.k8s.io'],
              apiVersions: ['v1alpha1'],
              operations: ['CREATE'],
              resources: ['subjectaccessreviews'],
            },
          ],
        },
      ])
    ).toEqual([]);
  });
});
