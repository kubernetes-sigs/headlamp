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
import { render, screen } from '@testing-library/react';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import PodFailurePolicySection, { describePodFailurePolicyMatch } from './PodFailurePolicySection';

const fakeJobWithPolicy: any = {
  kind: 'Job',
  metadata: { name: 'test-job', namespace: 'default' },
  spec: {
    podFailurePolicy: {
      rules: [
        {
          action: 'FailJob',
          onExitCodes: { containerName: 'main', operator: 'In', values: [42] },
        },
        {
          action: 'Ignore',
          onPodConditions: [{ type: 'DisruptionTarget' }],
        },
      ],
    },
  },
};

describe('describePodFailurePolicyMatch', () => {
  it('includes the container name and exit codes', () => {
    expect(
      describePodFailurePolicyMatch({
        action: 'FailJob',
        onExitCodes: { containerName: 'main', operator: 'In', values: [42] },
      })
    ).toBe('container "main", exit codes In [42]');
  });

  it('omits the container name when it is not set', () => {
    expect(
      describePodFailurePolicyMatch({
        action: 'Count',
        onExitCodes: { operator: 'NotIn', values: [0, 1] },
      })
    ).toBe('exit codes NotIn [0, 1]');
  });

  it('lists pod conditions, with status when set', () => {
    expect(
      describePodFailurePolicyMatch({
        action: 'Ignore',
        onPodConditions: [{ type: 'DisruptionTarget' }, { type: 'Ready', status: 'False' }],
      })
    ).toBe('pod conditions: DisruptionTarget, Ready = False');
  });

  it('returns an empty string when a rule matches nothing', () => {
    expect(describePodFailurePolicyMatch({ action: 'FailJob' })).toBe('');
  });
});

describe('PodFailurePolicySection', () => {
  it('lists the rules in order with their action and match criteria', () => {
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'light', base: 'light' })}>
          <PodFailurePolicySection job={fakeJobWithPolicy} />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Pod Failure Policy')).toBeInTheDocument();
    expect(screen.getByText('FailJob')).toBeInTheDocument();
    expect(screen.getByText('container "main", exit codes In [42]')).toBeInTheDocument();
    expect(screen.getByText('Ignore')).toBeInTheDocument();
    expect(screen.getByText('pod conditions: DisruptionTarget')).toBeInTheDocument();
  });

  it('renders nothing when the job has no pod failure policy', () => {
    const { container } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'light', base: 'light' })}>
          <PodFailurePolicySection job={{ spec: {} } as any} />
        </ThemeProvider>
      </TestContext>
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the policy has no rules', () => {
    const { container } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'light', base: 'light' })}>
          <PodFailurePolicySection job={{ spec: { podFailurePolicy: { rules: [] } } } as any} />
        </ThemeProvider>
      </TestContext>
    );

    expect(container).toBeEmptyDOMElement();
  });
});
