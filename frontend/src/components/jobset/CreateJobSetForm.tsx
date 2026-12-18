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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { RecursivePartial } from '../../lib/k8s/api/v1/factories';
import JobSet, { type KubeJobSet } from '../../lib/k8s/jobSet';
import { useId } from '../../lib/util';
import CreateResourceForm, {
  FieldLabel,
  FormSection,
  FormTextField,
  metadataSection,
} from '../common/Resource/CreateResourceForm';
import {
  areContainersValid,
  parseWholeNumberInput,
} from '../common/Resource/CreateResourceForm/formHelpers';
import { ContainerTextField } from '../common/Resource/CreateResourceForm/workloadFields';

/** Draft JobSet being edited. */
export type JobSetDraft = RecursivePartial<KubeJobSet>;

/** A single `spec.replicatedJobs` entry. */
interface ReplicatedJob {
  name?: string;
  replicas?: number;
  template?: {
    spec?: {
      parallelism?: number;
      completions?: number;
      template?: {
        spec?: {
          containers?: Record<string, any>[];
          restartPolicy?: string;
        };
      };
    };
  };
}

/** Props for {@link CreateJobSetForm}. */
export interface CreateJobSetFormProps {
  /** The JobSet draft being edited. */
  resource?: JobSetDraft;
  /** Called with the updated draft after every edit. */
  onChange: (resource: JobSetDraft) => void;
  /** Called when required-field validity changes. */
  onValidChange?: (valid: boolean) => void;
}

/** Job pods can't use the `Always` restart policy. */
const RESTART_POLICIES = ['Never', 'OnFailure'];

const POD_SPEC_PATH = 'template.spec.template.spec';

/** Replicated job names end up in Job and pod names, so they must be DNS labels. */
const REPLICATED_JOB_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

let replicatedJobIdCounter = 0;
const nextReplicatedJobId = () => `rj-${++replicatedJobIdCounter}`;

/** YAML can produce `null` or scalar list entries; treat them as empty jobs. */
function toReplicatedJob(job: unknown): ReplicatedJob {
  return job && typeof job === 'object' && !Array.isArray(job) ? (job as ReplicatedJob) : {};
}

/** A new replicated job with the same defaults as `JobSet.getBaseObject()`,
 *  but unnamed so the user has to pick a unique name. */
function newReplicatedJob(): ReplicatedJob {
  return { ..._.cloneDeep(JobSet.getBaseObject().spec.replicatedJobs[0]), name: '' };
}

/** Check that every replicated job has a unique DNS label name, valid
 *  containers and a Job restart policy. Names must be unique because the API
 *  keys the list by name. */
export function areReplicatedJobsValid(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  const names = new Set<string>();
  return value.every(raw => {
    const job = toReplicatedJob(raw);
    const podSpec = job.template?.spec?.template?.spec;
    if (
      typeof job.name !== 'string' ||
      !REPLICATED_JOB_NAME.test(job.name) ||
      names.has(job.name)
    ) {
      return false;
    }
    names.add(job.name);
    return (
      areContainersValid(podSpec?.containers) &&
      RESTART_POLICIES.includes(podSpec?.restartPolicy ?? '')
    );
  });
}

/** Editor for the `spec.replicatedJobs` array. Each entry renders its own
 *  name, replicas, parallelism, completions, containers, and restart policy. */
