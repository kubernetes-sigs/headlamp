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

import { render, screen } from '@testing-library/react';
import React from 'react';
import { TestContext } from '../../../test';
import DocsViewer from './DocsViewer';

rstest.mock('../../../lib/docs', () => ({ default: async () => ({ properties: {} }) }));

afterEach(() => {
  rstest.doUnmock('@mui/x-tree-view/TreeView');
  testRunner.restoreAllMocks();
});

it('shows an error when the tree view fails to load', async () => {
  rstest.doMock('@mui/x-tree-view/TreeView', () => {
    throw new Error('chunk failed');
  });
  testRunner.spyOn(console, 'error').mockImplementation(() => {});

  render(
    <TestContext>
      <DocsViewer docSpecs={[{ apiVersion: 'v1', kind: 'Pod' }]} />
    </TestContext>
  );

  expect(await screen.findByText(/^Failed to load this view/)).toBeVisible();
  expect(screen.queryByText('No documentation available.')).not.toBeInTheDocument();
});
