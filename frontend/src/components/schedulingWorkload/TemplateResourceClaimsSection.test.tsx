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

import { ThemeProvider } from '@mui/material/styles';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../../App';
import Workload from '../../lib/k8s/schedulingWorkload';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { SCHEDULING_WORKLOAD_DUMMY_DATA } from './storyHelper';
import TemplateResourceClaimsSection from './TemplateResourceClaimsSection';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });
const cluster = 'gpu-cluster';

function renderSection(index: number) {
  const workload = new Workload(SCHEDULING_WORKLOAD_DUMMY_DATA[index], cluster);
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <TemplateResourceClaimsSection templates={workload.podGroupTemplates} workload={workload} />
      </ThemeProvider>
    </TestContext>
  );
}

function row(name: string) {
  return within(screen.getByRole('cell', { name }).closest('tr') as HTMLElement);
}

describe('TemplateResourceClaimsSection', () => {
  it('links a claim generated from a template to the template', () => {
    renderSection(0);

    const claim = row('shared-gpus');
    expect(claim.getByText('workers')).toBeInTheDocument();
    expect(claim.getByRole('link', { name: 'Template: gang-gpus' })).toHaveAttribute(
      'href',
      `/c/${cluster}/resourceclaimtemplates/default/gang-gpus`
    );
  });

  it('links a claim that names an existing ResourceClaim to the claim', () => {
    renderSection(0);

    const claim = row('dataset-cache');
    expect(claim.getByRole('link', { name: 'training-dataset-cache' })).toHaveAttribute(
      'href',
      `/c/${cluster}/resourceclaims/default/training-dataset-cache`
    );
    expect(claim.getByText('Claim')).toBeInTheDocument();
  });

  it('renders nothing when no template has resource claims', () => {
    const { container } = renderSection(1);

    expect(container).toBeEmptyDOMElement();
  });
});
