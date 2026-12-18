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
import { describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../../test';
import ScaleButton from './ScaleButton';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (key.split('|')[1] || key).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) =>
        String(options?.[name] ?? '')
      ),
  }),
}));

vi.mock('./AuthVisible', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function makeItem(kind: string, ownerReferences?: Record<string, unknown>[]) {
  return {
    kind,
    isScalable: true,
    metadata: { name: 'web-6bd469df5c', namespace: 'hunt', ownerReferences },
    spec: { replicas: 2 },
    scale: vi.fn(),
  } as any;
}

function openDialog(item: any) {
  render(
    <TestContext>
      <ScaleButton item={item} />
    </TestContext>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Scale' }));
}

describe('ScaleButton', () => {
  it('warns that the controller resets the replicas of a ReplicaSet owned by a Deployment', () => {
    openDialog(
      makeItem('ReplicaSet', [
        { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', uid: 'u1', controller: true },
      ])
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This ReplicaSet is managed by Deployment web, which will reset its number of replicas. ' +
        'To change it, scale the Deployment instead.'
    );
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('does not warn for an owner that is not the controller', () => {
    openDialog(
      makeItem('ReplicaSet', [
        { apiVersion: 'v1', kind: 'ConfigMap', name: 'holder', uid: 'u2', controller: false },
      ])
    );

    expect(screen.getByText('Current number of replicas: 2')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not warn for a Deployment without owners', () => {
    openDialog(makeItem('Deployment'));

    expect(screen.getByText('Current number of replicas: 2')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
