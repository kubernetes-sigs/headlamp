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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../../test';
import IngressClassList from '../../ingress/ClassList';
import MutatingAdmissionPolicyList from '../../mutatingAdmissionPolicy/List';
import MutatingAdmissionPolicyBindingList from '../../mutatingAdmissionPolicyBinding/List';
import VolumeClaimList from '../../storage/ClaimList';
import StorageClassList from '../../storage/ClassList';
import VolumeAttributesClassList from '../../storage/VolumeAttributesClassList';
import VolumeList from '../../storage/VolumeList';
import MutatingWebhookConfigurationList from '../../webhookconfiguration/MutatingWebhookConfigList';

const mockListView = vi.hoisted(() => vi.fn());

vi.mock('./ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

// ResourceTable hides this column when only one cluster is selected.
describe('cluster column', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it.each([
    ['PersistentVolumeClaim', VolumeClaimList],
    ['PersistentVolume', VolumeList],
    ['StorageClass', StorageClassList],
    ['VolumeAttributesClass', VolumeAttributesClassList],
    ['IngressClass', IngressClassList],
    ['MutatingWebhookConfiguration', MutatingWebhookConfigurationList],
    ['MutatingAdmissionPolicy', MutatingAdmissionPolicyList],
    ['MutatingAdmissionPolicyBinding', MutatingAdmissionPolicyBindingList],
  ])('is part of the %s list', (_kind, List) => {
    render(
      <TestContext>
        <List />
      </TestContext>
    );

    expect(mockListView.mock.calls[0][0].columns).toContain('cluster');
  });
});
