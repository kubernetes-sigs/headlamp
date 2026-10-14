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
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import CustomResourceDefinition from '../../lib/k8s/crd';
import { TestContext } from '../../test';
import { CustomResourceDetails } from './CustomResourceDetails';

// Mock the CRD hooks
vi.mock('../../lib/k8s/crd', () => ({
  default: {
    useGet: vi.fn(),
  },
}));

// Mock the translation hook correctly
vi.mock('react-i18next', async importOriginal => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key.split('|').pop(),
    }),
  };
});

// Mock complex child components to isolate the test
vi.mock('../common/Resource', async importOriginal => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    MainInfoSection: ({ resource, extraInfo }: any) => (
      <div data-testid="mock-main-info">
        <span data-testid="resource-name">{resource.metadata.name}</span>
        {extraInfo
          .filter((info: any) => !info.hide)
          .map((info: any, i: number) => (
            <div key={i} data-testid={`extra-info-${info.name}`}>
              <span className="info-name">{info.name}</span>
              <span className="info-value">
                {typeof info.value === 'string' ? info.value : 'complex-value'}
              </span>
            </div>
          ))}
      </div>
    ),
    PageGrid: ({ children }: any) => <div>{children}</div>,
    ConditionsTable: () => <div data-testid="mock-conditions-table" />,
  };
});

vi.mock('../DetailsViewSection', () => ({
  default: () => <div data-testid="mock-details-view" />,
}));

vi.mock('../common/ObjectEventList', () => ({
  default: () => <div data-testid="mock-event-list" />,
}));

vi.mock('../common/Loader', () => ({
  default: ({ title }: { title: string }) => <div data-testid="mock-loader">{title}</div>,
}));

describe('CustomResourceDetails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const setupMocks = (
    apiVersion: string,
    errors: { definition?: ApiError; resource?: ApiError } = {}
  ) => {
    const mockCrd = {
      metadata: { name: 'my-crd' },
      jsonData: {
        spec: {
          versions: [
            {
              name: apiVersion.split('/').pop(),
              additionalPrinterColumns: [
                {
                  name: 'Status',
                  jsonPath: '.status.phase',
                  type: 'string',
                },
              ],
            },
          ],
        },
      },
      makeCRClassOrNull: () => ({
        useGet: vi.fn(() => [
          {
            metadata: { name: 'my-resource', namespace: 'default' },
            jsonData: {
              apiVersion: apiVersion,
              kind: 'MyResource',
              metadata: { name: 'my-resource', namespace: 'default' },
              status: { phase: 'Running' },
            },
            getName: () => 'my-resource',
            getNamespace: () => 'default',
          },
          errors.resource ?? null,
        ]),
      }),
    };

    (CustomResourceDefinition.useGet as any).mockReturnValue([mockCrd, errors.definition ?? null]);
    return mockCrd;
  };

  it.each(['definition', 'resource'] as const)(
    'retains loaded details and warns when the %s watch fails',
    source => {
      const error = new ApiError(`Cannot recover the ${source} watch`, { status: 403 });
      setupMocks('v1', { [source]: error });
      const content = () => (
        <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
          <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
        </TestContext>
      );
      const view = render(content());
      expect(screen.getByTestId('resource-name')).toHaveTextContent('my-resource');
      expect(screen.getByTestId('extra-info-Status')).toHaveTextContent('Running');
      expect(screen.getByRole('alert')).toHaveTextContent(error.message);
      setupMocks('v1');
      view.rerender(content());
      expect(screen.getByTestId('resource-name')).toHaveTextContent('my-resource');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
  );

  it('correctly handles apiVersion without a slash (e.g., "v1")', async () => {
    setupMocks('v1');

    render(
      <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
        <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
      </TestContext>
    );

    // Verify the resource name
    expect(await screen.findByTestId('resource-name')).toHaveTextContent('my-resource');

    // Verify the "Definition" row (first extra info)
    expect(screen.getByTestId('extra-info-Definition')).toBeInTheDocument();

    // Verify the "Status" printer column (should be parsed correctly now)
    const statusRow = screen.getByTestId('extra-info-Status');
    expect(statusRow).toBeInTheDocument();
    expect(statusRow.querySelector('.info-value')).toHaveTextContent('Running');
  });

  it('correctly handles apiVersion with a slash (e.g., "apps/v1")', async () => {
    setupMocks('apps/v1');

    render(
      <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
        <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
      </TestContext>
    );

    // Verify the "Status" printer column
    const statusRow = await screen.findByTestId('extra-info-Status');
    expect(statusRow).toBeInTheDocument();
    expect(statusRow.querySelector('.info-value')).toHaveTextContent('Running');
  });

  it('does not show "Invalid Date" for a date printer column whose field is missing', async () => {
    const mockCrd = setupMocks('v1');
    mockCrd.jsonData.spec.versions[0].additionalPrinterColumns.push({
      name: 'Finished',
      jsonPath: '.status.completionTime',
      type: 'date',
    });

    render(
      <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
        <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
      </TestContext>
    );

    // The other printer column still renders, so the details view has loaded.
    expect(await screen.findByTestId('extra-info-Status')).toBeInTheDocument();
    // The unset date column is hidden rather than shown as "Invalid Date".
    expect(screen.queryByTestId('extra-info-Finished')).not.toBeInTheDocument();
    expect(screen.queryByText('Invalid Date')).not.toBeInTheDocument();
  });

  it('shows a printer column whose JSONPath escapes dots in a label key', async () => {
    const mockCrd = setupMocks('v1');
    mockCrd.jsonData.spec.versions[0].additionalPrinterColumns.push({
      name: 'Cluster',
      jsonPath: '.metadata.labels.cluster\\.x-k8s\\.io/cluster-name',
      type: 'string',
    });
    const cr: any = mockCrd.makeCRClassOrNull().useGet()[0];
    mockCrd.makeCRClassOrNull = () => ({
      useGet: vi.fn(() => [
        {
          ...cr,
          jsonData: {
            ...cr.jsonData,
            metadata: {
              ...cr.jsonData.metadata,
              labels: { 'cluster.x-k8s.io/cluster-name': 'prod-eu' },
            },
          },
        },
        null,
      ]),
    });

    render(
      <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
        <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
      </TestContext>
    );

    const clusterRow = await screen.findByTestId('extra-info-Cluster');
    expect(clusterRow.querySelector('.info-value')).toHaveTextContent('prod-eu');
  });

  it('renders an empty state when makeCRClassOrNull() returns null (incomplete CRD spec, #4824)', async () => {
    const mockCrd = {
      metadata: { name: 'my-crd' },
      jsonData: { spec: {} },
      makeCRClassOrNull: () => null,
    };
    (CustomResourceDefinition.useGet as any).mockReturnValue([mockCrd, null]);

    render(
      <TestContext routerMap={{ crd: 'my-crd', namespace: 'default', crName: 'my-resource' }}>
        <CustomResourceDetails crd="my-crd" crName="my-resource" namespace="default" />
      </TestContext>
    );

    expect(
      await screen.findByText(/This CustomResourceDefinition has an incomplete spec/i)
    ).toBeInTheDocument();
    // Verify the data path did NOT render by checking for text the data
    // path would emit, rather than relying on a mocked `data-testid` whose
    // absence is true even if the mock weren't applied.
    expect(screen.queryByTestId('mock-main-info')).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading custom resource details/i)).not.toBeInTheDocument();
  });
});
