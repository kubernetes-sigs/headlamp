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
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storeClusterSettings } from '../../helpers/clusterSettings';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import { SelectedClustersContext } from '../../lib/k8s/SelectedClustersContext';
import { TestContext } from '../../test';
import {
  ClusterGroupErrorMessage,
  ClusterGroupErrorMessageProps,
} from './ClusterGroupErrorMessage';

function renderErrorMessage(
  props: ClusterGroupErrorMessageProps = {},
  selectedClusters: string[] = ['cluster-a']
) {
  return render(
    <TestContext>
      <SelectedClustersContext.Provider value={selectedClusters}>
        <ClusterGroupErrorMessage {...props} />
      </SelectedClustersContext.Provider>
    </TestContext>
  );
}

const HINT =
  'Headlamp is requesting resources across the whole cluster. If you only have access to ' +
  'some namespaces, list them under Allowed namespaces in the cluster settings.';

function renderForbidden() {
  return renderErrorMessage({
    errors: [
      new ApiError('forbidden', { status: 403, cluster: 'cluster-a', namespacedResource: true }),
    ],
  });
}

describe('ClusterGroupErrorMessage', () => {
  it('renders nothing when errors and watchErrors are empty or absent', () => {
    const { container, rerender } = renderErrorMessage({});
    expect(container).toBeEmptyDOMElement();

    rerender(
      <TestContext>
        <SelectedClustersContext.Provider value={['cluster-a']}>
          <ClusterGroupErrorMessage errors={null} watchErrors={[]} />
        </SelectedClustersContext.Provider>
      </TestContext>
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <TestContext>
        <SelectedClustersContext.Provider value={['cluster-a']}>
          <ClusterGroupErrorMessage errors={[]} watchErrors={[]} />
        </SelectedClustersContext.Provider>
      </TestContext>
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders status-specific titles and severities for fetch errors', () => {
    renderErrorMessage({
      errors: [
        new ApiError('Server error', { status: 500, cluster: 'cluster-a' }),
        new ApiError('Forbidden', { status: 403, cluster: 'cluster-a' }),
        new ApiError('Missing', { status: 404, cluster: 'cluster-a' }),
      ],
    });

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(3);

    expect(screen.getByText('Failed to load resources')).toBeInTheDocument();
    expect(
      screen.getByText("You don't have permissions to view this resource")
    ).toBeInTheDocument();
    expect(screen.getByText('Resource not found')).toBeInTheDocument();

    expect(alerts[0]).toHaveClass('MuiAlert-standardWarning');
    expect(alerts[1]).toHaveClass('MuiAlert-standardInfo');
    expect(alerts[2]).toHaveClass('MuiAlert-standardWarning');
  });

  it('toggles details visibility when clicking Show details and Hide details', async () => {
    const user = userEvent.setup();
    renderErrorMessage({
      errors: [new ApiError('Connection timed out', { status: 504, cluster: 'cluster-a' })],
    });

    expect(screen.queryByText('Connection timed out')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByText('Connection timed out')).toBeInTheDocument();
    expect(screen.queryByText(/Cluster:/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByText('Connection timed out')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show details' })).toBeInTheDocument();
  });

  it('shows the cluster name in expanded details only when multiple clusters are selected', async () => {
    const user = userEvent.setup();
    renderErrorMessage(
      {
        errors: [new ApiError('Cluster unreachable', { status: 503, cluster: 'prod-east' })],
      },
      ['prod-east', 'prod-west']
    );

    await user.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByText('Cluster: prod-east')).toBeInTheDocument();
    expect(screen.getByText('Cluster unreachable')).toBeInTheDocument();
  });

  it('renders watchErrors inline with optional cluster and namespace scope', () => {
    const { rerender } = renderErrorMessage(
      {
        watchErrors: [
          new ApiError('Watch stream closed', { cluster: 'cluster-a', namespace: 'default' }),
          new ApiError('Global watch failed', { cluster: 'cluster-a' }),
        ],
      },
      ['cluster-a']
    );

    expect(screen.queryByRole('button', { name: 'Show details' })).not.toBeInTheDocument();
    expect(screen.getByText('default · Watch stream closed')).toBeInTheDocument();
    expect(screen.getByText('Global watch failed')).toBeInTheDocument();

    rerender(
      <TestContext>
        <SelectedClustersContext.Provider value={['cluster-a', 'cluster-b']}>
          <ClusterGroupErrorMessage
            watchErrors={[
              new ApiError('Watch stream closed', { cluster: 'cluster-a', namespace: 'default' }),
              new ApiError('Cluster watch failed', { cluster: 'cluster-b' }),
            ]}
          />
        </SelectedClustersContext.Provider>
      </TestContext>
    );

    expect(screen.getByText('cluster-a · default · Watch stream closed')).toBeInTheDocument();
    expect(screen.getByText('cluster-b · Cluster watch failed')).toBeInTheDocument();
  });

  it('deduplicates identical error instances and keeps fetch errors over watch errors', () => {
    const sharedError = new ApiError('Shared failure', { status: 500, cluster: 'cluster-a' });
    const watchOnlyError = new ApiError('Watch-only failure', {
      cluster: 'cluster-a',
      namespace: 'kube-system',
    });

    renderErrorMessage({
      errors: [sharedError, sharedError],
      watchErrors: [sharedError, watchOnlyError, watchOnlyError],
    });

    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.getByText('Failed to load resources')).toBeInTheDocument();
    expect(screen.getByText('kube-system · Watch-only failure')).toBeInTheDocument();
  });

  describe('namespace scoping hint', () => {
    beforeEach(() => localStorage.clear());
    afterEach(() => localStorage.clear());

    it('offers the namespace scoping hint when nothing narrows the requests', () => {
      renderForbidden();

      expect(screen.getByText(HINT, { exact: false })).toBeInTheDocument();
    });

    it('stays quiet when the allowed namespaces are already listed', () => {
      storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });

      renderForbidden();

      expect(screen.queryByText(HINT, { exact: false })).not.toBeInTheDocument();
    });

    // The request layer scopes lists by the selector too, so claiming the whole cluster was
    // asked for would be untrue, and would point at a setting that is already filled in.
    it('stays quiet when a namespaces selector is configured', () => {
      storeClusterSettings('cluster-a', { allowedNamespacesSelector: 'team=frontend' });

      renderForbidden();

      expect(screen.queryByText(HINT, { exact: false })).not.toBeInTheDocument();
    });

    // A page may list given namespaces itself, as the project details do, without setting the
    // namespace filter. Such a request did not ask the whole cluster.
    it('does not offer the hint when the forbidden request named its namespace', () => {
      renderErrorMessage({
        errors: [
          new ApiError('forbidden', {
            status: 403,
            cluster: 'cluster-a',
            namespace: 'team-a',
            namespacedResource: true,
          }),
        ],
      });

      expect(screen.queryByText(HINT, { exact: false })).not.toBeInTheDocument();
    });

    it('does not offer the hint for a cluster scoped resource', () => {
      renderErrorMessage({
        errors: [new ApiError('forbidden', { status: 403, namespacedResource: false })],
      });

      expect(screen.queryByText(HINT, { exact: false })).not.toBeInTheDocument();
    });

    // A list page may show a namespaced and a cluster scoped kind together, as the roles
    // and role bindings pages do, so the scope is read from each error rather than the page.
    it('offers the hint when the forbidden list of a mixed page is the namespaced one', () => {
      renderErrorMessage({
        errors: [
          new ApiError('unavailable', { status: 503, namespacedResource: false }),
          new ApiError('forbidden', {
            status: 403,
            cluster: 'cluster-a',
            namespacedResource: true,
          }),
        ],
      });

      expect(screen.getByText(HINT, { exact: false })).toBeInTheDocument();
    });

    it('does not offer the hint when only the cluster scoped list of a mixed page is forbidden', () => {
      renderErrorMessage({
        errors: [
          new ApiError('forbidden', { status: 403, namespacedResource: false }),
          new ApiError('unavailable', { status: 503, namespacedResource: true }),
        ],
      });

      expect(screen.queryByText(HINT, { exact: false })).not.toBeInTheDocument();
    });
  });
});
