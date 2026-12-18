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
import { fireEvent, render, within } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/k8s/namespace', () => ({
  default: { useList: () => [[], null] },
}));

const { default: CreateJobSetForm, areReplicatedJobsValid } = await import('./CreateJobSetForm');
const { default: JobSet } = await import('../../lib/k8s/jobSet');

function replicatedJob(name: string, image = 'busybox:1.36', restartPolicy = 'Never') {
  return {
    name,
    replicas: 1,
    template: {
      spec: {
        template: {
          spec: { containers: [{ name: 'worker', image }], restartPolicy },
        },
      },
    },
  };
}

function jobSet(replicatedJobs: unknown) {
  return { metadata: { name: 'my-jobset' }, spec: { replicatedJobs } };
}

/** Keeps the edited resource in state, like the Create dialog does. */
function StatefulForm(props: { initial: any }) {
  const [resource, setResource] = React.useState(props.initial);
  return <CreateJobSetForm resource={resource} onChange={setResource} />;
}

function renderForm(resource: any, onChange = vi.fn(), onValidChange = vi.fn()) {
  const utils = render(
    <CreateJobSetForm resource={resource} onChange={onChange} onValidChange={onValidChange} />
  );
  return { ...utils, onChange, onValidChange };
}

describe('areReplicatedJobsValid', () => {
  it('accepts complete replicated jobs', () => {
    expect(areReplicatedJobsValid([replicatedJob('leader'), replicatedJob('workers')])).toBe(true);
  });

  it('accepts DNS label names up to 63 characters', () => {
    expect(
      areReplicatedJobsValid([replicatedJob('0-worker-1'), replicatedJob('a'.repeat(63))])
    ).toBe(true);
  });

  it.each([
    ['no replicated jobs', []],
    ['a non-list value', 'workers'],
    ['a null entry', [null]],
    ['an unnamed job', [replicatedJob('  ')]],
    ['an uppercase name', [replicatedJob('Workers')]],
    ['a name with an underscore', [replicatedJob('my_workers')]],
    ['a name ending in a hyphen', [replicatedJob('workers-')]],
    ['a name over 63 characters', [replicatedJob('a'.repeat(64))]],
    ['duplicate job names', [replicatedJob('workers'), replicatedJob('workers')]],
    ['a container without an image', [replicatedJob('workers', '')]],
    ['an Always restart policy', [replicatedJob('workers', 'busybox:1.36', 'Always')]],
  ])('rejects %s', (_label, value) => {
    expect(areReplicatedJobsValid(value)).toBe(false);
  });
});

