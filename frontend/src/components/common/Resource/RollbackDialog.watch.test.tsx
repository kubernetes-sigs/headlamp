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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type React from 'react';
import { describe, expect, it, vi } from 'vitest';
import Deployment from '../../../lib/k8s/deployment';
import type { RevisionInfo, RollbackResult } from '../../../lib/k8s/rollback';
import { TestContext } from '../../../test';
import RollbackButton from './RollbackButton';

vi.mock('./AuthVisible', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));

// Monaco doesn't run in jsdom; rendering the title is enough to verify open/closed state.
vi.mock('./DryRunPreviewDialog', () => ({
  default: ({ open, title }: { open: boolean; title: string }) =>
    open ? <div>{title}</div> : null,
}));

const revisions: RevisionInfo[] = [
  { revision: 3, createdAt: '2026-10-27T10:00:00Z', images: ['nginx:1.29'], isCurrent: true },
  { revision: 2, createdAt: '2026-10-26T10:00:00Z', images: ['nginx:1.28'], isCurrent: false },
  { revision: 1, createdAt: '2026-10-25T10:00:00Z', images: ['nginx:1.27'], isCurrent: false },
];

function makeDeployment(overrides: {
  uid?: string;
  name?: string;
  namespace?: string;
  cluster?: string;
  resourceVersion?: string;
}) {
  const {
    uid = 'deploy-uid-1',
    name = 'web',
    namespace = 'default',
    cluster = 'test-cluster',
    resourceVersion = '1',
  } = overrides;

  const deployment = new Deployment(
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        uid,
        name,
        namespace,
        resourceVersion,
        creationTimestamp: '2026-10-20T10:00:00Z',
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: 'web' } },
        template: {
          metadata: { labels: { app: 'web' } },
          spec: { containers: [{ name: 'web', image: 'nginx:1.29' }] },
        },
      },
      status: {},
    } as any,
    cluster
  );

  const getRevisionHistory = vi
    .spyOn(deployment, 'getRevisionHistory')
    .mockResolvedValue(revisions);
  const rollback = vi.spyOn(deployment, 'rollback').mockResolvedValue({
    success: true,
    message: '',
    dryRunResult: { kind: 'Deployment', metadata: { name } },
  } as RollbackResult);

  return { deployment, getRevisionHistory, rollback };
}

function getRevisionRadio(revision: number) {
  return screen
    .getByText(`Revision ${revision}`)
    .closest('[role="button"]')!
    .querySelector('input')!;
}

describe('RollbackButton watch updates', () => {
  it('preserves selection and preview on a new instance with the same identity, and reloads on reopen', async () => {
    const first = makeDeployment({ resourceVersion: '1' });
    const { rerender } = render(
      <TestContext>
        <RollbackButton item={first.deployment} />
      </TestContext>
    );

    // Open the dialog and select an older (non-default) revision.
    fireEvent.click(screen.getByRole('button', { name: 'Rollback' }));
    await screen.findByText('Revision 1');
    expect(first.getRevisionHistory).toHaveBeenCalledTimes(1);
    expect(getRevisionRadio(2)).toBeChecked();

    fireEvent.click(screen.getByText('Revision 1'));
    expect(getRevisionRadio(1)).toBeChecked();

    // Open dry-run preview for Revision 1.
    fireEvent.click(screen.getByTestId('preview-button'));
    expect(
      await screen.findByText('Dry-Run Preview: Deployment/web → Revision 1')
    ).toBeInTheDocument();

    // Simulate a watch update: brand-new instance with the same identity and newer resourceVersion.
    const updated = makeDeployment({ resourceVersion: '2' });
    rerender(
      <TestContext>
        <RollbackButton item={updated.deployment} />
      </TestContext>
    );

    expect(screen.queryByText('Loading revision history…')).not.toBeInTheDocument();
    expect(first.getRevisionHistory).toHaveBeenCalledTimes(1);
    expect(updated.getRevisionHistory).not.toHaveBeenCalled();
    expect(getRevisionRadio(1)).toBeChecked();
    expect(screen.getByText('Dry-Run Preview: Deployment/web → Revision 1')).toBeInTheDocument();

    // Close and reopen: history must reload using the latest resource instance and reset selection.
    fireEvent.click(screen.getByTestId('cancel-button'));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Rollback' }));
    await screen.findByText('Revision 1');
    expect(updated.getRevisionHistory).toHaveBeenCalledTimes(1);
    expect(getRevisionRadio(2)).toBeChecked();
  });

  it('reloads revision history from the new resource when the workload identity changes', async () => {
    const first = makeDeployment({ uid: 'deploy-uid-1', resourceVersion: '1' });
    const { rerender } = render(
      <TestContext>
        <RollbackButton item={first.deployment} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Rollback' }));
    await screen.findByText('Revision 1');
    expect(first.getRevisionHistory).toHaveBeenCalledTimes(1);

    const other = makeDeployment({ uid: 'deploy-uid-2', resourceVersion: '1' });
    rerender(
      <TestContext>
        <RollbackButton item={other.deployment} />
      </TestContext>
    );

    await waitFor(() => {
      expect(other.getRevisionHistory).toHaveBeenCalledTimes(1);
    });
    expect(first.getRevisionHistory).toHaveBeenCalledTimes(1);
  });

  it('drops an in-flight preview and re-enables Preview when the workload identity changes', async () => {
    const first = makeDeployment({ uid: 'deploy-uid-1', name: 'web', resourceVersion: '1' });
    let resolvePreview: (result: RollbackResult) => void = () => {};
    first.rollback.mockImplementation(
      () =>
        new Promise<RollbackResult>(resolve => {
          resolvePreview = resolve;
        })
    );

    const { rerender } = render(
      <TestContext>
        <RollbackButton item={first.deployment} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Rollback' }));
    await screen.findByText('Revision 1');

    fireEvent.click(screen.getByTestId('preview-button'));
    expect(first.rollback).toHaveBeenCalledWith({ toRevision: 2, dryRun: true });
    expect(screen.getByTestId('preview-button')).toBeDisabled();

    const other = makeDeployment({ uid: 'deploy-uid-2', name: 'api', resourceVersion: '1' });
    rerender(
      <TestContext>
        <RollbackButton item={other.deployment} />
      </TestContext>
    );

    await waitFor(() => {
      expect(other.getRevisionHistory).toHaveBeenCalledTimes(1);
    });
    await screen.findByText(/Select a revision to rollback "api" to\./);

    expect(screen.getByTestId('preview-button')).toBeEnabled();
    expect(screen.getByTestId('preview-button')).toHaveTextContent('Preview');

    await act(async () => {
      resolvePreview({
        success: true,
        message: '',
        dryRunResult: { kind: 'Deployment', metadata: { name: 'web' } } as any,
      });
    });

    expect(screen.queryByText(/Dry-Run Preview/)).not.toBeInTheDocument();
    expect(screen.getByTestId('preview-button')).toBeEnabled();
  });
});
