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
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import ConfigMap from '../../lib/k8s/configMap';
import Event from '../../lib/k8s/event';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ConfigDetails from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

type Save = { run: () => Promise<unknown>; onSuccess?: () => void };

/** Saves waiting to run. The app delays them so that they can be cancelled. */
const saves = vi.hoisted(() => [] as Save[]);

vi.mock('../../redux/clusterActionSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../redux/clusterActionSlice')>()),
  clusterAction: (run: Save['run'], options: Pick<Save, 'onSuccess'>) => {
    saves.push({ run, onSuccess: options.onSuccess });
    return { type: 'test/save' };
  },
}));

vi.mock('@monaco-editor/react', () => ({
  default: (props: { value?: string; onChange: (value: string) => void }) => (
    <textarea value={props.value} onChange={event => props.onChange(event.target.value)} />
  ),
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });
const update = vi.fn();
let configMap: ConfigMap;
let queryClient: QueryClient;

function makeConfigMap(
  resourceVersion: string,
  data: Record<string, string>,
  binaryData?: Record<string, string>
) {
  return new ConfigMap({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: 'settings',
      namespace: 'default',
      uid: 'settings-uid',
      resourceVersion,
      creationTimestamp: '2026-01-01T00:00:00Z',
    },
    data,
    binaryData,
  });
}

function page() {
  return (
    <QueryClientProvider client={queryClient}>
      <TestContext>
        <ThemeProvider theme={theme}>
          <ConfigDetails name="settings" namespace="default" />
        </ThemeProvider>
      </TestContext>
    </QueryClientProvider>
  );
}

async function renderPage() {
  const view = render(page());
  await act(async () => {});
  return {
    /** Renders the page again, with a newer ConfigMap if there is one. */
    async rerender(next: ConfigMap = configMap) {
      configMap = next;
      view.rerender(page());
      await act(async () => {});
    },
  };
}

function values() {
  return screen.getAllByRole('textbox').map(field => (field as HTMLTextAreaElement).value);
}

function type(row: number, value: string) {
  fireEvent.change(screen.getAllByRole('textbox')[row], { target: { value } });
}

function clickSave() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

async function finishSave() {
  const save = saves.shift()!;
  await act(async () => {
    await save.run();
    save.onSuccess?.();
  });
}

const conflictWarning = /This resource was modified while you were editing/;

describe('editing a ConfigMap on its details page', () => {
  beforeEach(() => {
    saves.length = 0;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    update.mockReset().mockResolvedValue({});
    configMap = makeConfigMap('1', { color: 'blue', greeting: 'v1' });
    vi.spyOn(ConfigMap, 'useGet').mockImplementation((() => [configMap, null]) as any);
    vi.spyOn(ConfigMap.prototype, 'update').mockImplementation(update);
    vi.spyOn(ConfigMap.prototype, 'getAuthorization').mockResolvedValue({
      status: { allowed: false },
    });
    vi.spyOn(Event, 'objectEvents').mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps unsaved text when the page renders again', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');

    await rerender();

    expect(values()).toEqual(['blue', 'v2']);
  });

  it('keeps unsaved text and saves it with the changes made elsewhere', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');

    await rerender(makeConfigMap('2', { added: 'new', color: 'red', greeting: 'v1' }));

    expect(values()).toEqual(['new', 'red', 'v2']);
    expect(screen.queryByText(conflictWarning)).not.toBeInTheDocument();

    clickSave();
    await finishSave();

    const sent = update.mock.lastCall![0];
    expect(sent.data).toEqual({ added: 'new', color: 'red', greeting: 'v2' });
    expect(sent.metadata.resourceVersion).toBe('2');
  });

  it('keeps unsaved binary data', async () => {
    configMap = makeConfigMap('1', {}, { logo: 'b2xk' });
    const { rerender } = await renderPage();
    type(0, 'bmV3');

    await rerender(makeConfigMap('2', {}, { icon: 'aWNvbg==', logo: 'b2xk' }));
    clickSave();
    await finishSave();

    expect(update.mock.lastCall![0].binaryData).toEqual({ icon: 'aWNvbg==', logo: 'bmV3' });
  });

  it('warns when the edited key was changed elsewhere', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');

    await rerender(makeConfigMap('2', { color: 'blue', greeting: 'v3' }));

    expect(values()).toEqual(['blue', 'v2']);
    expect(screen.getByText(conflictWarning)).toBeInTheDocument();
  });

  it('keeps the text for another try when a save is cancelled', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');
    clickSave();
    saves.length = 0;

    await rerender();
    clickSave();
    await finishSave();

    expect(update.mock.lastCall![0].data.greeting).toBe('v2');
  });

  it('shows later changes again after a save', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');
    clickSave();
    await finishSave();
    await rerender(makeConfigMap('2', { color: 'blue', greeting: 'v2' }));

    await rerender(makeConfigMap('3', { color: 'blue', greeting: 'v3' }));

    expect(values()).toEqual(['blue', 'v3']);
    expect(screen.queryByText(conflictWarning)).not.toBeInTheDocument();
  });

  it('keeps text typed while a save is running', async () => {
    const { rerender } = await renderPage();
    type(1, 'v2');
    clickSave();
    type(1, 'v3');
    await finishSave();

    await rerender(makeConfigMap('2', { color: 'blue', greeting: 'v2' }));

    expect(values()).toEqual(['blue', 'v3']);
    expect(screen.queryByText(conflictWarning)).not.toBeInTheDocument();
  });
});
