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
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ClusterTrustBundle from '../../lib/k8s/clusterTrustBundle';
import { TestContext } from '../../test';
import ClusterTrustBundleDetails from './Details';
import { CTB_DUMMY_DATA } from './storyHelper';

const { mockDetailsGrid, mockCopyButton } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
  mockCopyButton: vi.fn(),
}));

vi.mock('../common/SectionBox', () => ({
  default: ({ title, children }: { title?: string; children: ReactNode }) => (
    <section aria-label={title}>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  ),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../common/Resource/CopyButton', () => ({
  default: (props: { text: string }) => {
    mockCopyButton(props);
    return <button type="button" data-testid="copy-cert-btn" data-text={props.text} />;
  },
}));

describe('ClusterTrustBundleDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
    mockCopyButton.mockReset();
  });

  function renderDetails(props: { name?: string; cluster?: string } = {}) {
    render(
      <TestContext routerMap={{ name: 'example.com:my-signer:roots' }}>
        <ClusterTrustBundleDetails {...props} />
      </TestContext>
    );
    return mockDetailsGrid.mock.calls[0][0];
  }

  it('passes resource type, route name, cluster, and events flag to DetailsGrid', () => {
    const gridProps = renderDetails({ cluster: 'prod-cluster' });

    expect(gridProps.resourceType).toBe(ClusterTrustBundle);
    expect(gridProps.name).toBe('example.com:my-signer:roots');
    expect(gridProps.cluster).toBe('prod-cluster');
    expect(gridProps.withEvents).toBe(true);
    expect(gridProps.extraInfo(undefined)).toBeUndefined();
    expect(gridProps.extraSections(undefined)).toBeUndefined();
  });

  it('renders signer name and certificate count for signed and unsigned bundles', () => {
    const gridProps = renderDetails();

    const signed = new ClusterTrustBundle(CTB_DUMMY_DATA[0]);
    expect(gridProps.extraInfo(signed)).toEqual([
      { name: 'Signer', value: 'example.com/my-signer' },
      { name: 'Certificates', value: '2' },
    ]);

    const unsigned = new ClusterTrustBundle(CTB_DUMMY_DATA[1]);
    expect(gridProps.extraInfo(unsigned)).toEqual([
      { name: 'Signer', value: 'None' },
      { name: 'Certificates', value: '1' },
    ]);
  });

  it('renders individual numbered certificate blocks with CopyButton for multi-cert bundles', () => {
    const gridProps = renderDetails();
    const signed = new ClusterTrustBundle(CTB_DUMMY_DATA[0]);
    const sections = gridProps.extraSections(signed);

    expect(sections).toHaveLength(1);
    expect(sections[0].id).toBe('headlamp.clustertrustbundle-certificates');

    render(<TestContext>{sections[0].section}</TestContext>);

    expect(screen.getByText('Certificates')).toBeInTheDocument();
    expect(screen.getByText('Certificate 1')).toBeInTheDocument();
    expect(screen.getByText('Certificate 2')).toBeInTheDocument();
    expect(mockCopyButton).toHaveBeenCalledTimes(2);
    expect(mockCopyButton.mock.calls[0][0].text).toBe(signed.certificates[0]);
    expect(mockCopyButton.mock.calls[1][0].text).toBe(signed.certificates[1]);
  });

  it('renders an empty-state message when a bundle carries no certificates', () => {
    const gridProps = renderDetails();
    const emptyBundle = new ClusterTrustBundle({
      ...CTB_DUMMY_DATA[1],
      spec: { trustBundle: '' },
    });
    const sections = gridProps.extraSections(emptyBundle);

    render(<TestContext>{sections[0].section}</TestContext>);

    expect(screen.getByText('This bundle carries no certificates.')).toBeInTheDocument();
    expect(mockCopyButton).not.toHaveBeenCalled();
  });
});
