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

import { Box, Typography } from '@mui/material';
import { Meta, StoryFn } from '@storybook/react';
import type { ReactNode } from 'react';
import { TestContext } from '../../../test';
import { CronJobGlance } from './CronJobGlance';
import { DaemonSetGlance } from './DaemonSetGlance';
import { JobGlance } from './JobGlance';

function GlanceCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Box
      sx={{
        width: 360,
        p: 1.5,
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '10px',
        bgcolor: 'background.paper',
      }}
    >
      <Typography variant="subtitle1">{title}</Typography>
      {children}
    </Box>
  );
}

export default {
  title: 'ResourceMap/WorkloadGlances',
  decorators: [
    Story => (
      <TestContext>
        <Box display="flex" gap={2} flexWrap="wrap" p={2}>
          <Story />
        </Box>
      </TestContext>
    ),
  ],
} as Meta;

export const DaemonSetReady: StoryFn = () => (
  <GlanceCard title="fluent-bit">
    <DaemonSetGlance
      daemonSet={
        {
          status: { numberReady: 3, desiredNumberScheduled: 3, numberMisscheduled: 0 },
        } as any
      }
    />
  </GlanceCard>
);

export const DaemonSetMisscheduled: StoryFn = () => (
  <GlanceCard title="fluent-bit">
    <DaemonSetGlance
      daemonSet={
        {
          status: { numberReady: 2, desiredNumberScheduled: 3, numberMisscheduled: 1 },
        } as any
      }
    />
  </GlanceCard>
);

export const JobCompletions: StoryFn = () => (
  <GlanceCard title="db-migrate">
    <JobGlance
      job={
        {
          spec: { completions: 3 },
          status: {
            succeeded: 3,
            conditions: [
              { type: 'Complete', status: 'True' },
              { type: 'Suspended', status: 'False' },
            ],
          },
        } as any
      }
    />
  </GlanceCard>
);

export const JobWorkQueue: StoryFn = () => (
  <GlanceCard title="batch-worker">
    <JobGlance job={{ spec: { parallelism: 3 }, status: { succeeded: 2 } } as any} />
  </GlanceCard>
);

export const JobFailed: StoryFn = () => (
  <GlanceCard title="db-migrate">
    <JobGlance job={{ spec: { completions: 1 }, status: { succeeded: 0, failed: 4 } } as any} />
  </GlanceCard>
);

export const CronJobActive: StoryFn = () => (
  <GlanceCard title="nightly-backup">
    <CronJobGlance
      cronJob={{ spec: { schedule: '0 2 * * *' }, status: { active: [{ name: 'run-1' }] } } as any}
    />
  </GlanceCard>
);

export const CronJobSuspended: StoryFn = () => (
  <GlanceCard title="nightly-backup">
    <CronJobGlance cronJob={{ spec: { schedule: '0 2 * * *', suspend: true } } as any} />
  </GlanceCard>
);
