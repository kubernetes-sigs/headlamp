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
import { TFunction } from 'i18next';
import { useSnackbar } from 'notistack';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useLocation } from 'react-router-dom';
import { isUnverifiedNamespace } from '../../../lib/k8s/api/v2/useKubeObjectList';
import { KubeObject, KubeObjectInterface } from '../../../lib/k8s/KubeObject';
import { normalizeBaselineForPatch } from '../../../lib/k8s/patchUtils';
import {
  captureObjectIdentityGeneration,
  getClusterIdentityGeneration,
  IDENTITY_RESET_EVENT,
} from '../../../lib/queryClient';
import { CallbackActionOptions, clusterAction } from '../../../redux/clusterActionSlice';
import {
  EventStatus,
  HeadlampEventType,
  useEventCallback,
} from '../../../redux/headlampEventSlice';
import { AppDispatch } from '../../../redux/stores/store';
import { Activity } from '../../activity/Activity';
import ActionButton, { ButtonStyle } from '../ActionButton';
import AuthVisible from './AuthVisible';
import EditorDialog from './EditorDialog';
import { fetchLatestKubeObject } from './fetchLatestKubeObject';
import ViewButton from './ViewButton';

interface EditButtonProps {
  item: KubeObject;
  options?: CallbackActionOptions;
  buttonStyle?: ButtonStyle;
  afterConfirm?: () => void;
}

// What the API server says when a JSON Patch can't be applied to the current object,
// e.g. when one of our list `test` ops fails because the list changed meanwhile.
const PATCH_NOT_APPLICABLE_MESSAGE =
  'the server rejected our request due to an error in our request';

function makeErrorMessage(err: any, t: TFunction) {
  const status = err?.status;
  const patchNotApplicable =
    status === 422 && String(err?.message ?? '').includes(PATCH_NOT_APPLICABLE_MESSAGE);
  if (status === 409 || patchNotApplicable) {
    return t(
      'translation|This resource was modified by another process. Close the editor, review the latest version, and reapply your changes.'
    );
  }
  if (typeof status === 'number') {
    return t('translation|Failed to perform operation: code {{ status }}.', { status });
  }
  const fallbackMessage = t('translation|unknown error');
  return t('translation|Failed to perform operation: {{ message }}.', {
    message: err?.message || fallbackMessage,
  });
}

interface EditorActivityContentProps {
  item: KubeObject;
  activityId: string;
  identityGeneration: string;
  options: CallbackActionOptions;
  afterConfirm?: () => void;
}

/**
 * Content rendered inside the edit Activity. It owns the live watch and the save
 * flow, so their lifecycle is tied to the Activity itself rather than to the
 * EditButton that launched it. This keeps conflict detection working even if the
 * user navigates away from the originating page while the editor stays open
 * (Activities are minimized on navigation, not closed).
 */
