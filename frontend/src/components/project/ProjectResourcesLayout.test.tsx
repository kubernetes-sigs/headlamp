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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { KubeObject } from '../../lib/k8s/KubeObject';
import { ResourceCategory } from '../../lib/k8s/ResourceCategory';
import Service from '../../lib/k8s/service';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { ProjectResourcesTab } from './ProjectResourcesTab';
import { ResourceCategoriesList } from './ResourceCategoriesList';

const category: ResourceCategory = {
  label: 'Workloads',
  icon: 'mdi:circle-slice-2',
  description: 'Applications and compute resources',
};

describe('ProjectResourcesTab', () => {
  it('exposes the resource grid for browser-level layout checks', () => {
    render(
      <TestContext>
        <ProjectResourcesTab projectResources={[]} setSelectedCategoryName={() => {}} />
      </TestContext>
    );

    expect(screen.getByTestId('project-resource-grid')).toBeVisible();
  });

  it('sorts the Name column by the displayed resource name regardless of UID', () => {
    function service(name: string, uid: string) {
      const data = Service.getBaseObject();
      data.metadata = { ...data.metadata, name, uid, namespace: 'default' };
      return new Service(data, 'test');
    }

    render(
      <TestContext>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
            <ProjectResourcesTab
              projectResources={[service('zulu', 'aaa'), service('alpha', 'fff')]}
              selectedCategoryName="Network"
              setSelectedCategoryName={() => {}}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );

    const header = screen.getByRole('columnheader', { name: /^Name\b/ });
    const names = () => screen.getAllByRole('link').map(link => link.textContent);

    fireEvent.click(screen.getByText('Name'));
    expect(header).toHaveAttribute('aria-sort', 'ascending');
    expect(names()).toEqual(['alpha', 'zulu']);

    fireEvent.click(screen.getByText('Name'));
    expect(header).toHaveAttribute('aria-sort', 'descending');
    expect(names()).toEqual(['zulu', 'alpha']);
  });
});

describe('ResourceCategoriesList', () => {
  it('shows every health state and selects a category', () => {
    const onCategoryClick = vi.fn();
    const categories = [
      {
        category: { ...category, label: 'Errors' },
        items: [{} as KubeObject],
        health: { error: 1, warning: 0, success: 0 },
      },
      {
        category: { ...category, label: 'Warnings' },
        items: [{} as KubeObject],
        health: { error: 0, warning: 1, success: 0 },
      },
      {
        category: { ...category, label: 'Healthy' },
        items: [{} as KubeObject],
        health: { error: 0, warning: 0, success: 1 },
      },
      {
        category: { ...category, label: 'Empty' },
        items: [],
        health: { error: 0, warning: 0, success: 0 },
      },
    ];

    render(
      <TestContext>
        <ResourceCategoriesList
          categoryList={categories}
          selectedCategoryName="Warnings"
          onCategoryClick={onCategoryClick}
        />
      </TestContext>
    );

    expect(screen.getByRole('button', { name: /Warnings/ })).toHaveClass('Mui-selected');
    expect(screen.getAllByText('1')).toHaveLength(3);
    expect(screen.getByText('0')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /Healthy/ }));
    expect(onCategoryClick).toHaveBeenCalledWith('Healthy');
  });
});
