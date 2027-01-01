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

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { getResourceActions, PluginResourceActions } from './PluginResourceActions';

const { enqueueSnackbar } = vi.hoisted(() => ({ enqueueSnackbar: vi.fn() }));
vi.mock('notistack', () => ({ useSnackbar: () => ({ enqueueSnackbar }) }));

const resource = { kind: 'Deployment' } as KubeObject;

describe('plugin resource actions', () => {
  it('filters actions using the current resource', () => {
    const actions = getResourceActions(resource, [
      current => [
        { id: 'shown', label: 'Shown', visible: item => item === current, action: () => {} },
        { id: 'hidden', label: 'Hidden', visible: false, action: () => {} },
      ],
    ]);
    expect(actions.map(action => action.id)).toEqual(['shown']);
  });

  it('renders primary actions directly and secondary actions in a menu', async () => {
    const run = vi.fn();
    render(
      <PluginResourceActions
        resource={resource}
        actions={[
          { id: 'restart', label: 'Restart', type: 'primary', action: run },
          { id: 'sync', label: 'Sync', action: run },
        ]}
      />
    );

    expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sync' }));
    await waitFor(() => expect(run).toHaveBeenCalledWith(resource));
  });

  it('disables a primary action while pending and reports failures', async () => {
    let rejectAction: (error: Error) => void = () => {};
    const run = vi.fn(() => new Promise<void>((_resolve, reject) => (rejectAction = reject)));
    render(
      <PluginResourceActions
        resource={resource}
        actions={[{ id: 'reconcile', label: 'Reconcile', type: 'primary', action: run }]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeDisabled();
    rejectAction(new Error('Operation failed'));

    await waitFor(() =>
      expect(enqueueSnackbar).toHaveBeenCalledWith('Operation failed', { variant: 'error' })
    );
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeEnabled();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('keeps a menu action blocked when the menu is dismissed and reopened mid-flight', async () => {
    let finish: () => void = () => {};
    const run = vi.fn(() => new Promise<void>(resolve => (finish = resolve)));
    render(
      <PluginResourceActions
        resource={resource}
        actions={[{ id: 'sync', label: 'Sync', action: run }]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sync' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    const item = screen.getByRole('menuitem', { name: 'Sync' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
  });

  it('moves keyboard focus into the menu when it opens', async () => {
    render(
      <PluginResourceActions
        resource={resource}
        actions={[{ id: 'sync', label: 'Sync', action: () => {} }]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Sync' })).toHaveFocus());
  });
});