function EditorActivityContent({
  item,
  activityId,
  identityGeneration,
  options,
  afterConfirm,
}: EditorActivityContentProps) {
  const dispatch: AppDispatch = useDispatch();
  const location = useLocation();
  const { t } = useTranslation(['translation', 'resource']);
  const dispatchHeadlampEditEvent = useEventCallback(HeadlampEventType.EDIT_RESOURCE);
  const [errorMessage, setErrorMessage] = React.useState<string>('');
  const identityGenerationRef = React.useRef(identityGeneration);
  const [identityIsCurrent, setIdentityIsCurrent] = React.useState(
    () => identityGenerationRef.current === getClusterIdentityGeneration(item.cluster)
  );

  React.useEffect(() => {
    const closeForIdentityReset = (event: Event) => {
      const changedCluster = (event as CustomEvent<{ cluster?: string }>).detail?.cluster;
      if (
        (!changedCluster || changedCluster === item.cluster) &&
        identityGenerationRef.current !== getClusterIdentityGeneration(item.cluster)
      ) {
        setIdentityIsCurrent(false);
        Activity.close(activityId);
      }
    };
    if (identityGenerationRef.current !== getClusterIdentityGeneration(item.cluster)) {
      setIdentityIsCurrent(false);
      Activity.close(activityId);
    }
    window.addEventListener(IDENTITY_RESET_EVENT, closeForIdentityReset);
    return () => window.removeEventListener(IDENTITY_RESET_EVENT, closeForIdentityReset);
  }, [activityId, item.cluster]);

  // Live watch, so the open editor keeps receiving resourceVersion updates for as
  // long as this Activity is open, regardless of the page that launched it.
  const ItemClass = item.constructor as (new (...args: any) => KubeObject) & typeof KubeObject;
  const [watchedItem] = ItemClass.useGet(item.metadata.name, item.metadata.namespace, {
    cluster: item.cluster,
    initialData: item,
  });

  // `item` is the freshest version we explicitly fetched to launch this editor.
  // `initialData` above is only honoured when useGet's cache has no entry yet — a
  // pre-existing cache entry (e.g. from the details page this was launched from) can
  // still serve stale data, and the watch ignores its own initial ADDED event, so that
  // staleness can otherwise outlive `item`. Only trust watchedItem once it reports a
  // version at least as new as the one we launched with.
  const initialVersionRef = React.useRef(item.metadata?.resourceVersion ?? '');
  const watchedIsFresh = React.useMemo(() => {
    if (!watchedItem) {
      return false;
    }
    const watchedVersion = watchedItem.metadata?.resourceVersion ?? '';
    const initialVersion = initialVersionRef.current;
    if (watchedVersion === initialVersion) {
      return true;
    }
    const watchedNum = Number(watchedVersion);
    const initialNum = Number(initialVersion);
    if (Number.isFinite(watchedNum) && Number.isFinite(initialNum)) {
      return watchedNum >= initialNum;
    }
    // Non-numeric resourceVersion is opaque per the API contract — can't compare, so
    // trust the watch rather than getting stuck on `item` forever.
    return true;
  }, [watchedItem]);
  const watched = watchedIsFresh ? watchedItem! : item;
  const watchedVersion = watched.metadata?.resourceVersion ?? '';
  // Keep the editor item reference stable across renders, recomputing only when the
  // resourceVersion changes or when the watch first resolves (watchedItem null -> set,
  // even at the same version) — so the editor renders the live object and EditorDialog
  // re-evaluates its conflict check on real updates rather than on every watch tick.
  // `editorSource` is the whole object behind `editorItem`, which leaves out the class's
  // `readOnlyFields`.
  const [editorItem, editorSource] = React.useMemo(
    () => [
      watched.getEditableObject() as KubeObjectInterface,
      watched.jsonData as KubeObjectInterface,
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [watchedVersion, Boolean(watchedItem)]
  );

  // Keep the patch baseline tied to the object the editor opens with, which can be a
  // newer watched version than `item`. Later watch updates must not rebase unsaved
  // edits onto a different server version.
  const originalItemRef = React.useRef<KubeObjectInterface>(normalizeBaselineForPatch(editorItem));
  // The whole server object the baseline was taken from. The patch checks lists against
  // the server's object, so it needs any read-only fields the baseline leaves out.
  const serverItemRef = React.useRef<KubeObjectInterface>(editorSource);

  async function updateFunc(newItem: KubeObjectInterface) {
    if (identityGeneration !== getClusterIdentityGeneration(item.cluster)) {
      Activity.close(activityId);
      throw new Error('The cluster identity changed before the edit could be applied.');
    }

    const original = originalItemRef.current;
    try {
      const updated = await item.patchUpdate(original, newItem, serverItemRef.current);
      // Use a normalized clone of the modified object (what the editor shows)
      // as the new baseline, not the server response which includes
      // server-managed fields the editor may not display.
      originalItemRef.current = normalizeBaselineForPatch(newItem);
      serverItemRef.current = updated;
      Activity.close(activityId);
    } catch (err) {
      Activity.update(activityId, { minimized: false });
      setErrorMessage(makeErrorMessage(err, t));
      throw err;
    }
  }

  const applyFunc = React.useCallback(updateFunc, [item, activityId, identityGeneration, t]);

  // Called when the user discards their edits via "Undo Changes" while a conflict
  // warning is showing, or when the editor picks up a newer version before the user
  // has typed anything. Rebase the patch baseline to match, so a subsequent edit +
  // save diffs against the version the editor now shows rather than the stale one.
  // Never called while the user's unsaved edits are being preserved (no Undo click),
  // so a plain "keep editing through the warning" save still diffs against the
  // version the user actually started from.
  // The editor only rebases onto the version it shows, so `editorSource` is that version's
  // whole object. If the versions don't match, fall back to the rebased object itself.
  // A rebased object without a version (hidden by `readOnlyFields`) is the shown one.
  const handleBaselineAccepted = React.useCallback(
    (rebasedItem: KubeObjectInterface) => {
      originalItemRef.current = normalizeBaselineForPatch(rebasedItem);
      const rebasedVersion = rebasedItem.metadata?.resourceVersion;
      const sameVersion =
        !rebasedVersion || editorSource?.metadata?.resourceVersion === rebasedVersion;
      serverItemRef.current = sameVersion ? editorSource : rebasedItem;
    },
    [editorSource]
  );

  const handleSave = React.useCallback(
    (items: KubeObjectInterface[]) => {
      const newItemDef = Array.isArray(items) ? items[0] : items;
      const cancelUrl = location.pathname;
      const itemName = item.metadata.name;

      Activity.update(activityId, { minimized: true });
      dispatch(
        clusterAction(() => applyFunc(newItemDef), {
          startMessage: t('translation|Applying changes to {{ itemName }}…', { itemName }),
          cancelledMessage: t('translation|Cancelled changes to {{ itemName }}.', { itemName }),
          successMessage: t('translation|Applied changes to {{ itemName }}.', { itemName }),
          errorMessage: t('translation|Failed to apply changes to {{ itemName }}.', { itemName }),
          cancelUrl,
          errorUrl: cancelUrl,
          ...options,
        })
      );

      dispatchHeadlampEditEvent({
        resource: item,
        status: EventStatus.CLOSED,
      });
      if (afterConfirm) {
        afterConfirm();
      }
    },
    [
      activityId,
      afterConfirm,
      applyFunc,
      dispatch,
      dispatchHeadlampEditEvent,
      item,
      location,
      options,
      t,
    ]
  );

  const handleClose = React.useCallback(() => {
    Activity.close(activityId);
  }, [activityId]);

  if (!identityIsCurrent) return null;

  return (
    <EditorDialog
      noDialog
      item={editorItem}
      open
      onClose={handleClose}
      onSave={handleSave}
      allowToHideManagedFields
      errorMessage={errorMessage}
      onEditorChanged={() => setErrorMessage('')}
      onBaselineAccepted={handleBaselineAccepted}
    />
  );
}

export default function EditButton(props: EditButtonProps) {
  const { item, options = {}, buttonStyle, afterConfirm } = props;
  const [isReadOnly, setIsReadOnly] = React.useState(false);
  const { t } = useTranslation(['translation', 'resource']);
  const { enqueueSnackbar } = useSnackbar();
  const dispatchHeadlampEditEvent = useEventCallback(HeadlampEventType.EDIT_RESOURCE);
  // A namespace placeholder has no uid, so it is told apart by its cluster and name instead.
  const activityId =
    'edit-' +
    (item.metadata.uid ??
      `${item.cluster}/${item.kind}/${item.metadata.namespace ?? ''}/${item.metadata.name}`);
  const editRequestRef = React.useRef(0);
  const identityGeneration = captureObjectIdentityGeneration(item, item.cluster);

  if (!item) {
    return null;
  }

  return (
    <>
      <AuthVisible
        item={item}
        authVerb="update"
        onError={(err: Error) => {
          console.error(`Error while getting authorization for edit button in ${item}:`, err);
          setIsReadOnly(true);
        }}
        onAuthResult={({ allowed }) => {
          setIsReadOnly(!allowed);
        }}
      >
        {!isReadOnly && (
          <ActionButton
            description={t('translation|Edit')}
            buttonStyle={buttonStyle}
            onClick={async () => {
              const requestIdentityGeneration = identityGeneration;
              if (requestIdentityGeneration !== getClusterIdentityGeneration(item.cluster)) {
                return;
              }

              const requestId = ++editRequestRef.current;
              if (afterConfirm) {
                afterConfirm();
              }
              let editorItem = item;
              try {
                editorItem = await fetchLatestKubeObject(item);
              } catch (err) {
                if (
                  requestId !== editRequestRef.current ||
                  requestIdentityGeneration !== getClusterIdentityGeneration(item.cluster)
                ) {
                  return;
                }

                const status = (err as any)?.status;
                const message = makeErrorMessage(err, t);
                console.error(
                  'Error while fetching latest resource for YAML edit:',
                  {
                    kind: item.kind,
                    name: item.metadata.name,
                    namespace: item.metadata.namespace,
                    cluster: item.cluster,
                  },
                  err
                );
                const isPartialSecret = item.kind === 'Secret' && 'dataCount' in item.jsonData;
                // A placeholder for a namespace the user cannot get has none of its real
                // labels, so saving an edit based on it would overwrite them.
                if (
                  !isPartialSecret &&
                  !isUnverifiedNamespace(item) &&
                  (status === 401 || status === 403)
                ) {
                  enqueueSnackbar(message, { variant: 'warning' });
                  editorItem = item;
                } else {
                  enqueueSnackbar(message, { variant: 'error' });
                  return;
                }
              }

              if (
                requestId !== editRequestRef.current ||
                requestIdentityGeneration !== getClusterIdentityGeneration(item.cluster)
              ) {
                return;
              }

              Activity.close(activityId);
              Activity.launch({
                id: activityId,
                title: t('translation|Edit') + ': ' + editorItem.metadata.name,
                icon: <Icon icon="mdi:pencil" />,
                cluster: editorItem.cluster,
                content: (
                  <EditorActivityContent
                    item={editorItem}
                    activityId={activityId}
                    identityGeneration={requestIdentityGeneration}
                    options={options}
                    afterConfirm={afterConfirm}
                  />
                ),
                location: 'full',
              });

              dispatchHeadlampEditEvent({
                resource: editorItem,
                status: EventStatus.OPENED,
              });
            }}
            icon="mdi:pencil"
          />
        )}
      </AuthVisible>
      {isReadOnly && identityGeneration === getClusterIdentityGeneration(item.cluster) && (
        <ViewButton item={item} />
      )}
    </>
  );
}
