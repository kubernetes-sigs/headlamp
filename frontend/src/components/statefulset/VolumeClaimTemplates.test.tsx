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
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PersistentVolumeClaim from '../../lib/k8s/persistentVolumeClaim';
import StatefulSet from '../../lib/k8s/statefulSet';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { claimsForTemplate, VolumeClaimTemplatesSection } from './VolumeClaimTemplates';

vi.mock('../common/Link', () => ({
  default: ({ routeName, params, kubeObject, children }: any) => (
    <a
      href={
        kubeObject
          ? `/pvc/${kubeObject.getNamespace()}/${kubeObject.getName()}`
          : `/${routeName}/${params.name}`
      }
    >
      {children}
    </a>
  ),
}));

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function makeClaim(name: string, phase = 'Bound') {
  return new PersistentVolumeClaim({
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name, namespace: 'default', uid: name, creationTimestamp: '' },
    spec: {},
    status: { phase },
  } as any);
}

function makeStatefulSet(volumeClaimTemplates?: any[]) {
  return new StatefulSet({
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: 'web', namespace: 'default', uid: 'web', creationTimestamp: '' },
    spec: { selector: {}, volumeClaimTemplates },
  } as any);
}

const theme = createMuiTheme({ base: 'light', name: 'light' });

function renderSection(statefulSet: StatefulSet) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <VolumeClaimTemplatesSection statefulSet={statefulSet} />
      </ThemeProvider>
    </TestContext>
  );
}

describe('claimsForTemplate', () => {
  it('matches the claims named after the template and the StatefulSet, sorted by ordinal', () => {
    const claims = [
      makeClaim('data-web-10'),
      makeClaim('data-web-2'),
      makeClaim('data-web-extra'),
      makeClaim('logs-web-0'),
      makeClaim('data-web-backup-0'),
      makeClaim('data-webx-0'),
    ];

    expect(claimsForTemplate(claims, 'data', 'web').map(claim => claim.getName())).toEqual([
      'data-web-2',
      'data-web-10',
    ]);
  });

  it('treats regular expression characters in names literally', () => {
    const claims = [makeClaim('data-web.1-0'), makeClaim('data-webx1-0')];

    expect(claimsForTemplate(claims, 'data', 'web.1').map(claim => claim.getName())).toEqual([
      'data-web.1-0',
    ]);
  });
});

describe('VolumeClaimTemplatesSection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders nothing and lists no claims without volume claim templates', () => {
    const useList = vi
      .spyOn(PersistentVolumeClaim, 'useList')
      .mockReturnValue({ items: [] } as any);

    const { container } = renderSection(makeStatefulSet());

    expect(container).toBeEmptyDOMElement();
    expect(useList).not.toHaveBeenCalled();
  });

  it.each([
    ['no list yet', null],
    ['an empty list', []],
  ])('says the claims are loading until the list arrives (%s)', (_, items) => {
    vi.spyOn(PersistentVolumeClaim, 'useList').mockReturnValue({
      items,
      errors: null,
      isSuccess: false,
    } as any);

    renderSection(makeStatefulSet([{ metadata: { name: 'data' } }]));

    const dataRow = screen.getAllByRole('row').find(row => within(row).queryByText('data'))!;
    expect(within(dataRow).getByText('translation|Loading')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows no claims once an empty list was loaded', () => {
    vi.spyOn(PersistentVolumeClaim, 'useList').mockReturnValue({
      items: [],
      errors: null,
      isSuccess: true,
    } as any);

    renderSection(makeStatefulSet([{ metadata: { name: 'data' } }]));

    const dataRow = screen.getAllByRole('row').find(row => within(row).queryByText('data'))!;
    expect(within(dataRow).queryByText('translation|Loading')).not.toBeInTheDocument();
    expect(within(dataRow).getAllByText('-')).toHaveLength(5);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['no list', null],
    ['an empty list', []],
  ])(
    'keeps the templates and shows the error when the claims cannot be listed (%s)',
    (_, items) => {
      vi.spyOn(PersistentVolumeClaim, 'useList').mockReturnValue({
        items,
        errors: [{ status: 403, message: 'forbidden' }],
        isSuccess: false,
      } as any);

      renderSection(
        makeStatefulSet([{ metadata: { name: 'data' }, spec: { volumeMode: 'Block' } }])
      );

      const dataRow = screen.getAllByRole('row').find(row => within(row).queryByText('data'))!;
      expect(within(dataRow).getByText('Block')).toBeInTheDocument();
      expect(within(dataRow).getByText('translation|Unknown')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'translation|Could not list the persistent volume claims: {{ message }}'
      );
    }
  );

  it('shows each template with the claims the controller created from it', () => {
    vi.spyOn(PersistentVolumeClaim, 'useList').mockReturnValue({
      items: [makeClaim('data-web-1', 'Pending'), makeClaim('data-web-0'), makeClaim('other-0')],
      isSuccess: true,
    } as any);

    renderSection(
      makeStatefulSet([
        {
          metadata: { name: 'data' },
          spec: {
            storageClassName: 'fast',
            accessModes: ['ReadWriteOnce'],
            resources: { requests: { storage: '1Gi' } },
            volumeMode: 'Filesystem',
          },
        },
        { metadata: { name: 'scratch' }, spec: {} },
      ])
    );

    expect(screen.getByText('translation|Volume Claim Templates')).toBeInTheDocument();

    const rows = screen.getAllByRole('row');
    const dataRow = rows.find(row => within(row).queryByText('data'))!;
    expect(within(dataRow).getByRole('link', { name: 'fast' })).toHaveAttribute(
      'href',
      '/storageClass/fast'
    );
    expect(within(dataRow).getByText('ReadWriteOnce')).toBeInTheDocument();
    expect(within(dataRow).getByText('1Gi')).toBeInTheDocument();
    expect(within(dataRow).getByText('Filesystem')).toBeInTheDocument();
    expect(
      within(dataRow)
        .getAllByRole('link')
        .slice(1)
        .map(link => link.textContent)
    ).toEqual(['data-web-0', 'data-web-1']);
    expect(within(dataRow).getByText('Bound')).toBeInTheDocument();
    expect(within(dataRow).getByText('Pending')).toBeInTheDocument();

    const scratchRow = rows.find(row => within(row).queryByText('scratch'))!;
    expect(within(scratchRow).getAllByText('-')).toHaveLength(5);
    expect(within(scratchRow).queryByRole('link')).not.toBeInTheDocument();
  });

  it('looks for claims in the StatefulSet namespace and cluster', () => {
    const useList = vi
      .spyOn(PersistentVolumeClaim, 'useList')
      .mockReturnValue({ items: [] } as any);
    const statefulSet = makeStatefulSet([{ metadata: { name: 'data' } }]);
    statefulSet.cluster = 'prod';

    renderSection(statefulSet);

    expect(useList).toHaveBeenCalledWith({ namespace: 'default', cluster: 'prod' });
  });
});
