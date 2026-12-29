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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import DaemonSet from '../../../lib/k8s/daemonSet';
import Deployment from '../../../lib/k8s/deployment';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { RestartButton } from './RestartButton';
import RestartMultipleButton from './RestartMultipleButton';
import { usesOnDeleteStrategy } from './restartStrategy';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (key.split('|')[1] || key).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) =>
        String(options?.[name] ?? '')
      ),
  }),
}));
const { MockKubeObject } = vi.hoisted(() => {
  class MockKubeObject {
    jsonData: any;

    constructor(data: any) {
      this.jsonData = data;
    }

    get kind() {
      return this.jsonData?.kind;
    }

    static kind = '';

    static isClassOf(maybeInstance: any) {
      return maybeInstance?.kind === this.kind;
    }

    _class() {
      return this.constructor as any;
    }

    get metadata() {
      return this.jsonData?.metadata;
    }

    get spec() {
      return this.jsonData?.spec;
    }

    getName() {
      return this.jsonData?.metadata?.name ?? '';
    }

    get cluster() {
      return '';
    }
  }

  return { MockKubeObject };
});

vi.mock('../../../lib/k8s/KubeObject', () => ({
  KubeObject: MockKubeObject,
}));

vi.mock('../../../lib/k8s/deployment', () => {
  class Deployment extends MockKubeObject {
    static kind = 'Deployment';
  }

  return {
    default: Deployment,
    __esModule: true,
  };
});

vi.mock('../../../lib/k8s/statefulSet', () => {
  class StatefulSet extends MockKubeObject {
    static kind = 'StatefulSet';
  }

  return {
    default: StatefulSet,
    __esModule: true,
  };
});

vi.mock('../../../lib/k8s/daemonSet', () => {
  class DaemonSet extends MockKubeObject {
    static kind = 'DaemonSet';
  }

  return {
    default: DaemonSet,
    __esModule: true,
  };
});

const mockDispatch = vi.fn();

vi.mock('react-redux', async importOriginal => {
  const actual = await importOriginal<typeof import('react-redux')>();
  return {
    ...actual,
    useDispatch: Object.assign(() => mockDispatch, {
      withTypes: () => () => mockDispatch,
    }),
  };
});

vi.mock('react-router', async importOriginal => {
  const actual = await importOriginal<typeof import('react-router')>();
  return {
    ...actual,
    useLocation: () => ({
      pathname: '/workloads',
    }),
  };
});

describe('RestartButton', () => {
  it('requests authorization using the patch verb', async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });

    const deployment = new Deployment({
      kind: 'Deployment',
      metadata: {
        name: 'nginx',
        namespace: 'default',
      },
    } as any);
    const getAuthorizationMock = vi.fn(async (verb: string) => ({
      status: {
        allowed: verb === 'patch',
        reason: verb === 'patch' ? 'Allowed' : 'Forbidden',
      },
    }));

    deployment.getAuthorization = getAuthorizationMock;
    render(
      <QueryClientProvider client={queryClient}>
        <RestartButton item={deployment} />
      </QueryClientProvider>
    );

    await waitFor(() => {
      const verbs = getAuthorizationMock.mock.calls.map(([verb]) => verb);
      expect(verbs).toContain('patch');
      expect(verbs).not.toContain('update');
    });
  });
});

function makeItem(Class: any, kind: string, name: string, updateStrategy?: string) {
  const item = new Class({
    kind,
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    spec: updateStrategy ? { updateStrategy: { type: updateStrategy } } : {},
  } as any);
  item.getAuthorization = vi.fn(async () => ({ status: { allowed: true } }));
  return item;
}

function renderWithQueryClient(ui: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('usesOnDeleteStrategy', () => {
  it.each([
    ['StatefulSet', StatefulSet, 'OnDelete', true],
    ['DaemonSet', DaemonSet, 'OnDelete', true],
    ['StatefulSet', StatefulSet, 'RollingUpdate', false],
    ['DaemonSet', DaemonSet, undefined, false],
    ['Deployment', Deployment, undefined, false],
  ])('%s with %s update strategy', (kind, Class, strategy, expected) => {
    expect(usesOnDeleteStrategy(makeItem(Class, kind, 'x', strategy))).toBe(expected);
  });
});

describe('RestartButton OnDelete warning', () => {
  it('warns that the pods of an OnDelete DaemonSet are not replaced', async () => {
    renderWithQueryClient(
      <RestartButton item={makeItem(DaemonSet, 'DaemonSet', 'agent', 'OnDelete')} />
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));

    expect(screen.getByText('Are you sure you want to restart agent?')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'agent uses the OnDelete update strategy, so its pods are not replaced. ' +
        'Each pod restarts only when you delete it.'
    );
  });

  it('does not warn for a RollingUpdate StatefulSet', async () => {
    renderWithQueryClient(
      <RestartButton item={makeItem(StatefulSet, 'StatefulSet', 'db', 'RollingUpdate')} />
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));

    expect(screen.getByText('Are you sure you want to restart db?')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('RestartMultipleButton OnDelete warning', () => {
  it('names only the selected items that use OnDelete', () => {
    render(
      <MemoryRouter>
        <RestartMultipleButton
          items={[
            makeItem(Deployment, 'Deployment', 'web'),
            makeItem(DaemonSet, 'DaemonSet', 'agent', 'OnDelete'),
            makeItem(StatefulSet, 'StatefulSet', 'db', 'OnDelete'),
          ]}
        />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restart items' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'agent, db use the OnDelete update strategy, so their pods are not replaced.'
    );
  });

  it('uses the singular warning when only one selected item uses OnDelete', () => {
    render(
      <MemoryRouter>
        <RestartMultipleButton
          items={[
            makeItem(Deployment, 'Deployment', 'web'),
            makeItem(DaemonSet, 'DaemonSet', 'agent', 'OnDelete'),
          ]}
        />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restart items' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'agent uses the OnDelete update strategy, so its pods are not replaced. ' +
        'Each pod restarts only when you delete it.'
    );
  });
});
