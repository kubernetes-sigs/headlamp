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

import { render } from '@testing-library/react';
import * as __rstestActual0 from 'react-i18next' with { rstest: 'importActual' };
import Namespace from '../../lib/k8s/namespace';
import NamespacesList from './List';

const { mockResourceListView } = rstest.hoisted(() => ({
  mockResourceListView: testRunner.fn(),
}));

rstest.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);

    return null;
  },
}));

rstest.mock('react-i18next', () => ({
  ...(__rstestActual0),
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('NamespacesList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('handles a namespace without status', () => {
    render(<NamespacesList />);

    const namespace = new Namespace({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'new-namespace', uid: '1' },
    } as any);
    const statusColumn = mockResourceListView.mock.calls[0][0].columns.find(
      (column: any) => column.id === 'status'
    );

    expect(statusColumn.getValue(namespace)).toBe('');
    expect(statusColumn.render(namespace).props.phase).toBeUndefined();
  });
});