function ReplicatedJobsEditor(props: {
  value: unknown;
  onChange: (jobs: ReplicatedJob[]) => void;
}) {
  const { value, onChange } = props;
  const { t } = useTranslation(['translation']);
  const baseId = useId('replicated-jobs-');
  const jobs: ReplicatedJob[] = Array.isArray(value) ? value.map(toReplicatedJob) : [];

  // Stable row keys so per-row input state (e.g. the command field) follows
  // its job when another job is removed.
  const [rowIds, setRowIds] = React.useState<string[]>(() => jobs.map(nextReplicatedJobId));
  const nameInputs = React.useRef(new Map<string, HTMLInputElement>());
  // Row whose name input gets focus after the next render, so keyboard and
  // screen reader users land on the added job, or next to a removed one.
  const [focusRowId, setFocusRowId] = React.useState<string | null>(null);

  // Keep row IDs in sync when the list changes externally (e.g. YAML editor).
  React.useEffect(() => {
    setRowIds(prev => {
      if (prev.length === jobs.length) return prev;
      if (prev.length > jobs.length) return prev.slice(0, jobs.length);
      return [...prev, ...Array.from({ length: jobs.length - prev.length }, nextReplicatedJobId)];
    });
  }, [jobs.length]);

  React.useEffect(() => {
    const input = focusRowId && nameInputs.current.get(focusRowId);
    if (input) {
      input.focus();
      setFocusRowId(null);
    }
  }, [focusRowId, rowIds]);

  function handleAdd() {
    const id = nextReplicatedJobId();
    setRowIds(prev => [...prev, id]);
    setFocusRowId(id);
    onChange([...jobs, newReplicatedJob()]);
  }

  function handleRemove(index: number) {
    setFocusRowId(rowIds[index + 1] ?? rowIds[index - 1] ?? null);
    setRowIds(prev => prev.filter((_id, i) => i !== index));
    onChange(jobs.filter((_job, i) => i !== index));
  }

  /** Set (or, for `undefined`/'', unset) a dot-path within one job. */
  function setJobPath(index: number, path: string, fieldValue: unknown) {
    onChange(
      jobs.map((job, i) => {
        if (i !== index) return job;
        const next = _.cloneDeep(job);
        if (fieldValue === undefined || fieldValue === '') {
          _.unset(next, path);
        } else {
          _.set(next, path, fieldValue);
        }
        return next;
      })
    );
  }

  const numberFields = [
    { path: 'replicas', label: t('translation|Replicas') },
    { path: 'template.spec.parallelism', label: t('translation|Parallelism') },
    { path: 'template.spec.completions', label: t('translation|Completions') },
  ];
  const restartPolicyHelp = t(
    'translation|Job pods must use Never or OnFailure; Always is not allowed.'
  );
  const nameCounts = _.countBy(jobs, job => job.name);

  return (
    <Box>
      {jobs.map((job, index) => {
        const rowId = rowIds[index] ?? `rj-fallback-${index}`;
        const jobLabelId = `${baseId}-${index}`;
        const jobLabel = t('translation|Replicated Job {{ index }}', { index: index + 1 });
        const podSpec = job.template?.spec?.template?.spec;
        const isDuplicateName = !!job.name && nameCounts[job.name] > 1;
        const isNameMalformed = !!job.name && !REPLICATED_JOB_NAME.test(job.name);
        const restartPolicy = podSpec?.restartPolicy;
        const isRestartPolicyInvalid =
          restartPolicy !== undefined && !RESTART_POLICIES.includes(restartPolicy);

        return (
          <Box
            key={rowId}
            role="group"
            aria-labelledby={jobLabelId}
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              mb: 3,
              ...(index > 0 && { pt: 2, borderTop: 1, borderColor: 'divider' }),
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <Typography id={jobLabelId} variant="body2" sx={{ fontWeight: 'bold' }}>
                {jobLabel}
              </Typography>
              {jobs.length > 1 && (
                <IconButton
                  onClick={() => handleRemove(index)}
                  color="default"
                  size="small"
                  aria-label={t('translation|Remove replicated job {{ name }}', {
                    name: job.name || index + 1,
                  })}
                >
                  <Icon icon="mdi:close-circle" width={24} height={24} />
                </IconButton>
              )}
            </Box>

            <Box>
              <FieldLabel label={t('translation|Name')} required />
              <FormTextField
                id={`${jobLabelId}-name`}
                value={job.name ?? ''}
                onChange={e => setJobPath(index, 'name', e.target.value)}
                required
                error={isDuplicateName || isNameMalformed}
                helperText={
                  isNameMalformed
                    ? t(
                        'translation|Use up to 63 lowercase letters, numbers and hyphens, starting and ending with a letter or number.'
                      )
                    : isDuplicateName
                    ? t('translation|Replicated job names must be unique.')
                    : undefined
                }
                inputRef={(el: HTMLInputElement | null) => {
                  if (el) {
                    nameInputs.current.set(rowId, el);
                  } else {
                    nameInputs.current.delete(rowId);
                  }
                }}
                inputProps={{ 'aria-label': `${jobLabel} ${t('translation|Name')}` }}
              />
            </Box>

            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2 }}>
              {numberFields.map(field => (
                <Box key={field.path} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <FieldLabel label={field.label} sx={{ minWidth: 80, mb: 0 }} />
                  <Box sx={{ width: 100 }}>
                    <FormTextField
                      value={_.get(job, field.path) ?? ''}
                      onChange={e => {
                        const parsed = parseWholeNumberInput(e.target.value, 0);
                        if (parsed !== null) {
                          setJobPath(index, field.path, parsed);
                        }
                      }}
                      type="number"
                      inputProps={{ 'aria-label': `${jobLabel} ${field.label}`, step: 1, min: 0 }}
                    />
                  </Box>
                </Box>
              ))}
            </Box>

            <ContainerTextField
              label={t('translation|Containers')}
              required
              value={podSpec?.containers ?? []}
              onChange={containers => setJobPath(index, `${POD_SPEC_PATH}.containers`, containers)}
              showCommand
            />

            <Box sx={{ width: 220 }}>
              <FieldLabel
                label={t('translation|Restart Policy')}
                required
                helperText={restartPolicyHelp}
              />
              <FormTextField
                id={`${jobLabelId}-restart-policy`}
                // A disallowed value (e.g. Always from YAML) shows as empty, with the reason below.
                value={isRestartPolicyInvalid ? '' : restartPolicy ?? ''}
                onChange={e => setJobPath(index, `${POD_SPEC_PATH}.restartPolicy`, e.target.value)}
                select
                required
                error={isRestartPolicyInvalid}
                helperText={isRestartPolicyInvalid ? restartPolicyHelp : undefined}
                SelectProps={{
                  SelectDisplayProps: {
                    'aria-required': true,
                    'aria-invalid': isRestartPolicyInvalid,
                  } as React.HTMLAttributes<HTMLDivElement>,
                }}
                inputProps={{ 'aria-label': `${jobLabel} ${t('translation|Restart Policy')}` }}
              >
                {RESTART_POLICIES.map(policy => (
                  <MenuItem key={policy} value={policy}>
                    {policy}
                  </MenuItem>
                ))}
              </FormTextField>
            </Box>
          </Box>
        );
      })}
      <Box sx={{ mt: 1 }}>
        <Button onClick={handleAdd} color="primary" size="small">
          <Icon icon="mdi:plus-circle" width={24} height={24} />
          <Typography variant="body2" sx={{ ml: 0.5 }}>
            {t('translation|New Replicated Job')}
          </Typography>
        </Button>
      </Box>
    </Box>
  );
}

/** JobSet create form built on {@link CreateResourceForm}. Sections:
 *  metadata and replicated jobs. Each replicated job entry contains its
 *  own name, replicas, parallelism, completions, containers, and restart
 *  policy fields. */
export default function CreateJobSetForm(props: CreateJobSetFormProps) {
  const { resource, onChange, onValidChange } = props;
  const { t } = useTranslation(['translation', 'glossary']);

  const sections: FormSection[] = [
    metadataSection(t),
    {
      title: t('translation|Replicated Jobs'),
      fields: [
        {
          key: 'replicatedJobs',
          path: 'spec.replicatedJobs',
          label: '',
          required: true,
          validate: areReplicatedJobsValid,
          render: ({ value, onChange: onFieldChange }) => (
            <ReplicatedJobsEditor value={value} onChange={onFieldChange} />
          ),
        },
      ],
    },
  ];

  return (
    <CreateResourceForm
      sections={sections}
      resource={resource as Record<string, any>}
      onChange={onChange as (resource: Record<string, any>) => void}
      onValidChange={onValidChange}
    />
  );
}
