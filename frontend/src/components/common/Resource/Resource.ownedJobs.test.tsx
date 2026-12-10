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

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Job from '../../../lib/k8s/job';
import JobSet from '../../../lib/k8s/jobSet';
import type { JobsListRendererProps } from '../../job/List';
import { OwnedJobsSection } from './Resource';

const { useJobListMock, jobsListRendererMock } = vi.hoisted(() => ({
  useJobListMock: vi.fn(),
  jobsListRendererMock: vi.fn(),
}));

vi.mock('../../../lib/k8s/job', async importOriginal => {
  const actual = (await importOriginal()) as { default: typeof Job };
  actual.default.useList = useJobListMock;
  return actual;
});

vi.mock('../../job/List', () => ({
  JobsListRenderer: (props: JobsListRendererProps) => {
    jobsListRendererMock(props);
    if (props.jobs === null) {
      return <div>loading</div>;
    }
    return (
      <ul>
        {props.jobs.map(job => (
          <li key={job.metadata.name}>{job.metadata.name}</li>
        ))}
      </ul>
    );
  },
}));

function makeJob(
  name: string,
  ownerReferences?: Job['metadata']['ownerReferences'],
  jobSetName = 'train'
) {
  return new Job({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace: 'default',
      uid: `${name}-uid`,
      creationTimestamp: '2026-12-09T00:00:00Z',
      labels: {
        'jobset.sigs.k8s.io/jobset-name': jobSetName,
      },
      ownerReferences,
    },
    spec: {
      completions: 1,
      parallelism: 1,
      template: {
        spec: {
          containers: [{ name: 'worker', image: 'busybox' }],
          restartPolicy: 'Never',
        },
      },
    },
    status: {},
  } as any);
}

function makeJobSet(uid?: string, name = 'train') {
  return new JobSet({
    apiVersion: 'jobset.x-k8s.io/v1alpha2',
    kind: 'JobSet',
    metadata: {
      name,
      namespace: 'default',
      ...(uid ? { uid } : {}),
      creationTimestamp: '2026-12-09T00:00:00Z',
    },
    spec: {
      replicatedJobs: [],
    },
    status: {},
  } as any);
}

describe('OwnedJobsSection', () => {
  beforeEach(() => {
    useJobListMock.mockReset();
    jobsListRendererMock.mockReset();
  });

  it('shows only Jobs whose ownerReferences match the current JobSet UID', () => {
    const oldJobSetUid = 'jobset-uid-old-1111';
    const newJobSetUid = 'jobset-uid-new-2222';

    const jobs = [
      makeJob('train-workers-old', [
        {
          apiVersion: 'jobset.x-k8s.io/v1alpha2',
          kind: 'JobSet',
          name: 'train',
          uid: oldJobSetUid,
          controller: true,
          blockOwnerDeletion: true,
        },
      ]),
      makeJob('train-workers-new', [
        {
          apiVersion: 'jobset.x-k8s.io/v1alpha2',
          kind: 'JobSet',
          name: 'train',
          uid: newJobSetUid,
          controller: true,
          blockOwnerDeletion: true,
        },
      ]),
      makeJob('train-workers-orphan'),
      makeJob('train-workers-wrong-kind', [
        {
          apiVersion: 'batch/v1',
          kind: 'CronJob',
          name: 'train',
          uid: newJobSetUid,
          controller: true,
          blockOwnerDeletion: true,
        },
      ]),
    ];

    useJobListMock.mockReturnValue({
      items: jobs,
      errors: null,
      watchErrors: [],
      hasCompleteSnapshot: true,
    });

    render(<OwnedJobsSection resource={makeJobSet(newJobSetUid)} />);

    expect(useJobListMock).toHaveBeenCalledWith({
      namespace: 'default',
      labelSelector: 'jobset.sigs.k8s.io/jobset-name=train',
      cluster: '',
    });
    expect(screen.getByText('train-workers-new')).toBeInTheDocument();
    expect(screen.queryByText('train-workers-old')).toBeNull();
    expect(screen.queryByText('train-workers-orphan')).toBeNull();
    expect(screen.queryByText('train-workers-wrong-kind')).toBeNull();
  });

  it('preserves null while jobs are loading', () => {
    useJobListMock.mockReturnValue({
      items: null,
      errors: null,
      watchErrors: [],
      hasCompleteSnapshot: false,
    });

    render(<OwnedJobsSection resource={makeJobSet('jobset-uid-new-2222')} />);

    expect(screen.getByText('loading')).toBeInTheDocument();
    expect(jobsListRendererMock).toHaveBeenCalledWith(expect.objectContaining({ jobs: null }));
  });

  it('returns an empty list when the JobSet has no UID', () => {
    useJobListMock.mockReturnValue({
      items: [makeJob('train-workers-orphan')],
      errors: null,
      watchErrors: [],
      hasCompleteSnapshot: true,
    });

    render(<OwnedJobsSection resource={makeJobSet(undefined)} />);

    expect(jobsListRendererMock).toHaveBeenCalledWith(expect.objectContaining({ jobs: [] }));
  });

  it('renders nothing for non-JobSet resources', () => {
    const { container } = render(<OwnedJobsSection resource={makeJob('not-a-jobset')} />);

    expect(container).toBeEmptyDOMElement();
    expect(useJobListMock).not.toHaveBeenCalled();
  });
});
