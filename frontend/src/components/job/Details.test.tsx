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

import { act, render } from '@testing-library/react';
import React from 'react';
import { TestContext } from '../../test';
import JobDetails from './Details';
import JobSuspendButton from './JobSuspendButton';
import PodFailurePolicySection from './PodFailurePolicySection';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    const { onResourceUpdate } = props;
    React.useEffect(() => {
      onResourceUpdate?.(fakeJob, null);
    }, [onResourceUpdate]);
    return null;
  },
  LogsButton: () => null,
  ConditionsSection: () => null,
  ContainersSection: () => null,
  MetadataDictGrid: () => null,
  OwnedPodsSection: () => null,
}));

vi.mock('../diagnostics/Diagnostics', () => ({
  WorkloadDiagnosticsSection: () => null,
}));

vi.mock('../../lib/k8s/job', () => ({
  default: { kind: 'Job' },
}));

vi.mock('./List', () => ({
  makeJobStatusLabel: (job: any) => {
    if (!job?.status?.conditions) return null;
    const condition = job.status.conditions.find(
      (c: any) => ['Complete', 'Failed', 'Suspended'].includes(c.type) && c.status === 'True'
    );
    return condition ? condition.type : null;
  },
}));

vi.mock('../../lib/util', () => ({
  formatDuration: () => '5s',
}));

const fakeJob: any = {
  kind: 'Job',
  metadata: { name: 'test-job', namespace: 'default', uid: 'job-abc-123' },
  spec: {
    completions: 3,
    parallelism: 2,
    backoffLimit: 6,
    completionMode: 'NonIndexed',
    selector: { matchLabels: { app: 'test' } },
  },
  status: {
    active: 1,
    succeeded: 1,
    failed: 0,
    conditions: [{ type: 'Complete', status: 'False' }],
  },
  getDuration: () => 5000,
};

describe('JobDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('passes Job-specific extraInfo fields to DetailsGrid', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];
    const extraInfo = props.extraInfo(fakeJob);

    const fieldNames = extraInfo.map((f: any) => f.name);
    expect(fieldNames.some((n: string) => n.includes('Completions'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Parallelism'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Backoff Limit'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Completion Mode'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Active'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Succeeded'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Failed'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Duration'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Suspend'))).toBe(true);
    expect(fieldNames.some((n: string) => n.includes('Selector'))).toBe(true);
  });

  it('hides Status row when no conditions exist', () => {
    const jobWithoutConditions: any = {
      ...fakeJob,
      status: { ...fakeJob.status, conditions: undefined },
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const extraInfo = props.extraInfo(jobWithoutConditions);
    const statusField = extraInfo.find((f: any) => f.name.includes('Status'));

    expect(statusField.hide).toBe(true);
  });

  it('hides the index rows for a Job that does not set them', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const extraInfo = mockDetailsGrid.mock.calls[0][0].extraInfo(fakeJob);
    const row = (name: string) => extraInfo.find((f: any) => f.name === name);

    for (const name of [
      'Completed Indexes',
      'Failed Indexes',
      'Backoff Limit Per Index',
      'Max Failed Indexes',
    ]) {
      expect(row(name).hide).toBe(true);
    }
  });

  it('shows the completed and failed indexes and the per-index limits of an Indexed Job', () => {
    const indexedJob: any = {
      ...fakeJob,
      spec: {
        ...fakeJob.spec,
        completionMode: 'Indexed',
        backoffLimitPerIndex: 0,
        maxFailedIndexes: 2,
      },
      status: { ...fakeJob.status, completedIndexes: '0,2', failedIndexes: '1,3-4' },
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const extraInfo = mockDetailsGrid.mock.calls[0][0].extraInfo(indexedJob);
    const row = (name: string) => extraInfo.find((f: any) => f.name === name);

    expect(row('Completed Indexes')).toMatchObject({ value: '0,2', hide: false });
    expect(row('Failed Indexes')).toMatchObject({ value: '1,3-4', hide: false });
    // A limit of 0 means an index is not retried, and it is still shown.
    expect(row('Backoff Limit Per Index')).toMatchObject({ value: 0, hide: false });
    expect(row('Max Failed Indexes')).toMatchObject({ value: 2, hide: false });
  });

  it('shows Active Deadline when activeDeadlineSeconds is 0 and hides it when undefined', () => {
    const jobWithZeroDeadline: any = {
      ...fakeJob,
      spec: { ...fakeJob.spec, activeDeadlineSeconds: 0 },
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const getDeadlineRow = (item: any) =>
      mockDetailsGrid.mock.calls[0][0]
        .extraInfo(item)
        .find((f: any) => f.name === 'Active Deadline');

    expect(getDeadlineRow(jobWithZeroDeadline)).toMatchObject({ value: '0s', hide: false });
    expect(getDeadlineRow(fakeJob).hide).toBe(true);
  });

  it('provides onResourceUpdate to DetailsGrid for tracking workload changes', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.onResourceUpdate).toBeDefined();

    // Should not throw when called with a resource
    expect(() => act(() => props.onResourceUpdate(fakeJob))).not.toThrow();
    // Should not throw when called with a different UID (triggers state reset)
    expect(() =>
      act(() =>
        props.onResourceUpdate({ ...fakeJob, metadata: { ...fakeJob.metadata, uid: 'new-uid' } })
      )
    ).not.toThrow();
  });

  it('adds a pod failure policy section for a Job that sets one', () => {
    const jobWithPolicy: any = {
      ...fakeJob,
      spec: {
        ...fakeJob.spec,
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

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const sections = mockDetailsGrid.mock.calls[0][0].extraSections(jobWithPolicy);
    const policySection = sections.find((s: any) => s.id === 'headlamp.job-pod-failure-policy');

    expect(policySection).toBeDefined();
    expect(policySection.section.type).toBe(PodFailurePolicySection);
    expect(policySection.section.props.job).toBe(jobWithPolicy);
  });

  it('omits the pod failure policy section for a Job without one', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const sections = mockDetailsGrid.mock.calls[0][0].extraSections(fakeJob);
    expect(sections.some((s: any) => s.id === 'headlamp.job-pod-failure-policy')).toBe(false);
  });

  it('adds a suspend action for running jobs', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const actions = props.actions(fakeJob);
    const suspendAction = actions.find((action: any) => action.id === 'suspend');

    expect(suspendAction.action.type).toBe(JobSuspendButton);
    expect(suspendAction.action.props.item).toBe(fakeJob);
  });

  it('adds a resume action for suspended jobs', () => {
    const suspendedJob = {
      ...fakeJob,
      spec: {
        ...fakeJob.spec,
        suspend: true,
      },
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-job' }}>
        <JobDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const actions = props.actions(suspendedJob);
    const suspendAction = actions.find((action: any) => action.id === 'suspend');

    expect(suspendAction.action.type).toBe(JobSuspendButton);
    expect(suspendAction.action.props.item).toBe(suspendedJob);
  });
});
