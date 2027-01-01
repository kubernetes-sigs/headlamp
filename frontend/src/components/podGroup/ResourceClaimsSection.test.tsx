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
import PodGroup, { type KubePodGroup } from '../../lib/k8s/podGroup';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import PodGroupResourceClaimsSection from './ResourceClaimsSection';
import { POD_GROUP_DUMMY_DATA } from './storyHelper';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });
const cluster = 'gpu-cluster';

function renderSection(data: KubePodGroup) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <PodGroupResourceClaimsSection podGroup={new PodGroup(data, cluster)} />
      </ThemeProvider>
    </TestContext>
  );
}

function row(name: string) {
  return screen.getByRole('cell', { name }).closest('tr') as HTMLElement;
}

describe('PodGroupResourceClaimsSection', () => {
  it('links a template claim to the claim generated for the group and to its template', () => {
    renderSection(POD_GROUP_DUMMY_DATA[0]);

    const claim = within(row('shared-gpus'));
    expect(
      claim.getByRole('link', { name: 'training-job-workers-shared-gpus-x7k2p' })
    ).toHaveAttribute(
      'href',
      `/c/${cluster}/resourceclaims/default/training-job-workers-shared-gpus-x7k2p`
    );
    expect(claim.getByRole('link', { name: 'Template: gang-gpus' })).toHaveAttribute(
      'href',
      `/c/${cluster}/resourceclaimtemplates/default/gang-gpus`
    );
  });

  it('links a claim that names an existing ResourceClaim', () => {
    renderSection(POD_GROUP_DUMMY_DATA[0]);

    const claim = within(row('dataset-cache'));
    expect(claim.getByRole('link', { name: 'training-dataset-cache' })).toHaveAttribute(
      'href',
      `/c/${cluster}/resourceclaims/default/training-dataset-cache`
    );
    expect(claim.getByText('Claim')).toBeInTheDocument();
  });

  it('says when the claim of a template has not been generated yet', () => {
    renderSection(POD_GROUP_DUMMY_DATA[0]);

    expect(within(row('scratch')).getByText('Not generated yet')).toBeInTheDocument();
  });

  it('renders nothing when the group has no resource claims', () => {
    const { container } = renderSection(POD_GROUP_DUMMY_DATA[1]);

    expect(container).toBeEmptyDOMElement();
  });
});
