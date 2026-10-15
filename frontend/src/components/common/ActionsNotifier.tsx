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
import { visuallyHidden } from '@mui/utils';
import _ from 'lodash';
import { useSnackbar } from 'notistack';
import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useHistory } from 'react-router-dom';
import { CLUSTER_ACTION_GRACE_PERIOD, ClusterAction } from '../../redux/clusterActionSlice';
import { useTypedSelector } from '../../redux/hooks';

export interface PureActionsNotifierProps {
  clusterActions: { [x: string]: ClusterAction };
  dispatch: (action: { type: string }) => void;
}

function ActionMessage({ message, executeAt }: { message: string; executeAt?: number }) {
  const { t } = useTranslation();
  const [seconds, setSeconds] = useState(() =>
    executeAt === undefined ? 0 : Math.max(0, Math.ceil((executeAt - Date.now()) / 1000))
  );
  // Announced once; the ticking countdown is hidden from assistive tech so the
  // snackbar's role="alert" container is not re-announced every second.
  const [initialSeconds] = useState(seconds);

  React.useEffect(() => {
    if (executeAt === undefined || executeAt <= Date.now()) {
      return;
    }
    // The initial value comes from the state initializer; only ticks update it.
    const timer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((executeAt - Date.now()) / 1000));
      setSeconds(remaining);
      if (remaining === 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [executeAt]);
  // Hide the countdown once the action is no longer pending.
  const shownSeconds = executeAt === undefined ? 0 : seconds;

  return (
    <>
      {message}
      {initialSeconds > 0 && executeAt !== undefined && (
        <Box component="span" sx={visuallyHidden}>
          {' '}
          {t('translation|Runs in {{ seconds }}s', { seconds: initialSeconds })}
        </Box>
      )}
      {shownSeconds > 0 && (
        <span aria-hidden="true">
          {' '}
          {t('translation|({{ seconds }}s)', { seconds: shownSeconds })}
        </span>
      )}
    </>
  );
}

function PureActionsNotifier({ dispatch, clusterActions }: PureActionsNotifierProps) {
  const { enqueueSnackbar, closeSnackbar } = useSnackbar();
  const history = useHistory();
  const snackbarRefs = useRef<{ [id: string]: string | undefined }>({});

  function handleAction(clusterAction: ClusterAction) {
    if (_.isEmpty(clusterAction)) {
      return;
    }

    if (clusterAction.url && history.location.pathname !== clusterAction.url) {
      history.push(clusterAction.url);
    }

    const action = () => (
      <React.Fragment>
        {(clusterAction.buttons || []).map(({ label, actionToDispatch }, i) => (
          <Button
            key={i}
            sx={{
              color: 'white',
              textTransform: 'none',
            }}
            variant="text"
            size="small"
            onClick={() => {
              dispatch({ type: actionToDispatch });
            }}
          >
            {label}
          </Button>
        ))}
      </React.Fragment>
    );

    // The original idea was to reuse the Snackbar with the same key.
    // However, with notistack it proved to be complicated, so we dismiss+show
    // Snackbars as needed instead.
    if (clusterAction.dismissSnackbar) {
      closeSnackbar(clusterAction.dismissSnackbar);
    }

    const prevKey = snackbarRefs.current[clusterAction.id];
    const uniqueKey = `${clusterAction.key || clusterAction.id}-${Date.now()}`;

    if (prevKey && prevKey !== uniqueKey) {
      closeSnackbar(prevKey);
    }

    if (clusterAction.message) {
      // Check for success or error states
      const refKey =
        clusterAction.state === 'complete'
          ? `${clusterAction.id}-complete`
          : clusterAction.state === 'error'
          ? `${clusterAction.id}-error`
          : clusterAction.id;

      if (!snackbarRefs.current[refKey]) {
        snackbarRefs.current[refKey] = uniqueKey;
        enqueueSnackbar(
          <ActionMessage
            message={clusterAction.message}
            executeAt={clusterAction.state === 'start' ? clusterAction.executeAt : undefined}
          />,
          {
            key: uniqueKey,
            autoHideDuration: clusterAction.autoHideDuration || CLUSTER_ACTION_GRACE_PERIOD,
            action,
            style: { whiteSpace: 'pre-line' },
            ...clusterAction.snackbarProps,
          }
        );
      }
    }
  }

  React.useEffect(
    () => {
      for (const clusterAction of Object.values(clusterActions)) {
        handleAction(clusterAction);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clusterActions]
  );

  React.useEffect(() => {
    return () => {
      Object.keys(snackbarRefs.current).forEach(key => {
        closeSnackbar(snackbarRefs.current[key]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
        delete snackbarRefs.current[key];
      });
    };
  }, [closeSnackbar]);

  return null;
}

export { PureActionsNotifier };

export default function ActionsNotifier() {
  const dispatch = useDispatch();
  const clusterActions = useTypedSelector(state => state.clusterAction, _.isEqual);

  return <PureActionsNotifier dispatch={dispatch} clusterActions={clusterActions} />;
}
