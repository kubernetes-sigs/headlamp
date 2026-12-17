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
import { fireEvent, render, screen } from '@testing-library/react';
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

describe('ResourceComparison', () => {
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
});
