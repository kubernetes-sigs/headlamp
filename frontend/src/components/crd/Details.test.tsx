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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import CustomResourceDefinitionDetails, { CRDConversionWebhook } from './Details';
import { mockCRD } from './storyHelper';

vi.mock('react-i18next', async importOriginal => {
  const actual: any = await importOriginal();

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        (key.split('|').pop() ?? key).replace(/{{\s*(\w+)\s*}}/g, (_, name) =>
          String(options?.[name] ?? '')
        ),
    }),
  };
});

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../../lib/k8s/crd', () => ({
  default: { kind: 'CustomResourceDefinition' },
}));

vi.mock('../common/Link', () => ({
  default: ({ routeName, params, children }: any) => (
    <a href={`/${routeName}/${params.namespace}/${params.name}`}>{children}</a>
  ),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  ConditionsTable: () => null,
}));

describe('CustomResourceDefinitionDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('uses the served field for the Served column and the storage field for the Storage column', () => {
    render(
      <TestContext routerMap={{ name: 'mydefinition.phonyresources.io' }}>
        <CustomResourceDefinitionDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(mockCRD);

    const versionsSection = sections.find((section: any) => section.id === 'headlamp.crd-versions');

    expect(versionsSection).toBeDefined();

    const table = versionsSection.section.props.children;
    const columns = table.props.columns;

    const servedColumn = columns.find((c: any) => c.label === 'Served');
    const storageColumn = columns.find((c: any) => c.label === 'Storage');

    expect(servedColumn).toBeDefined();
    expect(storageColumn).toBeDefined();

    const versionA = {
      name: 'v1',
      served: true,
      storage: false,
    };

    const versionB = {
      name: 'v1',
      served: false,
      storage: true,
    };

    expect(servedColumn.getter(versionA)).toBe('true');
    expect(storageColumn.getter(versionA)).toBe('false');

    expect(servedColumn.getter(versionB)).toBe('false');
    expect(storageColumn.getter(versionB)).toBe('true');
  });

  it('shows the subresources of each version, where apiextensions.k8s.io/v1 keeps them', () => {
    render(
      <TestContext routerMap={{ name: 'mydefinition.phonyresources.io' }}>
        <CustomResourceDefinitionDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const versionsSection = props
      .extraSections(mockCRD)
      .find((section: any) => section.id === 'headlamp.crd-versions');
    const columns = versionsSection.section.props.children.props.columns;
    const subresourcesColumn = columns.find((c: any) => c.label === 'Subresources');

    expect(subresourcesColumn).toBeDefined();
    expect(
      subresourcesColumn.getter({
        name: 'v1',
        served: true,
        storage: true,
        subresources: {
          status: {},
          scale: { specReplicasPath: '.spec.replicas', statusReplicasPath: '.status.replicas' },
        },
      })
    ).toBe('status & scale');
    expect(subresourcesColumn.getter({ name: 'v1', served: true, storage: true })).toBe('-');
  });

  it('handles CRD with undefined or partial spec safely without throwing', () => {
    render(
      <TestContext routerMap={{ name: 'mydefinition.phonyresources.io' }}>
        <CustomResourceDefinitionDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const minimalCRD: any = {
      metadata: { name: 'mydefinition.phonyresources.io' },
      getCategories: () => [],
      jsonData: {},
    };

    expect(() => props.extraInfo(minimalCRD)).not.toThrow();
    const info = props.extraInfo(minimalCRD);
    expect(info).toBeDefined();

    expect(() => props.extraSections(minimalCRD)).not.toThrow();
    const sections = props.extraSections(minimalCRD);
    const versionsSection = sections.find((s: any) => s.id === 'headlamp.crd-versions');
    expect(versionsSection.section.props.children.props.data).toEqual([]);
  });

  function renderDetails() {
    render(
      <TestContext routerMap={{ name: 'mydefinition.phonyresources.io' }}>
        <CustomResourceDefinitionDetails />
      </TestContext>
    );
    return mockDetailsGrid.mock.calls[0][0];
  }

  const webhookCRD: any = {
    ...mockCRD,
    metadata: { name: 'widgets.example.com' },
    getCategories: () => [],
    spec: {
      ...mockCRD.spec,
      conversion: {
        strategy: 'Webhook',
        webhook: {
          clientConfig: { service: { namespace: 'widgets', name: 'converter', path: '/convert' } },
          conversionReviewVersions: ['v1', 'v1beta1'],
        },
      },
    },
    status: { storedVersions: ['v1beta1', 'v1'] },
  };

  it('shows the conversion strategy, its webhook and the stored versions', () => {
    const props = renderDetails();
    const rows = props.extraInfo(webhookCRD);
    const row = (name: string) => rows.find((r: any) => r.name === name);

    expect(row('Conversion Strategy')).toMatchObject({ value: 'Webhook', hide: false });
    expect(row('Conversion Webhook').hide).toBe(false);
    expect(row('Conversion Review Versions')).toMatchObject({ value: 'v1, v1beta1', hide: false });
    expect(row('Stored Versions')).toMatchObject({ value: 'v1beta1, v1', hide: false });
  });

  it('hides the webhook and stored versions rows when they are not set', () => {
    const props = renderDetails();
    const plain: any = {
      ...mockCRD,
      getCategories: () => [],
      spec: { ...mockCRD.spec, conversion: { strategy: 'None' } },
      status: {},
    };
    const rows = props.extraInfo(plain);
    const row = (name: string) => rows.find((r: any) => r.name === name);

    expect(row('Conversion Strategy')).toMatchObject({ value: 'None', hide: false });
    expect(row('Conversion Webhook').hide).toBe(true);
    expect(row('Conversion Review Versions').hide).toBe(true);
    expect(row('Stored Versions').hide).toBe(true);
  });

  it('links the conversion service and shows its port and path', () => {
    render(
      <TestContext>
        <CRDConversionWebhook conversion={webhookCRD.spec.conversion} cluster="test" />
      </TestContext>
    );

    expect(screen.getByRole('link', { name: 'Service: widgets/converter' })).toHaveAttribute(
      'href',
      '/service/widgets/converter'
    );
    // The port defaults to 443 when the service reference does not set one.
    expect(screen.getByText(/Port: 443/)).toBeInTheDocument();
    expect(screen.getByText(/Path: \/convert/)).toBeInTheDocument();
  });

  it('shows the URL of a conversion webhook that is not a service', () => {
    const { container } = render(
      <TestContext>
        <CRDConversionWebhook
          conversion={{
            strategy: 'Webhook',
            webhook: {
              clientConfig: { url: 'https://converter.example.com/convert' },
              conversionReviewVersions: ['v1'],
            },
          }}
        />
      </TestContext>
    );

    expect(container.textContent).toBe('https://converter.example.com/convert');
  });

  it('marks deprecated versions with their deprecation warning', () => {
    const props = renderDetails();
    const versionsSection = props
      .extraSections(mockCRD)
      .find((section: any) => section.id === 'headlamp.crd-versions');
    const deprecated = versionsSection.section.props.children.props.columns.find(
      (c: any) => c.label === 'Deprecated'
    );

    expect(
      deprecated.getter({
        name: 'v1beta1',
        served: true,
        storage: false,
        deprecated: true,
        deprecationWarning: 'example.com/v1beta1 Widget is deprecated; use v1',
      })
    ).toBe('example.com/v1beta1 Widget is deprecated; use v1');
    expect(
      deprecated.getter({ name: 'v1beta1', served: true, storage: false, deprecated: true })
    ).toBe('Yes');
    expect(deprecated.getter({ name: 'v1', served: true, storage: true })).toBe('-');
  });
});
