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
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import { getCluster } from '../../lib/cluster';
import { kubeObjectQueryKey } from '../../lib/k8s/api/v2/hooks';
import CertificateSigningRequest, {
  DEFAULT_APPROVE_MESSAGE,
  DEFAULT_APPROVE_REASON,
  DEFAULT_DENY_MESSAGE,
  DEFAULT_DENY_REASON,
} from '../../lib/k8s/certificateSigningRequest';
import type { KubeCondition } from '../../lib/k8s/cluster';
import {
  captureObjectIdentityGeneration,
  getClusterIdentityGeneration,
  registerIdentityQueryClient,
} from '../../lib/queryClient';
import { formatDuration } from '../../lib/util';
import { clusterAction } from '../../redux/clusterActionSlice';
import type { AppDispatch } from '../../redux/stores/store';
import ActionButton from '../common/ActionButton';
import { ConditionList } from '../common/ConditionList';
import { ValueLabel } from '../common/Label';
import { DetailsGrid } from '../common/Resource';
import AuthVisible from '../common/Resource/AuthVisible';
import CopyButton from '../common/Resource/CopyButton';
import SectionBox from '../common/SectionBox';
import CertificateSigningRequestStatus from './CertificateSigningRequestStatus';

type CSRApprovalAction = 'approve' | 'deny';

function getCSRSubmitKey(csr: CertificateSigningRequest, cluster?: string): string {
  return `${cluster || csr.cluster}:${csr.metadata.uid || csr.getName()}`;
}

function CSRApprovalAuthVisible(props: {
  item: CertificateSigningRequest;
  cluster?: string;
  children: React.ReactNode;
}) {
  const { item, cluster, children } = props;
  const queryClient = useQueryClient();
  const authCluster = cluster || item.cluster || undefined;
  const cacheCluster = authCluster ?? getCluster() ?? '';
  const signerName = item.signerName;

  useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);

  const { data: signerAllowed } = useQuery<boolean>({
    enabled: !!signerName,
    queryKey: ['auth', cacheCluster, 'csrSigner', signerName],
    queryFn: () =>
      CertificateSigningRequest.canApproveSigner(signerName, cacheCluster || undefined),
  });

  if (!signerAllowed) {
    return null;
  }

  return (
    <AuthVisible
      item={item}
      authVerb="update"
      subresource="approval"
      cluster={cacheCluster || undefined}
    >
      {children}
    </AuthVisible>
  );
}

