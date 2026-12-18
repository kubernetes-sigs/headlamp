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
import { it, vi } from 'vitest';
import type Job from '../../lib/k8s/job';
import { TestContext } from '../../test';
import CronJobDetails from './Details';

const { cronJobSnapshot, useJobs } = vi.hoisted(() => ({
  cronJobSnapshot: { item: null as unknown },
  useJobs: vi.fn(),
}));

vi.mock('../../lib/k8s/cronJob', () => ({
  default: { useGet: () => [cronJobSnapshot.item, null] },
}));

vi.mock('../../lib/k8s/job', () => ({
  default: { useList: useJobs },
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: ({ extraSections }: { extraSections: (item: unknown) => React.ReactNode }) =>
    extraSections(cronJobSnapshot.item),
}));

vi.mock('../common/Resource/AuthVisible', () => ({ default: () => null }));

vi.mock('../job/List', () => ({
  JobsListRenderer: ({ jobs }: { jobs: Job[] }) => (
    <ul>
      {jobs.map(job => (
        <li key={job.metadata.name}>{job.metadata.name}</li>
      ))}
    </ul>
  ),
}));

vi.mock('./List', () => ({ getSchedule: () => '', getLastScheduleTime: () => '' }));

it('shows only Jobs owned by the current CronJob UID after recreation', () => {
  const name = 'nightly-report';
  const namespace = 'default';
  const original = { metadata: { name, namespace, uid: 'old-uid' }, getNamespace: () => namespace };
  const recreated = { ...original, metadata: { ...original.metadata, uid: 'new-uid' } };
  const jobs = [
    {
      metadata: {
        name: 'previous-job',
        ownerReferences: [{ kind: 'CronJob', name, uid: original.metadata.uid }],
      },
    },
    {
      metadata: {
        name: 'current-job',
        ownerReferences: [{ kind: 'CronJob', name, uid: recreated.metadata.uid }],
      },
    },
  ];
  useJobs.mockReturnValue({ items: jobs, errors: null, isLoading: false });
  cronJobSnapshot.item = original;

  const view = () => (
    <TestContext>
      <CronJobDetails name={name} namespace={namespace} cluster="test-cluster" />
    </TestContext>
  );
  const { rerender } = render(view());
  expect(screen.getByText('previous-job')).toBeVisible();
  expect(screen.queryByText('current-job')).toBeNull();

  cronJobSnapshot.item = recreated;
  rerender(view());
  expect(screen.getByText('current-job')).toBeVisible();
  expect(screen.queryByText('previous-job')).toBeNull();
});
