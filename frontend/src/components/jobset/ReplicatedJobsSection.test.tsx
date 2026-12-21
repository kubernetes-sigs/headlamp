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

import '../../i18n/config';
import { ThemeProvider } from '@mui/material/styles';
import { render, screen } from '@testing-library/react';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ReplicatedJobsSection from './ReplicatedJobsSection';
import { jobSets } from './storyHelper';

const theme = createMuiTheme({ base: 'light', name: 'light' });

function renderSection(resource: any) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <ReplicatedJobsSection resource={resource} />
      </ThemeProvider>
    </TestContext>
  );
}

describe('ReplicatedJobsSection', () => {
  it('lists each replicated job with its replicas, parallelism, completions and containers', () => {
    renderSection(jobSets[0]);

    expect(screen.getByText('Replicated Jobs')).toBeInTheDocument();
    expect(screen.getByText('workers')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('worker (busybox:1.28)')).toBeInTheDocument();
  });

  it('shows replicas as 1 when unset, and a dash for missing fields', () => {
    renderSection({ spec: { replicatedJobs: [{ name: 'driver' }] } });

    expect(screen.getByText('driver')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getAllByText('-')).toHaveLength(3);
  });

  it.each([null, { spec: {} }, { spec: { replicatedJobs: [] } }])(
    'renders nothing when there are no replicated jobs (%j)',
    resource => {
      const { container } = renderSection(resource);
      expect(container).toBeEmptyDOMElement();
    }
  );
});