function CSRApprovalDialog(props: {
  action: CSRApprovalAction;
  csr: CertificateSigningRequest;
  cluster?: string;
  onClose: () => void;
  onSubmitStart: (key: string) => void;
  onSubmitEnd: (key: string) => void;
}) {
  const { action, csr, cluster, onClose, onSubmitStart, onSubmitEnd } = props;
  const { t } = useTranslation(['translation']);
  const dispatch: AppDispatch = useDispatch();
  const queryClient = useQueryClient();
  const isApprove = action === 'approve';

  const [reason, setReason] = useState(isApprove ? DEFAULT_APPROVE_REASON : DEFAULT_DENY_REASON);
  const [message, setMessage] = useState(
    isApprove ? DEFAULT_APPROVE_MESSAGE : DEFAULT_DENY_MESSAGE
  );
  const confirmedRef = useRef(false);

  function handleConfirm() {
    if (confirmedRef.current) {
      return;
    }
    confirmedRef.current = true;

    const csrName = csr.getName();
    const submitKey = getCSRSubmitKey(csr, cluster);
    const targetCluster = cluster || csr.cluster || undefined;
    const cacheCluster = targetCluster ?? getCluster() ?? '';
    const identityGeneration = captureObjectIdentityGeneration(csr, cacheCluster);
    const queryKey = kubeObjectQueryKey({
      cluster: cacheCluster,
      endpoint: CertificateSigningRequest.apiEndpoint.apiInfo[0],
      name: csrName,
    });
    const options = {
      reason,
      message,
      cluster: cacheCluster || undefined,
    };

    onClose();
    onSubmitStart(submitKey);

    dispatch(
      clusterAction(
        () => {
          if (
            identityGeneration !== getClusterIdentityGeneration(cacheCluster) ||
            (!cacheCluster && (getCluster() || '') !== '')
          ) {
            onSubmitEnd(submitKey);
            return Promise.reject(
              new Error('The cluster identity changed before the CSR decision could be applied.')
            );
          }

          return (isApprove ? csr.approve(options) : csr.deny(options))
            .then(updated => {
              if (identityGeneration === getClusterIdentityGeneration(cacheCluster)) {
                void queryClient.invalidateQueries({ queryKey, exact: true });
              }
              return updated;
            })
            .finally(() => onSubmitEnd(submitKey));
        },
        {
          cancelCallback: () => onSubmitEnd(submitKey),
          startMessage: isApprove
            ? t('translation|Approving CertificateSigningRequest {{ newItemName }}…', {
                newItemName: csrName,
              })
            : t('translation|Denying CertificateSigningRequest {{ newItemName }}…', {
                newItemName: csrName,
              }),
          cancelledMessage: isApprove
            ? t('translation|Cancelled approving CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              })
            : t('translation|Cancelled denying CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              }),
          successMessage: isApprove
            ? t('translation|Approved CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              })
            : t('translation|Denied CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              }),
          errorMessage: isApprove
            ? t('translation|Failed to approve CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              })
            : t('translation|Failed to deny CertificateSigningRequest {{ newItemName }}.', {
                newItemName: csrName,
              }),
        }
      )
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      aria-labelledby="csr-approval-dialog-title"
      aria-describedby="csr-approval-dialog-description"
      maxWidth="sm"
      fullWidth
    >
      <DialogTitle id="csr-approval-dialog-title">
        {isApprove
          ? t('translation|Approve Certificate Signing Request')
          : t('translation|Deny Certificate Signing Request')}
      </DialogTitle>
      <DialogContent>
        <DialogContentText id="csr-approval-dialog-description">
          {isApprove
            ? t(
                'translation|Are you sure you want to approve CertificateSigningRequest {{ name }}?',
                {
                  name: csr.getName(),
                }
              )
            : t('translation|Are you sure you want to deny CertificateSigningRequest {{ name }}?', {
                name: csr.getName(),
              })}
        </DialogContentText>
        <TextField
          id="csr-approval-reason"
          label={t('translation|Reason')}
          value={reason}
          onChange={e => setReason(e.target.value)}
          margin="normal"
          fullWidth
          size="small"
        />
        <TextField
          id="csr-approval-message"
          label={t('translation|Message')}
          value={message}
          onChange={e => setMessage(e.target.value)}
          margin="normal"
          fullWidth
          multiline
          minRows={2}
          size="small"
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} color="primary">
          {t('translation|Cancel')}
        </Button>
        <Button onClick={handleConfirm} color={isApprove ? 'primary' : 'error'} variant="contained">
          {isApprove ? t('translation|Approve') : t('translation|Deny')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** PEM shown as it is, since nothing in the frontend parses it. */
function PEMBlock(props: { title: string; text: string }) {
  return (
    <SectionBox title={props.title}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, px: 2, pb: 1 }}>
        <Typography
          component="pre"
          variant="body2"
          sx={{
            fontFamily: 'monospace',
            margin: 0,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            flexGrow: 1,
          }}
        >
          {props.text}
        </Typography>
        <CopyButton text={props.text} />
      </Box>
    </SectionBox>
  );
}

export default function CertificateSigningRequestDetails(props: {
  name?: string;
  cluster?: string;
}) {
  const params = useParams<{ name: string }>();
  const { name = params.name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const [pendingAction, setPendingAction] = useState<{
    action: CSRApprovalAction;
    csr: CertificateSigningRequest;
  } | null>(null);
  const [submittingKeys, setSubmittingKeys] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setPendingAction(null);
  }, [name, cluster]);

  return (
    <>
      <DetailsGrid
        resourceType={CertificateSigningRequest}
        name={name}
        cluster={cluster}
        withEvents
        onResourceUpdate={item => {
          if (!item) {
            setPendingAction(null);
            return;
          }
          const updatedKey = getCSRSubmitKey(item, cluster);
          setPendingAction(current => {
            if (!current || getCSRSubmitKey(current.csr, cluster) !== updatedKey) {
              return null;
            }
            if (item.state !== 'Pending') {
              return null;
            }
            return { ...current, csr: item };
          });
        }}
        actions={item => {
          if (!item || item.state !== 'Pending') {
            return [];
          }

          const itemKey = getCSRSubmitKey(item, cluster);
          const isSubmitting = submittingKeys.has(itemKey);
          const targetCluster = cluster || item.cluster || undefined;

          return [
            {
              id: 'approve',
              action: (
                <CSRApprovalAuthVisible key="approve" item={item} cluster={targetCluster}>
                  <ActionButton
                    description={t('translation|Approve')}
                    icon="mdi:check-circle-outline"
                    onClick={() => setPendingAction({ action: 'approve', csr: item })}
                    iconButtonProps={{ disabled: isSubmitting }}
                  />
                </CSRApprovalAuthVisible>
              ),
            },
            {
              id: 'deny',
              action: (
                <CSRApprovalAuthVisible key="deny" item={item} cluster={targetCluster}>
                  <ActionButton
                    description={t('translation|Deny')}
                    icon="mdi:cancel"
                    onClick={() => setPendingAction({ action: 'deny', csr: item })}
                    iconButtonProps={{ disabled: isSubmitting }}
                  />
                </CSRApprovalAuthVisible>
              ),
            },
          ];
        }}
        extraInfo={item =>
          item && [
            {
              name: t('translation|Status'),
              value: <CertificateSigningRequestStatus state={item.state} />,
            },
            {
              name: t('translation|Signer'),
              value: item.signerName,
            },
            {
              name: t('translation|Requestor'),
              value: item.requestor,
              hide: !item.requestor,
            },
            {
              name: t('translation|Requestor UID'),
              value: item.requestorUid,
              hide: !item.requestorUid,
            },
            {
              name: t('glossary|Groups'),
              value: item.groups.join(', '),
              hide: item.groups.length === 0,
            },
            {
              name: t('translation|Requestor Extra'),
              // Plain text like Groups: values such as a credential ID are what you look for
              // when auditing a request, so they are shown whole instead of truncated.
              value: (
                <Box>
                  {Object.entries(item.extra).map(([key, values]) => (
                    <Box key={key} sx={{ overflowWrap: 'anywhere' }}>
                      <ValueLabel>{`${key}: ${values.join(', ')}`}</ValueLabel>
                    </Box>
                  ))}
                </Box>
              ),
              hide: Object.keys(item.extra).length === 0,
            },
            {
              name: t('translation|Usages'),
              value: item.usages.join(', '),
              hide: item.usages.length === 0,
            },
            {
              name: t('translation|Requested Duration'),
              value:
                item.expirationSeconds &&
                `${formatDuration(item.expirationSeconds * 1000)} (${item.expirationSeconds}s)`,
              hide: !item.expirationSeconds,
            },
          ]
        }
        extraSections={item =>
          item && [
            {
              id: 'headlamp.csr-conditions',
              section: (
                <SectionBox title={t('translation|Conditions')}>
                  {/* CSR conditions carry lastUpdateTime and never a lastProbeTime, which
                      the shared condition type marks as required. */}
                  <ConditionList
                    conditions={item.conditions as unknown as KubeCondition[]}
                    errorConditionTypes={['Denied', 'Failed']}
                    showLastUpdate
                  />
                </SectionBox>
              ),
            },
            {
              id: 'headlamp.csr-request',
              section: <PEMBlock title={t('translation|Request')} text={item.requestPEM} />,
            },
            {
              id: 'headlamp.csr-certificate',
              section: item.isIssued ? (
                <PEMBlock title={t('translation|Issued Certificate')} text={item.certificatePEM} />
              ) : null,
            },
          ]
        }
      />
      {pendingAction && (
        <CSRApprovalDialog
          key={`${pendingAction.action}:${getCSRSubmitKey(pendingAction.csr, cluster)}`}
          action={pendingAction.action}
          csr={pendingAction.csr}
          cluster={cluster}
          onClose={() => setPendingAction(null)}
          onSubmitStart={key => setSubmittingKeys(prev => new Set(prev).add(key))}
          onSubmitEnd={key =>
            setSubmittingKeys(prev => {
              if (!prev.has(key)) {
                return prev;
              }
              const next = new Set(prev);
              next.delete(key);
              return next;
            })
          }
        />
      )}
    </>
  );
}
