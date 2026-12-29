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

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import * as __rstestActual0 from 'react-i18next' with { rstest: 'importActual' };
import * as __rstestActual1 from 'react-router' with { rstest: 'importActual' };


const { mockUseTypedSelector } = rstest.hoisted(() => ({
  mockUseTypedSelector: testRunner.fn(),
}));

rstest.mock('../../lib/k8s/KubeObject', () => ({
  KubeObject: class MockKubeObject {},
}));
rstest.mock('../../lib/k8s/namespace', () => ({
  __esModule: true,
  default: { useList: testRunner.fn().mockReturnValue({ items: [] }) },
}));
rstest.mock('../../lib/k8s/api/v1/apply', () => ({ apply: testRunner.fn() }));
rstest.mock('../../lib/k8s', () => ({ useClustersConf: testRunner.fn().mockReturnValue({}) }));
rstest.mock('react-router', () => {
  const actual = __rstestActual1;
  return {
    ...(actual as object),
    useHistory: () => ({ push: testRunner.fn() }),
  };
});
rstest.mock('react-i18next', () => {
  const actual = __rstestActual0;
  return {
    ...(actual as object),
    useTranslation: () => ({ t: (key: string) => key }),
    Trans: ({ children }: { children: React.ReactNode }) => children,
  };
});
rstest.mock('../../redux/hooks', () => ({
  useTypedSelector: mockUseTypedSelector,
}));
rstest.mock('@iconify/react', () => ({
  Icon: () => <span />,
}));

import { DefaultCreateProject } from '../../redux/projectsSlice';
import { TestContext } from '../../test';
import { NewProjectPopup } from './NewProjectPopup';

describe('NewProjectPopup replacements', () => {
  test.each([
    [DefaultCreateProject.NEW_PROJECT, 'New Project'],
    [DefaultCreateProject.FROM_YAML, 'New Project from YAML'],
  ])('lets a plugin replace the %s option in place', (id, builtInLabel) => {
    const CustomProject = () => <div>Custom project content</div>;
    mockUseTypedSelector.mockReturnValue({
      [id]: {
        id,
        name: 'Managed project',
        description: 'Create a managed project',
        icon: 'mdi:folder-star',
        component: CustomProject,
      },
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={testRunner.fn()} />
      </TestContext>
    );

    expect(screen.queryByText(builtInLabel)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Managed project'));
    expect(screen.getByText('Custom project content')).toBeInTheDocument();
    expect(screen.queryByText('Create new project')).not.toBeInTheDocument();
  });
});
