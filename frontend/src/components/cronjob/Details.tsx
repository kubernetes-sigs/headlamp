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

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import FormHelperText from '@mui/material/FormHelperText';
import Input from '@mui/material/Input';
import InputLabel from '@mui/material/InputLabel';
import _ from 'lodash';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import { apply } from '../../lib/k8s/api/v1/apply';
import CronJob from '../../lib/k8s/cronJob';
import Job from '../../lib/k8s/job';
import { localeDate } from '../../lib/util';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import ActionButton from '../common/ActionButton';
import Link from '../common/Link';
import { DetailsGrid } from '../common/Resource';
import AuthVisible from '../common/Resource/AuthVisible';
import { JobsListRenderer } from '../job/List';
import { getLastScheduleTime, getSchedule } from './List';

// method to generate a unique string
const uniqueString = () => {
  const timestamp = Date.now().toString(36);
  const randomNum = Math.random().toString(36).slice(2, 7);
  return `${timestamp}-${randomNum}`;
};

const maxNameLength = 63;
// Job names are DNS-1123 subdomains. They're also copied into the job-name label on the
// Job's pods, which is why they can't be longer than maxNameLength.
const jobNameRegex = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

function SpawnJobDialog(props: { cronJob: CronJob; cluster?: string; onClose: () => void }) {
  const { cronJob, cluster: clusterProp, onClose } = props;
  const { t } = useTranslation(['translation']);
  const dispatch: AppDispatch = useDispatch();

  const suffix = `-manual-spawn-${uniqueString()}`;

  const [jobName, setJobName] = useState(
    () => `${cronJob?.metadata?.name.substring(0, maxNameLength - suffix.length)}${suffix}`
  );

  const isValidJobName = jobName.length <= maxNameLength && jobNameRegex.test(jobName);
  const showJobNameError = !isValidJobName && jobName.length > 0;
  const jobNameHelperMessage =
    jobName.length > maxNameLength
      ? t('translation|Job names must be under 64 characters.')
      : t(
          "translation|Job names must contain only lowercase alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character."
        );

  function handleSpawn() {
    const job = _.cloneDeep(cronJob.spec.jobTemplate);
    // set all the fields that are assumed on the jobTemplate
    job.kind = 'Job';
    job.metadata = _.cloneDeep(job.metadata) || {};
    job.metadata.namespace = cronJob.metadata.namespace;
    job.apiVersion = 'batch/v1';
    job.metadata.name = jobName;
    job.metadata.annotations = {
      ...job.metadata.annotations,
      'cronjob.kubernetes.io/instantiate': 'manual',
    };
    if (!!cronJob.jsonData) {
      // No blockOwnerDeletion, like `kubectl create job --from=cronjob/...`: setting it
      // needs update permission on cronjobs/finalizers when the API server enables
      // the OwnerReferencesPermissionEnforcement admission plugin.
      job.metadata.ownerReferences = [
        {
          apiVersion: cronJob.jsonData.apiVersion,
          controller: true,
          kind: cronJob.jsonData.kind,
          name: cronJob.metadata.name,
          uid: cronJob.metadata.uid,
        },
      ];
    }
    onClose();
    // Resolve the cluster at click time. The callback below does not run until
    // CLUSTER_ACTION_GRACE_PERIOD has elapsed, and apply() without an explicit
    // cluster falls back to whichever cluster the URL points at when it finally
    // runs — so a cluster switch during the undo window, or a details panel
    // opened from a multi-cluster view, would spawn the Job on another cluster.
    // The caller's cluster wins over the object's: it is the one the CronJob was
    // requested from, and stays correct even if the object is later rebuilt
    // without one.
    const cluster = clusterProp || cronJob.cluster;
    dispatch(
      clusterAction(() => apply(job, cluster), {
        startMessage: t('translation|Spawning Job {{ newItemName }}…', {
          newItemName: jobName,
        }),
        successMessage: t('translation|Job {{ newItemName }} spawned', {
          newItemName: jobName,
        }),
        errorMessage: t('translation|Failed to spawn Job {{ newItemName }}', {
          newItemName: jobName,
        }),
      })
    );
  }

  return (
    <Dialog open onClose={onClose} aria-labelledby="form-dialog-title" maxWidth="sm">
      <DialogTitle id="form-dialog-title">{t('translation|Spawn Job')}</DialogTitle>
      <DialogContent>
        <DialogContentText>
          {t('translation|This will trigger a new Job based on the CronJob {{ name }}', {
            name: cronJob.getName(),
          })}
        </DialogContentText>
        <Box mb={1}>
          <InputLabel htmlFor="name">{t('translation|Job Name')}</InputLabel>
        </Box>
        <Input
          margin="dense"
          id="name"
          type="text"
          fullWidth
          value={jobName}
          error={showJobNameError}
          inputProps={{ 'aria-describedby': showJobNameError ? 'name-helper-text' : undefined }}
          onChange={e => {
            setJobName(e.target.value);
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (isValidJobName) {
                handleSpawn();
              }
            }
          }}
        />
        {showJobNameError && (
          <FormHelperText id="name-helper-text" error>
            {jobNameHelperMessage}
          </FormHelperText>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} color="primary">
          {t('translation|Cancel')}
        </Button>
        <Button onClick={handleSpawn} color="primary" disabled={!isValidJobName}>
          {t('translation|Spawn')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default function CronJobDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;

  const { t, i18n } = useTranslation('glossary');
  const dispatch: AppDispatch = useDispatch();

  const [cronJob] = CronJob.useGet(name, namespace, { cluster });
  const {
    items: jobs,
    errors,
    watchErrors,
    hasCompleteSnapshot,
  } = Job.useList({
    namespace,
    cluster: cluster || cronJob?.cluster,
  });
  const [isSpawnDialogOpen, setIsSpawnDialogOpen] = useState(false);
  const [isPendingSuspend, setIsPendingSuspend] = useState(false);
  const isCronSuspended = cronJob?.spec?.suspend ?? false;

  const ownedJobs = useMemo(
    () =>
      jobs?.filter(job =>
        job.metadata.ownerReferences?.find(ref => ref.kind === 'CronJob' && ref.name === name)
      ) ?? [],
    [jobs, name]
  );

  function applySuspend(cronJob: CronJob, suspend: boolean) {
    setIsPendingSuspend(true);
    dispatch(
      clusterAction(
        () => cronJob.patch({ spec: { suspend } }).finally(() => setIsPendingSuspend(false)),
        {
          cancelCallback: () => setIsPendingSuspend(false),
          startMessage: suspend
            ? t('translation|Suspending CronJob {{ newItemName }}…', {
                newItemName: cronJob.metadata.name,
              })
            : t('translation|Resuming CronJob {{ newItemName }}…', {
                newItemName: cronJob.metadata.name,
              }),
          cancelledMessage: suspend
            ? t('translation|Cancelled suspending CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              })
            : t('translation|Cancelled resuming CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              }),
          successMessage: suspend
            ? t('translation|Suspended CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              })
            : t('translation|Resumed CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              }),
          errorMessage: suspend
            ? t('translation|Failed to suspend CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              })
            : t('translation|Failed to resume CronJob {{ newItemName }}.', {
                newItemName: cronJob.metadata.name,
              }),
        }
      )
    );
  }

  const actions = cronJob
    ? [
        // Job is a class, so AuthVisible can't infer the cluster from it; without
        // this it checks the URL cluster rather than the CronJob's owner cluster.
        <AuthVisible
          authVerb="create"
          item={Job}
          namespace={cronJob.getNamespace()}
          cluster={cluster || cronJob.cluster}
        >
          <ActionButton
            description={t('translation|Spawn Job')}
            onClick={() => setIsSpawnDialogOpen(true)}
            icon="mdi:lightning-bolt-circle"
          />
          {isSpawnDialogOpen && (
            <SpawnJobDialog
              cronJob={cronJob}
              cluster={cluster}
              onClose={() => setIsSpawnDialogOpen(false)}
            />
          )}
        </AuthVisible>,
        <AuthVisible authVerb="update" item={cronJob}>
          <ActionButton
            description={isCronSuspended ? t('translation|Resume') : t('translation|Suspend')}
            onClick={() => applySuspend(cronJob, !isCronSuspended)}
            icon={isCronSuspended ? 'mdi:play-circle' : 'mdi:pause-circle'}
            iconButtonProps={{ disabled: isPendingSuspend }}
          />
        </AuthVisible>,
      ]
    : [];

  return (
    <DetailsGrid
      resourceType={CronJob}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      actions={actions}
      extraInfo={item =>
        item && [
          {
            name: t('Schedule'),
            value: getSchedule(item, i18n.language),
          },
          {
            name: t('Service Account'),
            value: (
              <Link
                routeName="serviceAccount"
                params={{
                  namespace: item.metadata.namespace,
                  name:
                    item.spec?.jobTemplate?.spec?.template?.spec?.serviceAccountName ||
                    item.spec?.jobTemplate?.spec?.template?.spec?.serviceAccount ||
                    'default',
                }}
                activeCluster={item.cluster}
              >
                {item.spec?.jobTemplate?.spec?.template?.spec?.serviceAccountName ||
                  item.spec?.jobTemplate?.spec?.template?.spec?.serviceAccount ||
                  'default'}
              </Link>
            ),
          },
          {
            name: t('Time Zone'),
            value: item.spec.timeZone,
            hide: !item.spec.timeZone,
          },
          {
            name: t('Concurrency Policy'),
            value: item.spec.concurrencyPolicy,
            hide: !item.spec.concurrencyPolicy,
          },
          {
            name: t('translation|Suspend'),
            value: (item.spec?.suspend ?? false).toString(),
          },
          {
            name: t('Starting deadline'),
            value: `${item.spec.startingDeadlineSeconds}s`,
            hide: !item.spec.startingDeadlineSeconds,
          },
          {
            name: t('Successful Jobs History Limit'),
            value: item.spec.successfulJobsHistoryLimit,
            hide: item.spec.successfulJobsHistoryLimit === undefined,
          },
          {
            name: t('Failed Jobs History Limit'),
            value: item.spec.failedJobsHistoryLimit,
            hide: item.spec.failedJobsHistoryLimit === undefined,
          },
          {
            name: t('Last Schedule'),
            value: getLastScheduleTime(item),
          },
          {
            name: t('Last Successful Time'),
            value: item.status?.lastSuccessfulTime
              ? localeDate(item.status.lastSuccessfulTime)
              : '',
            hide: !item.status?.lastSuccessfulTime,
          },
          {
            name: t('Active Jobs'),
            value: item.status?.active?.length,
            hide: !item.status?.active?.length,
          },
        ]
      }
      extraSections={cronJob =>
        cronJob && [
          <JobsListRenderer
            jobs={ownedJobs}
            errors={errors}
            watchErrors={watchErrors}
            hasCompleteSnapshot={hasCompleteSnapshot}
            hideColumns={['namespace']}
            noNamespaceFilter
          />,
        ]
      }
    />
  );
}
