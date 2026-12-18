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
import { JobsListRenderer } from './List';

const { MockJobSuspendButton, mockResourceListView } = vi.hoisted(() => ({
  MockJobSuspendButton: vi.fn(() => null),
  mockResourceListView: vi.fn(),
}));

vi.mock('../../lib/k8s/job', () => ({
  default: { kind: 'Job' },
}));

vi.mock('./JobSuspendButton', () => ({
  default: MockJobSuspendButton,
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

const fakeJob: any = {
  kind: 'Job',
  metadata: { name: 'test-job', namespace: 'default', uid: 'job-abc-123' },
  spec: {
    completions: 1,
    parallelism: 1,
    template: {
      spec: {
        containers: [{ name: 'main', image: 'busybox' }],
      },
    },
  },
  status: {},
  getContainers: () => [{ name: 'main', image: 'busybox' }],
  getDuration: () => -1,
};

describe('JobsListRenderer', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('adds a suspend row action to the jobs table', () => {
    render(<JobsListRenderer jobs={[fakeJob]} />);

    const props = mockResourceListView.mock.calls[0][0];
    const suspendAction = props.actions.find((action: any) => action.id === 'suspend');
    const closeMenu = vi.fn();
    const button = suspendAction.action({ item: fakeJob, closeMenu });

    expect(button.type).toBe(MockJobSuspendButton);
    expect(button.props.item).toBe(fakeJob);
    expect(button.props.buttonStyle).toBe('menu');
    expect(button.props.afterConfirm).toBe(closeMenu);
  });

  it('correctly calculates completions and defaults spec.completions to 1 without rendering undefined', () => {
    render(<JobsListRenderer jobs={[fakeJob]} />);

    const props = mockResourceListView.mock.calls[0][0];
    const completionsCol = props.columns.find((c: any) => c.id === 'completions');

    // Standard non-parallel Job with omitted spec.completions and no succeeded count
    const nonParallelRunningJob: any = {
      spec: { template: {} },
      status: {},
    };
    expect(completionsCol.getValue(nonParallelRunningJob)).toBe('0/1');

    // Job with status.succeeded = 1 and omitted spec.completions
    const nonParallelCompletedJob: any = {
      spec: { template: {} },
      status: { succeeded: 1 },
    };
    expect(completionsCol.getValue(nonParallelCompletedJob)).toBe('1/1');

    // Job with explicit spec.completions = 5 and status.succeeded = 2
    const parallelJob: any = {
      spec: { completions: 5, parallelism: 2 },
      status: { succeeded: 2 },
    };
    expect(completionsCol.getValue(parallelJob)).toBe('2/5');

    // Work-queue Job with explicit parallelism but omitted completions displays succeeded count
    const workQueueJob: any = {
      spec: { parallelism: 5 },
      status: { succeeded: 3 },
    };
    expect(completionsCol.getValue(workQueueJob)).toBe('3');

    // Bare Job without spec or status
    const bareJob: any = {};
    expect(completionsCol.getValue(bareJob)).toBe('-');
  });

  it('sorts completions safely even with undefined spec or status', () => {
    render(<JobsListRenderer jobs={[fakeJob]} />);

    const props = mockResourceListView.mock.calls[0][0];
    const completionsCol = props.columns.find((c: any) => c.id === 'completions');

    const jobA: any = { status: { succeeded: 1 }, spec: { completions: 3 } };
    const jobB: any = { status: { succeeded: 2 }, spec: { completions: 3 } };
    const jobBare: any = {};

    expect(completionsCol.sort(jobA, jobB)).toBeLessThan(0);
    expect(completionsCol.sort(jobB, jobA)).toBeGreaterThan(0);
    expect(() => completionsCol.sort(jobA, jobBare)).not.toThrow();
  });
});
