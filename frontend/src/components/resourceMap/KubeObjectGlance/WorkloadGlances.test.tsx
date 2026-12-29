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
import { CronJobGlance } from './CronJobGlance';
import { DaemonSetGlance } from './DaemonSetGlance';
import { DeploymentGlance } from './DeploymentGlance';
import { HorizontalPodAutoscalerGlance } from './HorizontalPodAutoscalerGlance';
import { JobGlance } from './JobGlance';
import { PodGlance } from './PodGlance';
import { ReplicaSetGlance } from './ReplicaSetGlance';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('|').at(-1) }),
}));
vi.mock('../../common/Label', () => ({
  StatusLabel: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('../../pod/List', () => ({
  makePodStatusLabel: (pod: any, detailed: boolean) =>
    `status:${pod.status?.phase ?? 'Unknown'}:${detailed}`,
}));

describe('DeploymentGlance', () => {
  it('renders ready over desired replicas and each condition', () => {
    render(
      <DeploymentGlance
        deployment={
          {
            spec: { replicas: 4 },
            status: {
              readyReplicas: 3,
              conditions: [{ type: 'Available' }, { type: 'Progressing' }],
            },
          } as any
        }
      />
    );

    expect(screen.getByText('Pods: 3/4')).toBeInTheDocument();
    expect(screen.getByText('Available')).toBeInTheDocument();
    expect(screen.getByText('Progressing')).toBeInTheDocument();
  });

  it.each([
    {
      name: 'only some pods could be created',
      status: { replicas: 1, readyReplicas: 1, availableReplicas: 1 },
      pods: '1/3',
    },
    {
      name: 'a rollout has a surge pod',
      status: { replicas: 4, readyReplicas: 3, availableReplicas: 3 },
      pods: '3/3',
    },
    {
      name: 'ready pods are not yet available',
      status: { replicas: 3, readyReplicas: 3, availableReplicas: 0 },
      pods: '3/3',
    },
  ])('counts ready pods against spec.replicas when $name', ({ status, pods }) => {
    render(<DeploymentGlance deployment={{ spec: { replicas: 3 }, status } as any} />);

    expect(screen.getByText(`Pods: ${pods}`)).toBeInTheDocument();
  });

  it('falls back to zero for missing replica counts', () => {
    render(<DeploymentGlance deployment={{ status: { conditions: [] } } as any} />);

    expect(screen.getByText('Pods: 0/0')).toBeInTheDocument();
  });
});

describe('PodGlance', () => {
  it('renders status, every container, and the pod IP', () => {
    render(
      <PodGlance
        pod={
          {
            spec: { containers: [{ name: 'app' }, { name: 'sidecar' }] },
            status: { phase: 'Running', podIP: '10.0.0.12' },
          } as any
        }
      />
    );

    expect(screen.getByText('status:Running:true')).toBeInTheDocument();
    expect(screen.getByText('Container: app')).toBeInTheDocument();
    expect(screen.getByText('Container: sidecar')).toBeInTheDocument();
    expect(screen.getByText('IP: 10.0.0.12')).toBeInTheDocument();
  });

  it('omits an IP when pod status is missing', () => {
    render(<PodGlance pod={{ spec: { containers: [] } } as any} />);

    expect(screen.getByText('status:Unknown:true')).toBeInTheDocument();
    expect(screen.queryByText(/^IP:/)).not.toBeInTheDocument();
  });

  it('renders without crashing when spec or containers are missing', () => {
    render(<PodGlance pod={{} as any} />);
    expect(screen.getByText('status:Unknown:true')).toBeInTheDocument();

    render(<PodGlance pod={{ spec: {} } as any} />);
    expect(screen.queryByText(/^Container:/)).not.toBeInTheDocument();
  });
});

describe('DaemonSetGlance', () => {
  it('renders ready over desired pods', () => {
    render(
      <DaemonSetGlance
        daemonSet={{ status: { numberReady: 2, desiredNumberScheduled: 3 } } as any}
      />
    );

    expect(screen.getByText('Ready: 2/3')).toBeInTheDocument();
    expect(screen.queryByText(/Misscheduled/)).not.toBeInTheDocument();
  });

  it('shows misscheduled pods when any exist', () => {
    render(
      <DaemonSetGlance
        daemonSet={
          { status: { numberReady: 2, desiredNumberScheduled: 3, numberMisscheduled: 1 } } as any
        }
      />
    );

    expect(screen.getByText('Misscheduled: 1')).toBeInTheDocument();
  });

  it('falls back to zero when status is missing', () => {
    render(<DaemonSetGlance daemonSet={{} as any} />);

    expect(screen.getByText('Ready: 0/0')).toBeInTheDocument();
  });
});

describe('JobGlance', () => {
  it('renders completions and active conditions', () => {
    render(
      <JobGlance
        job={
          {
            spec: { completions: 3 },
            status: {
              succeeded: 2,
              conditions: [
                { type: 'Complete', status: 'True' },
                { type: 'Suspended', status: 'False' },
              ],
            },
          } as any
        }
      />
    );

    expect(screen.getByText('Completions: 2/3')).toBeInTheDocument();
    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.queryByText('Suspended')).not.toBeInTheDocument();
    expect(screen.queryByText(/Failed/)).not.toBeInTheDocument();
  });

  it('shows failed pods when any exist', () => {
    render(
      <JobGlance job={{ spec: { completions: 1 }, status: { succeeded: 0, failed: 4 } } as any} />
    );

    expect(screen.getByText('Failed: 4')).toBeInTheDocument();
  });

  it('shows only succeeded count when completions is unspecified', () => {
    render(<JobGlance job={{ spec: { parallelism: 3 }, status: { succeeded: 2 } } as any} />);

    expect(screen.getByText('Completions: 2')).toBeInTheDocument();
    expect(screen.queryByText('Completions: 2/1')).not.toBeInTheDocument();
  });

  it('omits completions when spec and succeeded count are missing', () => {
    render(<JobGlance job={{} as any} />);

    expect(screen.queryByText(/Completions/)).not.toBeInTheDocument();
  });
});

describe('CronJobGlance', () => {
  it('renders schedule and active job count', () => {
    render(
      <CronJobGlance
        cronJob={
          {
            spec: { schedule: '*/5 * * * *', suspend: false },
            status: { active: [{ name: 'job-a' }, { name: 'job-b' }] },
          } as any
        }
      />
    );

    expect(screen.getByText('Schedule: */5 * * * *')).toBeInTheDocument();
    expect(screen.getByText('Active: 2')).toBeInTheDocument();
    expect(screen.queryByText('Suspend')).not.toBeInTheDocument();
  });

  it('shows suspend when the CronJob is paused', () => {
    render(<CronJobGlance cronJob={{ spec: { schedule: '0 * * * *', suspend: true } } as any} />);

    expect(screen.getByText('Suspend')).toBeInTheDocument();
    expect(screen.getByText('Active: 0')).toBeInTheDocument();
  });

  it('omits schedule when spec is missing', () => {
    render(<CronJobGlance cronJob={{} as any} />);

    expect(screen.queryByText(/^Schedule:/)).not.toBeInTheDocument();
    expect(screen.getByText('Active: 0')).toBeInTheDocument();
  });
});

describe('ReplicaSetGlance', () => {
  it('renders ready and desired replicas', () => {
    render(
      <ReplicaSetGlance set={{ status: { readyReplicas: 2 }, spec: { replicas: 5 } } as any} />
    );

    expect(screen.getByText('Replicas: 2/5')).toBeInTheDocument();
  });

  it('falls back to zero when status and spec are missing', () => {
    render(<ReplicaSetGlance set={{} as any} />);

    expect(screen.getByText('Replicas: 0/0')).toBeInTheDocument();
  });
});

describe('HorizontalPodAutoscalerGlance', () => {
  it('renders replica bounds and repeated condition types', () => {
    render(
      <HorizontalPodAutoscalerGlance
        hpa={
          {
            status: {
              currentReplicas: 2,
              desiredReplicas: 4,
              conditions: [{ type: 'AbleToScale' }, { type: 'AbleToScale' }],
            },
            spec: { minReplicas: 1, maxReplicas: 8 },
          } as any
        }
      />
    );

    expect(screen.getByText('Current: 2')).toBeInTheDocument();
    expect(screen.getByText('Desired: 4')).toBeInTheDocument();
    expect(screen.getByText('Min/Max: 1/8')).toBeInTheDocument();
    expect(screen.getAllByText('AbleToScale')).toHaveLength(2);
  });

  it('falls back to zero and omits conditions when data is missing', () => {
    render(<HorizontalPodAutoscalerGlance hpa={{} as any} />);

    expect(screen.getByText('Current: 0')).toBeInTheDocument();
    expect(screen.getByText('Desired: 0')).toBeInTheDocument();
    expect(screen.getByText('Min/Max: 0/0')).toBeInTheDocument();
  });
});
