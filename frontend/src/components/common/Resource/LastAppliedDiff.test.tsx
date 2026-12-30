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
import { LAST_APPLIED_ANNOTATION } from './lastAppliedConfiguration';
import LastAppliedDiff from './LastAppliedDiff';

const theme = createMuiTheme({ name: 'light', base: 'light' });

const applied = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { annotations: {}, name: 'app-config', namespace: 'default' },
  data: { LOG_LEVEL: 'info' },
};

function makeConfigMap(
  data: Record<string, string>,
  annotation: string | null = JSON.stringify(applied)
): KubeObjectInterface {
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: 'app-config',
      namespace: 'default',
      uid: 'abc',
      resourceVersion: '42',
      creationTimestamp: '2025-01-01T00:00:00Z',
      annotations: annotation ? { [LAST_APPLIED_ANNOTATION]: annotation } : undefined,
    },
    data,
  } as KubeObjectInterface;
}

function renderDiff(item: KubeObjectInterface) {
  return render(
    <ThemeProvider theme={theme}>
      <TestContext>
        <LastAppliedDiff item={item} />
      </TestContext>
    </ThemeProvider>
  );
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

describe('LastAppliedDiff', () => {
  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
  });

  it('renders nothing without the annotation', () => {
    const { container } = renderDiff(makeConfigMap({ LOG_LEVEL: 'info' }, null));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the annotation is invalid', () => {
    const { container } = renderDiff(makeConfigMap({ LOG_LEVEL: 'info' }, '{not json'));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows in sync when the live object matches', () => {
    renderDiff(makeConfigMap({ LOG_LEVEL: 'info' }));
    expect(screen.getByText('In sync with the last applied configuration')).toBeInTheDocument();
  });

  it('shows the number of differing fields', () => {
    renderDiff(makeConfigMap({ LOG_LEVEL: 'debug' }));
    expect(
      screen.getByText('1 field differs from the last applied configuration')
    ).toBeInTheDocument();
  });

  it('shows that objects applied in another API version cannot be compared', () => {
    const widget = (apiVersion: string, annotations?: Record<string, string>) =>
      ({
        apiVersion,
        kind: 'Widget',
        metadata: { name: 'big', namespace: 'default', annotations },
        spec: { size: 3 },
      } as KubeObjectInterface);
    const live = widget('example.com/v1alpha1', {
      [LAST_APPLIED_ANNOTATION]: JSON.stringify(widget('example.com/v1')),
    });

    renderDiff(live);

    expect(
      screen.getByText(
        'This object was applied as example.com/v1 and is shown as example.com/v1alpha1, so it cannot be compared with the last applied configuration.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/In sync|differs? from the last applied/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show diff' })).not.toBeInTheDocument();
  });

  it('still compares an autoscaling/v1 HPA fetched as autoscaling/v2', () => {
    const appliedHpa = {
      apiVersion: 'autoscaling/v1',
      kind: 'HorizontalPodAutoscaler',
      metadata: { name: 'web', namespace: 'default' },
      spec: { maxReplicas: 3, targetCPUUtilizationPercentage: 60 },
    };
    const liveHpa = {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: {
        name: 'web',
        namespace: 'default',
        uid: 'abc',
        creationTimestamp: '2025-01-01T00:00:00Z',
        annotations: { [LAST_APPLIED_ANNOTATION]: JSON.stringify(appliedHpa) },
      },
      spec: {
        maxReplicas: 3,
        metrics: [
          {
            type: 'Resource',
            resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 60 } },
          },
        ],
      },
    } as KubeObjectInterface;

    renderDiff(liveHpa);

    expect(screen.getByText('In sync with the last applied configuration')).toBeInTheDocument();
  });

  it('shows the GitHub-style diff on demand, with server fields stripped', () => {
    const { container } = renderDiff(makeConfigMap({ LOG_LEVEL: 'debug', EXTRA: 'added' }));
    expect(screen.queryByRole('table', { name: 'Resource YAML diff' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show diff' }));

    expect(screen.getByRole('table', { name: 'Resource YAML diff' })).toBeInTheDocument();
    expect(screen.getByText('Last applied')).toBeInTheDocument();
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(container.textContent).toContain('LOG_LEVEL: info');
    expect(container.textContent).toContain('LOG_LEVEL: debug');
    // Fields only in the live object are hidden by default.
    expect(container.textContent).not.toContain('EXTRA');
    for (const serverField of ['uid', 'resourceVersion', 'creationTimestamp', 'last-applied']) {
      expect(container.textContent).not.toContain(serverField);
    }

    fireEvent.click(screen.getByRole('checkbox', { name: 'Only show applied fields' }));
    expect(container.textContent).toContain('EXTRA: added');

    fireEvent.click(screen.getByRole('button', { name: 'Hide diff' }));
    expect(screen.queryByRole('table', { name: 'Resource YAML diff' })).not.toBeInTheDocument();
  });

  it('redacts Secret data and stringData in diff output and copied patch while flagging changes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const appliedSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'creds', namespace: 'default' },
      data: { same: 'YWJj\nZGVm', token: 'b2xkLXRva2Vu' },
      stringData: { password: 'old-plain-password' },
    };
    const liveSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'sec-1',
        resourceVersion: '7',
        creationTimestamp: '2025-01-01T00:00:00Z',
        annotations: { [LAST_APPLIED_ANNOTATION]: JSON.stringify(appliedSecret) },
      },
      data: {
        same: 'YWJjZGVm',
        token: 'b2xkLXRva2Vu',
        password: 'bmV3LXBsYWluLXBhc3N3b3Jk',
        extra: 'ZXh0cmEtc2VjcmV0',
      },
    } as KubeObjectInterface;

    const { container } = renderDiff(liveSecret);
    expect(
      screen.getByText('1 field differs from the last applied configuration')
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show diff' }));
    expect(container.textContent).toContain('same: <redacted>');
    expect(container.textContent).toContain('token: <redacted>');
    expect(container.textContent).toContain('password: <redacted>');
    expect(container.textContent).toContain('password: <redacted (changed)>');
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('\u22121')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Only show applied fields' }));
    expect(container.textContent).toContain('extra: <redacted>');

    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedPatch = writeText.mock.calls[0][0] as string;
    expect(copiedPatch).toContain('-  password: <redacted>');
    expect(copiedPatch).toContain('+  password: <redacted (changed)>');
    expect(copiedPatch).toContain('+  extra: <redacted>');
    expect(copiedPatch).toContain('   same: <redacted>');

    for (const secretValue of [
      'YWJj',
      'ZGVm',
      'YWJjZGVm',
      'b2xkLXRva2Vu',
      'old-plain-password',
      'bmV3LXBsYWluLXBhc3N3b3Jk',
      'ZXh0cmEtc2VjcmV0',
    ]) {
      expect(container.textContent).not.toContain(secretValue);
      expect(copiedPatch).not.toContain(secretValue);
    }
  });

  it('redacts Secret values in diff and clipboard when last-applied omits type metadata', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const incompleteApplied = {
      data: { token: 'b2xkLXRva2Vu' },
      stringData: { password: 'old-plain-password' },
    };
    const liveSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'sec-2',
        resourceVersion: '8',
        creationTimestamp: '2025-01-01T00:00:00Z',
        annotations: { [LAST_APPLIED_ANNOTATION]: JSON.stringify(incompleteApplied) },
      },
      data: {
        token: 'bmV3LXRva2Vu',
        extra: 'ZXh0cmEtc2VjcmV0',
      },
    } as KubeObjectInterface;

    const { container } = renderDiff(liveSecret);
    fireEvent.click(screen.getByRole('button', { name: 'Show diff' }));

    // Default onlyAppliedFields=true strips live apiVersion/kind during projection.
    expect(container.textContent).toContain('token: <redacted>');
    expect(container.textContent).toContain('token: <redacted (changed)>');
    expect(container.textContent).toContain('password: <redacted>');

    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedDefault = writeText.mock.calls[0][0] as string;

    fireEvent.click(screen.getByRole('checkbox', { name: 'Only show applied fields' }));
    expect(container.textContent).toContain('extra: <redacted>');

    fireEvent.click(screen.getByRole('button', { name: /Copy diff|Copied!/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    const copiedAllFields = writeText.mock.calls[1][0] as string;

    for (const secretValue of [
      'b2xkLXRva2Vu',
      'old-plain-password',
      'bmV3LXRva2Vu',
      'ZXh0cmEtc2VjcmV0',
    ]) {
      expect(container.textContent).not.toContain(secretValue);
      expect(copiedDefault).not.toContain(secretValue);
      expect(copiedAllFields).not.toContain(secretValue);
    }
  });

  it('redacts Secret values when last-applied declares a different kind', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const mismatchedApplied = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      data: { token: 'b2xkLXRva2Vu' },
    };
    const liveSecret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'creds',
        namespace: 'default',
        uid: 'sec-3',
        creationTimestamp: '2025-01-01T00:00:00Z',
        annotations: { [LAST_APPLIED_ANNOTATION]: JSON.stringify(mismatchedApplied) },
      },
      data: { token: 'bmV3LXRva2Vu' },
    } as KubeObjectInterface;

    const { container } = renderDiff(liveSecret);
    fireEvent.click(screen.getByRole('button', { name: 'Show diff' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedPatch = writeText.mock.calls[0][0] as string;

    expect(container.textContent).toContain('token: <redacted>');
    expect(container.textContent).toContain('token: <redacted (changed)>');
    for (const secretValue of ['b2xkLXRva2Vu', 'bmV3LXRva2Vu']) {
      expect(container.textContent).not.toContain(secretValue);
      expect(copiedPatch).not.toContain(secretValue);
    }
  });
});
