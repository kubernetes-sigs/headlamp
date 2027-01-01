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

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PersistentVolume from '../../lib/k8s/persistentVolume';
import { TestContext } from '../../test';
import { BASE_PV } from './storyHelper';
import { VolumeClaimReference, VolumeSource, volumeSourceFields } from './VolumeDetails';

describe('volumeSourceFields', () => {
  it('lists the fields of a hostPath source', () => {
    expect(
      volumeSourceFields({ path: '/var/local-path-provisioner/pvc-1', type: 'DirectoryOrCreate' })
    ).toEqual(['path: /var/local-path-provisioner/pvc-1', 'type: DirectoryOrCreate']);
  });

  it('flattens nested maps and references, and joins lists', () => {
    expect(
      volumeSourceFields({
        driver: 'ebs.csi.aws.com',
        volumeHandle: 'vol-1',
        readOnly: false,
        volumeAttributes: { 'storage.kubernetes.io/csiProvisionerIdentity': 'id-1' },
        nodePublishSecretRef: { name: 'creds', namespace: 'kube-system' },
        monitors: ['10.0.0.1:6789', '10.0.0.2:6789'],
      })
    ).toEqual([
      'driver: ebs.csi.aws.com',
      'volumeHandle: vol-1',
      'readOnly: false',
      'volumeAttributes.storage.kubernetes.io/csiProvisionerIdentity: id-1',
      'nodePublishSecretRef.name: creds',
      'nodePublishSecretRef.namespace: kube-system',
      'monitors: 10.0.0.1:6789, 10.0.0.2:6789',
    ]);
  });

  it('skips empty values', () => {
    expect(
      volumeSourceFields({ path: '/data', type: '', fsType: undefined, volumeAttributes: {} })
    ).toEqual(['path: /data']);
    expect(volumeSourceFields(undefined)).toEqual([]);
    expect(volumeSourceFields({})).toEqual([]);
  });
});

describe('VolumeClaimReference', () => {
  it.each(['Bound', 'Released'])('shows the claim of a %s volume', phase => {
    const volume = new PersistentVolume({
      ...BASE_PV,
      spec: {
        ...BASE_PV.spec,
        claimRef: {
          kind: 'PersistentVolumeClaim',
          namespace: 'apps',
          name: 'data',
          uid: 'original',
        },
      },
      status: { phase },
    });

    render(
      <TestContext>
        <div>
          <VolumeClaimReference volume={volume} view="details" />
        </div>
        <div>
          <VolumeClaimReference volume={volume} view="list" />
        </div>
      </TestContext>
    );

    expect(screen.getByText('apps/data')).toBeInTheDocument();
    expect(screen.getByText('data')).toBeInTheDocument();
    expect(screen.queryAllByRole('link')).toHaveLength(phase === 'Released' ? 0 : 2);
  });

  it('shows a claim reservation without a kind as text in volume details', () => {
    const volume = new PersistentVolume({
      ...BASE_PV,
      spec: { ...BASE_PV.spec, claimRef: { namespace: 'apps', name: 'data' } },
      status: { phase: 'Available' },
    });

    render(
      <TestContext>
        <VolumeClaimReference volume={volume} view="details" />
        <VolumeClaimReference volume={volume} view="list" />
      </TestContext>
    );

    expect(screen.getByText('apps/data')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'apps/data' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'data' })).toBeInTheDocument();
  });
});

describe('VolumeSource', () => {
  it('shows the source type and its fields', () => {
    const pv = new PersistentVolume({
      ...BASE_PV,
      spec: {
        ...BASE_PV.spec,
        csi: { driver: 'ebs.csi.aws.com', volumeHandle: 'vol-0abc', fsType: 'ext4' },
      },
    });

    render(
      <TestContext>
        <VolumeSource volume={pv} />
      </TestContext>
    );

    expect(screen.getByText('csi')).toBeInTheDocument();
    expect(screen.getByText('driver: ebs.csi.aws.com')).toBeInTheDocument();
    expect(screen.getByText('volumeHandle: vol-0abc')).toBeInTheDocument();
    expect(screen.getByText('fsType: ext4')).toBeInTheDocument();
  });

  it.each([
    ['cinder', { volumeID: 'b1c2d3', fsType: 'ext4' }, 'volumeID: b1c2d3'],
    ['quobyte', { registry: 'quobyte.example:7861', volume: 'data' }, 'volume: data'],
  ])('shows a %s source', (sourceType, source, field) => {
    const pv = new PersistentVolume({
      ...BASE_PV,
      spec: { ...BASE_PV.spec, [sourceType]: source },
    });

    expect(pv.getSourceType()).toBe(sourceType);

    render(
      <TestContext>
        <VolumeSource volume={pv} />
      </TestContext>
    );

    expect(screen.getByText(sourceType)).toBeInTheDocument();
    expect(screen.getByText(field)).toBeInTheDocument();
  });

  it('renders nothing when the volume has no known source', () => {
    const { container } = render(
      <TestContext>
        <VolumeSource volume={new PersistentVolume(BASE_PV)} />
      </TestContext>
    );

    expect(container).toBeEmptyDOMElement();
  });
});