describe('CreateJobSetForm', () => {
  it('starts invalid from the base object until the container is filled in', () => {
    const { onValidChange } = renderForm(JobSet.getBaseObject());
    expect(onValidChange).toHaveBeenLastCalledWith(false);
  });

  it('reports a complete JobSet as valid', () => {
    const { onValidChange } = renderForm(jobSet([replicatedJob('workers')]));
    expect(onValidChange).toHaveBeenLastCalledWith(true);
  });

  it('renders null replicated job entries from YAML without crashing', () => {
    const { getByRole, onValidChange } = renderForm(jobSet([null, replicatedJob('workers')]));
    expect(getByRole('textbox', { name: 'Replicated Job 1 Name' })).toHaveValue('');
    expect(getByRole('textbox', { name: 'Replicated Job 2 Name' })).toHaveValue('workers');
    expect(onValidChange).toHaveBeenLastCalledWith(false);
  });

  it('adds a replicated job with the base object defaults and no name', () => {
    const { getByRole, onChange } = renderForm(jobSet([replicatedJob('workers')]));
    fireEvent.click(getByRole('button', { name: 'New Replicated Job' }));

    const added = onChange.mock.lastCall![0].spec.replicatedJobs[1];
    expect(added).toEqual({ ...JobSet.getBaseObject().spec.replicatedJobs[0], name: '' });
  });

  it('removes the chosen replicated job', () => {
    const { getByRole, onChange } = renderForm(
      jobSet([replicatedJob('leader'), replicatedJob('workers')])
    );
    fireEvent.click(getByRole('button', { name: 'Remove replicated job leader' }));

    expect(onChange.mock.lastCall![0].spec.replicatedJobs).toEqual([replicatedJob('workers')]);
  });

  it('sets nested numbers, unsets cleared ones and ignores invalid input', () => {
    const { getByRole, onChange } = renderForm(jobSet([replicatedJob('workers')]));
    const parallelism = getByRole('spinbutton', { name: 'Replicated Job 1 Parallelism' });

    fireEvent.change(parallelism, { target: { value: '3' } });
    expect(onChange.mock.lastCall![0].spec.replicatedJobs[0].template.spec.parallelism).toBe(3);

    onChange.mockClear();
    fireEvent.change(parallelism, { target: { value: '-1' } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(getByRole('spinbutton', { name: 'Replicated Job 1 Replicas' }), {
      target: { value: '' },
    });
    expect(onChange.mock.lastCall![0].spec.replicatedJobs[0]).not.toHaveProperty('replicas');
  });

  it('moves focus to the name of a newly added replicated job', () => {
    const { getByRole } = render(<StatefulForm initial={jobSet([replicatedJob('workers')])} />);
    fireEvent.click(getByRole('button', { name: 'New Replicated Job' }));

    expect(getByRole('textbox', { name: 'Replicated Job 2 Name' })).toHaveFocus();
  });

  it('moves focus to a neighbouring job when one is removed', () => {
    const { getByRole } = render(
      <StatefulForm
        initial={jobSet([replicatedJob('a'), replicatedJob('b'), replicatedJob('c')])}
      />
    );

    fireEvent.click(getByRole('button', { name: 'Remove replicated job b' }));
    expect(getByRole('textbox', { name: 'Replicated Job 2 Name' })).toHaveValue('c');
    expect(getByRole('textbox', { name: 'Replicated Job 2 Name' })).toHaveFocus();

    fireEvent.click(getByRole('button', { name: 'Remove replicated job c' }));
    expect(getByRole('textbox', { name: 'Replicated Job 1 Name' })).toHaveFocus();
  });

  it('explains duplicate replicated job names on each duplicate', () => {
    const { getByRole } = renderForm(jobSet([replicatedJob('workers'), replicatedJob('workers')]));

    for (const n of [1, 2]) {
      const name = getByRole('textbox', { name: `Replicated Job ${n} Name` });
      expect(name).toHaveAttribute('aria-invalid', 'true');
      expect(name).toHaveAccessibleDescription('Replicated job names must be unique.');
    }
  });

  it('explains a replicated job name that is not a DNS label', () => {
    const { getByRole } = renderForm(jobSet([replicatedJob('Workers')]));
    const name = getByRole('textbox', { name: 'Replicated Job 1 Name' });

    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAccessibleDescription(
      'Use up to 63 lowercase letters, numbers and hyphens, starting and ending with a letter or number.'
    );
  });

  it('keeps each command with its job when YAML removes an earlier job', () => {
    const withCommand = (name: string, command: string[]) => {
      const job = replicatedJob(name);
      (job.template.spec.template.spec.containers[0] as any).command = command;
      return job;
    };
    const commands = () =>
      getAllByRole('textbox', { name: 'Container command' }).map(
        el => (el as HTMLInputElement).value
      );
    const { getAllByRole, rerender } = renderForm(
      jobSet([withCommand('leader', ['lead']), withCommand('workers', ['work'])])
    );
    expect(commands()).toEqual(['["lead"]', '["work"]']);

    rerender(
      <CreateJobSetForm resource={jobSet([withCommand('workers', ['work'])])} onChange={vi.fn()} />
    );

    expect(commands()).toEqual(['["work"]']);
  });

  it('explains a restart policy that Job pods cannot use', () => {
    const { getByRole } = renderForm(jobSet([replicatedJob('workers', 'busybox:1.36', 'Always')]));
    const policy = getByRole('combobox', { name: 'Replicated Job 1 Restart Policy' });

    expect(policy).toHaveAttribute('aria-invalid', 'true');
    expect(policy).toHaveAccessibleDescription(
      'Job pods must use Never or OnFailure; Always is not allowed.'
    );
  });

  it('exposes required fields and names the containers group', () => {
    const { getByRole } = renderForm(jobSet([replicatedJob('workers')]));
    const job = getByRole('group', { name: 'Replicated Job 1' });

    expect(within(job).getByRole('textbox', { name: 'Replicated Job 1 Name' })).toBeRequired();
    expect(
      within(job).getByRole('combobox', { name: 'Replicated Job 1 Restart Policy' })
    ).toHaveAttribute('aria-required', 'true');
    expect(within(job).getByRole('group', { name: 'Containers *' })).toBeInTheDocument();
  });
});
