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

import '../../../i18n/config';
import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import type { KubeObjectInterface } from '../../../lib/k8s/KubeObject';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import ResourceComparison from './ResourceComparison';

const theme = createMuiTheme({ name: 'light', base: 'light' });

function makeConfigMap(
  uid: string,
  data: Record<string, string>,
  extraMetadata: Record<string, unknown> = {}
): KubeObjectInterface {
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: 'app-config',
      namespace: 'default',
      uid,
      resourceVersion: uid,
      creationTimestamp: '2026-01-01T00:00:00Z',
      ...extraMetadata,
    },
    data,
  } as KubeObjectInterface;
}

function makeDeployment(uid: string, spec: Record<string, unknown>): KubeObjectInterface {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'web',
      namespace: 'default',
      uid,
    },
    spec,
  } as KubeObjectInterface;
}

function renderComparison(original: KubeObjectInterface, modified: KubeObjectInterface) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <ResourceComparison
          original={original}
          modified={modified}
          originalLabel="staging / default / app-config"
          modifiedLabel="prod / default / app-config"
        />
      </ThemeProvider>
    </TestContext>
  );
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

describe('ResourceComparison', () => {
  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
  });

  it('reports objects that only differ in server-populated fields as identical', () => {
    renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info' }),
      makeConfigMap('b', { LOG_LEVEL: 'info' })
    );

    expect(screen.getByText('The objects are identical')).toBeInTheDocument();
    expect(
      screen.getByText('The objects are identical (excluding server-populated fields)')
    ).toBeInTheDocument();
    expect(screen.getByText('staging / default / app-config')).toBeInTheDocument();
    expect(screen.getByText('prod / default / app-config')).toBeInTheDocument();
    expect(screen.getByText('+0')).toBeInTheDocument();
    expect(screen.getByText('\u22120')).toBeInTheDocument();
  });

  it('renders GitHub-style diff lines and counts fields that differ on either side', () => {
    const { container } = renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info', ONLY_STAGING: 'staging-val' }),
      makeConfigMap('b', { LOG_LEVEL: 'debug', ONLY_PROD: 'prod-val' })
    );

    expect(screen.getByText('3 fields differ')).toBeInTheDocument();
    expect(container.textContent).toContain('LOG_LEVEL: info');
    expect(container.textContent).toContain('LOG_LEVEL: debug');
    expect(container.textContent).toContain('ONLY_STAGING: staging-val');
    expect(container.textContent).toContain('ONLY_PROD: prod-val');
  });

  it('uses the singular when one field differs', () => {
    renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info' }),
      makeConfigMap('b', { LOG_LEVEL: 'debug' })
    );

    expect(screen.getByText('1 field differs')).toBeInTheDocument();
  });

  it('sorts keys, so a different field order is not shown as a change', () => {
    const original = makeConfigMap('a', { B: '2', A: '1' });
    const modified = makeConfigMap('b', { A: '1', B: '2' });
    renderComparison(original, modified);

    expect(screen.getByText('The objects are identical')).toBeInTheDocument();
    expect(screen.getByText('+0')).toBeInTheDocument();
    expect(screen.getByText('\u22120')).toBeInTheDocument();
  });

  it('reports symmetric raw YAML differences for omitted zero values and equivalent quantities', () => {
    const withPausedFalse = makeDeployment('a', {
      paused: false,
      template: {
        spec: { containers: [{ name: 'web', resources: { limits: { memory: '1Gi' } } }] },
      },
    });
    const withoutPausedAndBytes = makeDeployment('b', {
      template: {
        spec: { containers: [{ name: 'web', resources: { limits: { memory: '1073741824' } } }] },
      },
    });

    const { container } = renderComparison(withPausedFalse, withoutPausedAndBytes);

    expect(screen.getByText('2 fields differ')).toBeInTheDocument();
    expect(screen.queryByText('The objects are identical')).not.toBeInTheDocument();
    expect(container.textContent).toContain('paused: false');
    expect(container.textContent).toContain('memory: 1Gi');
    expect(container.textContent).toContain("memory: '1073741824'");

    fireEvent.click(screen.getByRole('button', { name: 'Swap sides' }));
    expect(screen.getByText('2 fields differ')).toBeInTheDocument();
  });

  it('shows server-populated fields when asked', () => {
    const { container } = renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info' }),
      makeConfigMap('b', { LOG_LEVEL: 'info' })
    );

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show server-populated fields' }));

    // uid and resourceVersion differ.
    expect(screen.getByText('2 fields differ')).toBeInTheDocument();
    expect(container.textContent).toContain('uid: a');
    expect(container.textContent).toContain('uid: b');
  });

  it('swaps original and modified sides when Swap sides is clicked', () => {
    renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info', ONLY_STAGING: 'x' }),
      makeConfigMap('b', { LOG_LEVEL: 'debug' })
    );

    // Initially: staging has 2 lines vs prod 1 line -> +1, -2.
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('\u22122')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Swap sides' }));

    // After swapping: +2, -1.
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByText('\u22121')).toBeInTheDocument();
  });

  it('supports switching to Unified mode inside the comparison view', () => {
    renderComparison(
      makeConfigMap('a', { LOG_LEVEL: 'info' }),
      makeConfigMap('b', { LOG_LEVEL: 'debug' })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    expect(screen.getAllByTestId('diff-unified-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);
  });

  it('redacts Secret values in rendered diff, server-field annotations, swap, and Copy diff', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const lastAppliedKey = 'kubectl.kubernetes.io/last-applied-configuration';
    const stagingSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'staging-uid',
        creationTimestamp: '2026-01-01T00:00:00Z',
        annotations: {
          [lastAppliedKey]: JSON.stringify({ data: { token: 'c3RhZ2luZy1hbm5vdA==' } }),
        },
      },
      data: {
        shared: 'c2FtZS12YWx1ZQ==',
        token: 'c3RhZ2luZy10b2tlbg==',
        onlyStaging: 'c3RhZ2luZy1vbmx5',
      },
    } as KubeObjectInterface;
    const prodSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'prod-uid',
        creationTimestamp: '2026-01-01T00:00:00Z',
        annotations: {
          [lastAppliedKey]: JSON.stringify({ data: { token: 'cHJvZC1hbm5vdA==' } }),
        },
      },
      data: {
        shared: 'c2FtZS12YWx1ZQ==',
        token: 'cHJvZC10b2tlbg==',
        onlyProd: 'cHJvZC1vbmx5',
      },
    } as KubeObjectInterface;

    const { container } = renderComparison(stagingSecret, prodSecret);

    expect(screen.getByText('3 fields differ')).toBeInTheDocument();
    expect(container.textContent).toContain('shared: <redacted>');
    expect(container.textContent).toContain('token: <redacted>');
    expect(container.textContent).toContain('token: <redacted (changed)>');
    expect(container.textContent).toContain('onlyStaging: <redacted>');
    expect(container.textContent).toContain('onlyProd: <redacted>');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show server-populated fields' }));
    expect(container.textContent).toContain(`${lastAppliedKey}: <redacted>`);
    expect(container.textContent).toContain(`${lastAppliedKey}: <redacted (changed)>`);

    fireEvent.click(screen.getByRole('button', { name: 'Swap sides' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedPatch = writeText.mock.calls[0][0] as string;
    expect(copiedPatch).toContain('-  token: <redacted>');
    expect(copiedPatch).toContain('+  token: <redacted (changed)>');
    expect(copiedPatch).toContain('   shared: <redacted>');

    for (const rawValue of [
      'c2FtZS12YWx1ZQ==',
      'c3RhZ2luZy10b2tlbg==',
      'cHJvZC10b2tlbg==',
      'c3RhZ2luZy1vbmx5',
      'cHJvZC1vbmx5',
      'c3RhZ2luZy1hbm5vdA==',
      'cHJvZC1hbm5vdA==',
    ]) {
      expect(container.textContent).not.toContain(rawValue);
      expect(copiedPatch).not.toContain(rawValue);
    }
  });

  it('omits raw Secret values when copying identical Secrets', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const secretA = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'a',
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      data: { token: 'c2FtZS1zZWNyZXQ=' },
    } as KubeObjectInterface;
    const secretB = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'b',
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      data: { token: 'c2FtZS1zZWNyZXQ=' },
    } as KubeObjectInterface;

    renderComparison(secretA, secretB);
    expect(screen.getByText('The objects are identical')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedYaml = writeText.mock.calls[0][0] as string;
    expect(copiedYaml).toContain('token: <redacted>');
    expect(copiedYaml).not.toContain('c2FtZS1zZWNyZXQ=');
  });

  it('redacts both sides when comparing a Secret against an object without type metadata', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const lastAppliedKey = 'kubectl.kubernetes.io/last-applied-configuration';
    const liveSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'sec-1',
        creationTimestamp: '2026-01-01T00:00:00Z',
        annotations: { [lastAppliedKey]: '{"data":{"token":"c2VjLWFubm90"}}' },
      },
      data: { token: 'c2VjLXRva2Vu' },
    } as KubeObjectInterface;
    const untypedObject = {
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'other-1',
        creationTimestamp: '2026-01-01T00:00:00Z',
        annotations: { [lastAppliedKey]: '{"data":{"token":"b3RoZXItYW5ub3Q="}}' },
      },
      data: { token: 'b3RoZXItdG9rZW4=' },
      stringData: { password: 'plain-untyped-password' },
    } as unknown as KubeObjectInterface;

    const { container } = renderComparison(liveSecret, untypedObject);
    expect(container.textContent).toContain('token: <redacted>');
    expect(container.textContent).toContain('token: <redacted (changed)>');
    expect(container.textContent).toContain('password: <redacted>');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show server-populated fields' }));
    expect(container.textContent).toContain(`${lastAppliedKey}: <redacted>`);
    expect(container.textContent).toContain(`${lastAppliedKey}: <redacted (changed)>`);

    fireEvent.click(screen.getByRole('button', { name: 'Swap sides' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedPatch = writeText.mock.calls[0][0] as string;

    for (const rawValue of [
      'c2VjLWFubm90',
      'c2VjLXRva2Vu',
      'b3RoZXItYW5ub3Q=',
      'b3RoZXItdG9rZW4=',
      'plain-untyped-password',
    ]) {
      expect(container.textContent).not.toContain(rawValue);
      expect(copiedPatch).not.toContain(rawValue);
    }
  });
});
