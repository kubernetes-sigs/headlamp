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

import Alert from '@mui/material/Alert';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useLocation } from 'react-router';
import DaemonSet from '../../../lib/k8s/daemonSet';
import Deployment from '../../../lib/k8s/deployment';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { clusterAction } from '../../../redux/clusterActionSlice';
import {
  EventStatus,
  HeadlampEventType,
  useEventCallback,
} from '../../../redux/headlampEventSlice';
import { AppDispatch } from '../../../redux/stores/store';
import ActionButton, { ButtonStyle } from '../ActionButton';
import ConfirmDialog from '../ConfirmDialog';
import AuthVisible from './AuthVisible';

export type RestartableResource = Deployment | StatefulSet | DaemonSet;

export function isRestartableResource(item: KubeObject): item is RestartableResource {
  return item instanceof Deployment || item instanceof StatefulSet || item instanceof DaemonSet;
}

/**
 * Returns whether a StatefulSet or DaemonSet uses the OnDelete update strategy. Its
 * controller does not replace pods when the template changes, so a restart only takes
 * effect for pods that are deleted afterwards.
 */
export function usesOnDeleteStrategy(item: RestartableResource): boolean {
  return (
    (item.kind === 'StatefulSet' || item.kind === 'DaemonSet') &&
    (item as StatefulSet | DaemonSet).spec?.updateStrategy?.type === 'OnDelete'
  );
}

interface RestartButtonProps {
  item: KubeObject;
  buttonStyle?: ButtonStyle;
  afterConfirm?: () => void;
}

export function RestartButton(props: RestartButtonProps) {
  const { item, buttonStyle, afterConfirm } = props;

  if (!item || !isRestartableResource(item)) {
    return null;
  }

  return <RestartButtonInner item={item} buttonStyle={buttonStyle} afterConfirm={afterConfirm} />;
}

function RestartButtonInner(
  props: { item: RestartableResource } & Omit<RestartButtonProps, 'item'>
) {
  const dispatch: AppDispatch = useDispatch();
  const { item, buttonStyle, afterConfirm } = props;
  const [openDialog, setOpenDialog] = useState(false);
  const location = useLocation();
  const { t } = useTranslation(['translation']);
  const dispatchRestartEvent = useEventCallback(HeadlampEventType.RESTART_RESOURCE);

  async function restartResource() {
    const patchData = {
      spec: {
        template: {
          metadata: {
            annotations: {
              'kubectl.kubernetes.io/restartedAt': new Date().toISOString(),
            },
          },
        },
      },
    };
    return item.patch(patchData);
  }

  function handleSave() {
    const itemName = item.metadata.name;

    dispatch(
      clusterAction(() => restartResource(), {
        startMessage: t('Restarting {{ itemName }}…', { itemName }),
        cancelledMessage: t('Cancelled restarting {{ itemName }}.', { itemName }),
        successMessage: t('Restarted {{ itemName }}.', { itemName }),
        errorMessage: t('Failed to restart {{ itemName }}.', { itemName }),
        cancelUrl: location.pathname,
        startUrl: item.getListLink(),
        errorUrl: item.getListLink(),
      })
    );
  }

  return (
    <>
      <AuthVisible
        item={item}
        authVerb="patch"
        onError={(err: Error) => {
          console.error(
            `Error while getting authorization for restart button in ${item.kind} ${item.metadata.namespace}/${item.metadata.name}:`,
            err
          );
        }}
      >
        <ActionButton
          description={t('translation|Restart')}
          buttonStyle={buttonStyle}
          onClick={() => {
            setOpenDialog(true);
          }}
          icon="mdi:restart"
        />
      </AuthVisible>
      <ConfirmDialog
        open={openDialog}
        title={t('translation|Restart')}
        description={
          <>
            {t('translation|Are you sure you want to restart {{ itemName }}?', {
              itemName: item.metadata.name,
            })}
            {usesOnDeleteStrategy(item) && (
              <Alert severity="warning" sx={{ mt: 2 }}>
                {t(
                  'translation|{{ itemName }} uses the OnDelete update strategy, so its pods are not replaced. Each pod restarts only when you delete it.',
                  { itemName: item.metadata.name }
                )}
              </Alert>
            )}
          </>
        }
        handleClose={() => setOpenDialog(false)}
        onConfirm={() => {
          dispatchRestartEvent({
            resource: item,
            status: EventStatus.CONFIRMED,
          });
          handleSave();
          if (afterConfirm) {
            afterConfirm();
          }
        }}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Restart')}
      />
    </>
  );
}
