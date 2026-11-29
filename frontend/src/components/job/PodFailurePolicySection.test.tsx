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
import { describe, expect, it } from 'vitest';
import App from '../../App';
import Job, { type KubeJob } from '../../lib/k8s/job';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import JobPodFailurePolicySection from './PodFailurePolicySection';
import { JOB_COMPLETE, JOB_WITH_POD_FAILURE_POLICY } from './storyHelper';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

function renderSection(data: KubeJob) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <JobPodFailurePolicySection job={new Job(data, 'test-cluster')} />
      </ThemeProvider>
    </TestContext>
  );
}

function rows() {
  // The first row holds the column headers.
  return screen.getAllByRole('row').slice(1);
}

describe('JobPodFailurePolicySection', () => {
  it('lists the rules in the order they are checked', () => {
    renderSection(JOB_WITH_POD_FAILURE_POLICY as KubeJob);

    expect(screen.getByText('Pod Failure Policy')).toBeInTheDocument();
    expect(rows().map(row => within(row).getAllByRole('cell')[1].textContent)).toEqual([
      'FailJob',
      'Ignore',
      'Count',
    ]);
    expect(within(rows()[0]).getAllByRole('cell')[0]).toHaveTextContent('1');
  });

  it('shows the container and the exit codes of an exit code rule', () => {
    renderSection(JOB_WITH_POD_FAILURE_POLICY as KubeJob);

    const failJob = within(rows()[0]);
    expect(failJob.getByText('hello')).toBeInTheDocument();
    expect(failJob.getByText('Exit code is one of 42')).toBeInTheDocument();
  });

  it('says that a rule without a container name checks every container', () => {
    renderSection(JOB_WITH_POD_FAILURE_POLICY as KubeJob);

    const count = within(rows()[2]);
    expect(count.getByText('All containers')).toBeInTheDocument();
    expect(count.getByText('Exit code is not one of 0, 1')).toBeInTheDocument();
  });

  it('shows the conditions of a pod condition rule, with True as the default status', () => {
    renderSection(JOB_WITH_POD_FAILURE_POLICY as KubeJob);

    const ignore = within(rows()[1]);
    expect(ignore.getByText('Pod condition DisruptionTarget: True')).toBeInTheDocument();
    expect(ignore.getByText('-')).toBeInTheDocument();
  });

  it('renders nothing when the Job has no pod failure policy', () => {
    const { container } = renderSection(JOB_COMPLETE as KubeJob);

    expect(container).toBeEmptyDOMElement();
  });
});
