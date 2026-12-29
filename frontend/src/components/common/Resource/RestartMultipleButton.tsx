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
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useLocation } from 'react-router-dom';
import { clusterAction } from '../../../redux/clusterActionSlice';
import {
  EventStatus,
  HeadlampEventType,
  useEventCallback,
} from '../../../redux/headlampEventSlice';
import { AppDispatch } from '../../../redux/stores/store';
import ActionButton, { ButtonStyle } from '../ActionButton';
import ConfirmDialog from '../ConfirmDialog';
import { RestartableResource } from './RestartButton';
import { usesOnDeleteStrategy } from './restartStrategy';

interface RestartMultipleButtonProps {
  items: RestartableResource[];
  buttonStyle?: ButtonStyle;
  afterConfirm?: () => void;
}

function RestartMultipleButtonDescription(props: Pick<RestartMultipleButtonProps, 'items'>) {
  const { t } = useTranslation(['translation']);
  const onDeleteItems = props.items.filter(usesOnDeleteStrategy);
  return (
    <>
      {t('Are you sure you want to restart the following items?')}
      <ul>
        {props.items.map(item => (
          <li key={item.metadata.uid}>{item.metadata.name}</li>
        ))}
      </ul>
      {onDeleteItems.length === 1 && (
        <Alert severity="warning">
          {t(
            'translation|{{ itemName }} uses the OnDelete update strategy, so its pods are not replaced. Each pod restarts only when you delete it.',
            { itemName: onDeleteItems[0].metadata.name }
          )}
        </Alert>
      )}
      {onDeleteItems.length > 1 && (
        <Alert severity="warning">
          {t(
            'translation|{{ itemNames }} use the OnDelete update strategy, so their pods are not replaced. Each pod restarts only when you delete it.',
            { itemNames: onDeleteItems.map(item => item.metadata.name).join(', ') }
          )}
        </Alert>
      )}
    </>
  );
}

export default function RestartMultipleButton(props: RestartMultipleButtonProps) {
  const dispatch: AppDispatch = useDispatch();
  const { items, buttonStyle, afterConfirm } = props;
  const [openDialog, setOpenDialog] = React.useState(false);
  const { t } = useTranslation(['translation']);
  const location = useLocation();
  const dispatchRestartEvent = useEventCallback(HeadlampEventType.RESTART_RESOURCES);

  async function restartResources() {
    return Promise.all(
      items.map(item => {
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
      })
    );
  }

  const handleRestart = () => {
    const itemsLength = items.length;

    dispatch(
      clusterAction(() => restartResources(), {
        startMessage: t('Restarting {{ itemsLength }} items…', { itemsLength }),
        cancelledMessage: t('Cancelled restarting {{ itemsLength }} items.', { itemsLength }),
        successMessage: t('Restarted {{ itemsLength }} items.', { itemsLength }),
        errorMessage: t('Failed to restart {{ itemsLength }} items.', { itemsLength }),
        cancelUrl: location.pathname,
        startUrl: location.pathname,
        errorUrl: location.pathname,
      })
    );
  };

  return (
    <>
      <ActionButton
        description={t('translation|Restart items')}
        buttonStyle={buttonStyle}
        onClick={() => {
          setOpenDialog(true);
        }}
        icon="mdi:restart"
      />
      {openDialog && (
        <ConfirmDialog
          open={openDialog}
          title={t('translation|Restart items')}
          description={<RestartMultipleButtonDescription items={items} />}
          handleClose={() => setOpenDialog(false)}
          onConfirm={() => {
            handleRestart();
            dispatchRestartEvent({
              resources: items,
              status: EventStatus.CONFIRMED,
            });
            if (afterConfirm) {
              afterConfirm();
            }
          }}
          cancelLabel={t('Cancel')}
          confirmLabel={t('Restart')}
        />
      )}
    </>
  );
}
