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

import { render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackendTLSPolicy from '../../lib/k8s/backendTLSPolicy';
import BackendTLSPolicyDetails from './BackendTLSPolicyDetails';

const { captured } = vi.hoisted(() => ({
  captured: {
    policy: null as BackendTLSPolicy | null,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('|').at(-1) }),
}));

vi.mock('react-router-dom', () => ({
  useParams: () => ({ namespace: 'default', name: 'example-policy' }),
}));

vi.mock('../common/EmptyContent', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../common/LabelListItem', () => ({
  default: ({ labels }: { labels: string[] }) => (
    <ul>
      {labels.map(label => (
        <li key={label}>{label}</li>
      ))}
    </ul>
  ),
}));

vi.mock('../common/SectionBox', () => ({
  default: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: ({
    extraSections,
  }: {
    extraSections?: (
      item: BackendTLSPolicy | null
    ) => Array<{ id: string; section: React.ReactNode }>;
  }) => {
    const sections = extraSections ? extraSections(captured.policy) : [];
    return (
      <div>
        {sections?.map(entry => (
          <div data-section-id={entry.id} key={entry.id}>
            {entry.section}
          </div>
        ))}
      </div>
    );
  },
}));

describe('BackendTLSPolicyDetails', () => {
  beforeEach(() => {
    captured.policy = null;
  });

  it('renders targets, hostname, and CA certificate references when populated', () => {
    captured.policy = new BackendTLSPolicy({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'BackendTLSPolicy',
      metadata: { name: 'example-policy', namespace: 'default', uid: 'policy-uid' },
      spec: {
        targetRefs: [{ group: '', kind: 'Service', name: 'backend-svc', sectionName: 'https' }],
        validation: {
          hostname: 'api.example.com',
          caCertificateRefs: [{ group: '', kind: 'ConfigMap', name: 'ca-bundle' }],
        },
      },
    } as any);

    render(<BackendTLSPolicyDetails />);

    expect(screen.getByText('Service (backend-svc:https)')).toBeInTheDocument();
    expect(screen.getByText('Hostname: api.example.com')).toBeInTheDocument();
    expect(screen.getByText('ConfigMap (ca-bundle)')).toBeInTheDocument();
  });

  it('does not throw when caCertificateRefs is omitted and renders wellKnownCACertificates', () => {
    captured.policy = new BackendTLSPolicy({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'BackendTLSPolicy',
      metadata: { name: 'system-ca-policy', namespace: 'default', uid: 'policy-uid-2' },
      spec: {
        targetRefs: [{ group: '', kind: 'Service', name: 'api-svc' }],
        validation: {
          hostname: 'internal.example.com',
          wellKnownCACertificates: 'System',
        },
      },
    } as any);

    render(<BackendTLSPolicyDetails />);

    expect(screen.getByText('Service (api-svc)')).toBeInTheDocument();
    expect(screen.getByText('Hostname: internal.example.com')).toBeInTheDocument();
    expect(screen.getByText('Well-known CA Certificates: System')).toBeInTheDocument();
  });

  it('renders empty states when spec and validation settings are omitted', () => {
    captured.policy = new BackendTLSPolicy({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'BackendTLSPolicy',
      metadata: { name: 'empty-policy', namespace: 'default', uid: 'policy-uid-3' },
    } as any);

    render(<BackendTLSPolicyDetails />);

    expect(screen.getByText('No targets defined')).toBeInTheDocument();
    expect(screen.getByText('No validation settings')).toBeInTheDocument();
  });
});
