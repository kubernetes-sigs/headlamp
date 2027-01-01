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

import { render } from '@testing-library/react';
import React from 'react';
import Deployment from '../../../lib/k8s/deployment';
import { TestContext } from '../../../test';
import { RollbackButton } from './RollbackButton';

const { mockAuthVisible } = vi.hoisted(() => ({ mockAuthVisible: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.replace('translation|', '') }),
}));

vi.mock('./AuthVisible', () => ({
  __esModule: true,
  default: (props: { children: React.ReactNode }) => {
    mockAuthVisible(props);
    return <>{props.children}</>;
  },
}));

vi.mock('./RollbackDialog', () => ({
  __esModule: true,
  default: () => null,
}));

describe('RollbackButton', () => {
  beforeEach(() => {
    mockAuthVisible.mockClear();
  });

  it('checks the patch verb, which rollback() uses to change the resource', () => {
    const deployment = new Deployment({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: 'web',
        namespace: 'default',
        uid: 'web-uid',
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      spec: { selector: { matchLabels: { app: 'web' } }, template: {} },
      status: {},
    } as any);

    render(
      <TestContext>
        <RollbackButton item={deployment} />
      </TestContext>
    );

    expect(mockAuthVisible).toHaveBeenCalled();
    const authProps = mockAuthVisible.mock.calls[0][0];
    expect(authProps.authVerb).toBe('patch');
    expect(authProps.item).toBe(deployment);
  });
});
