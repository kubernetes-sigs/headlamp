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

import { Base64 } from 'js-base64';
import { getCluster } from '../cluster';
import { getClusterIdentityGeneration, isObjectIdentityCurrent } from '../queryClient';
import { clusterRequest, put } from './api/v1/clusterRequests';
import { getApiRoot } from './api/v1/formatUrl';
import type { ApiError } from './api/v2/ApiError';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';

export const DEFAULT_APPROVE_REASON = 'HeadlampApprove';
export const DEFAULT_APPROVE_MESSAGE = 'This CSR was approved by Headlamp';
export const DEFAULT_DENY_REASON = 'HeadlampDeny';
export const DEFAULT_DENY_MESSAGE = 'This CSR was denied by Headlamp';

const MAX_APPROVAL_RETRIES = 5;

export interface CSRApprovalOptions {
  /** Short machine-readable reason recorded on the approval condition. */
  reason?: string;
  /** Human-readable explanation recorded on the approval condition. */
  message?: string;
  /** Cluster to send the approval update to; defaults to this object's cluster. */
  cluster?: string;
}

/**
 * A condition on a signing request. Unlike most Kubernetes conditions these carry a
 * lastUpdateTime as well, and only one of Approved or Denied may ever be set.
 */
export interface CertificateSigningRequestCondition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
  lastUpdateTime?: string;
  lastTransitionTime?: string;
}

export interface CertificateSigningRequestSpec {
  /** The PKCS#10 certificate request, PEM encoded and then base64 encoded. */
  request: string;
  /** Who is being asked to sign, e.g. kubernetes.io/kube-apiserver-client. */
  signerName: string;
  /** Requested lifetime of the certificate. The signer may issue a shorter one. */
  expirationSeconds?: number;
  usages?: string[];
  /** The user that created the request, filled in by the API server. */
  username?: string;
  uid?: string;
  groups?: string[];
  extra?: Record<string, string[]>;
}

export interface KubeCertificateSigningRequest extends KubeObjectInterface {
  spec: CertificateSigningRequestSpec;
  status?: {
    conditions?: CertificateSigningRequestCondition[];
    /** The issued certificate, PEM encoded and then base64 encoded. */
    certificate?: string;
  };
}

/**
 * What a request is waiting for or what happened to it. Kubernetes reports this as a
 * set of conditions plus a certificate field, which is what kubectl folds into the
 * single CONDITION column.
 */
export type CertificateSigningRequestState =
  | 'Pending'
  | 'Approved'
  | 'Denied'
  | 'Failed'
  | 'Issued';

class CertificateSigningRequest extends KubeObject<KubeCertificateSigningRequest> {
  static kind = 'CertificateSigningRequest';
  static apiName = 'certificatesigningrequests';
  static apiVersion = 'certificates.k8s.io/v1';
  static isNamespaced = false;

  get spec() {
    return this.jsonData.spec;
  }

  get status() {
    return this.jsonData.status;
  }

  get conditions(): CertificateSigningRequestCondition[] {
    return this.status?.conditions ?? [];
  }

  /** Whether a condition of this type is present and true. */
  private hasCondition(type: string): boolean {
    return this.conditions.some(
      condition => condition.type === type && condition.status === 'True'
    );
  }

  /**
   * The state kubectl shows: a signer that could not issue reports Failed, a denied
   * request stays denied, and an approved one only becomes Issued once a certificate
   * has actually been signed.
   */
  get state(): CertificateSigningRequestState {
    if (this.hasCondition('Failed')) {
      return 'Failed';
    }
    if (this.hasCondition('Denied')) {
      return 'Denied';
    }
    if (this.hasCondition('Approved')) {
      return this.isIssued ? 'Issued' : 'Approved';
    }
    return 'Pending';
  }

  get signerName(): string {
    return this.spec?.signerName ?? '';
  }

  /** The user that asked for the certificate. */
  get requestor(): string {
    return this.spec?.username ?? '';
  }

  /** The UID of the user that asked for the certificate. */
  get requestorUid(): string {
    return this.spec?.uid ?? '';
  }

  get groups(): string[] {
    return this.spec?.groups ?? [];
  }

  /**
   * Extra attributes of the user that asked for the certificate, as set by the
   * authenticator (for example the ID of the credential that was used).
   */
  get extra(): Record<string, string[]> {
    return this.spec?.extra ?? {};
  }

  get usages(): string[] {
    return this.spec?.usages ?? [];
  }

  get expirationSeconds(): number | undefined {
    return this.spec?.expirationSeconds;
  }

  get isIssued(): boolean {
    return !!this.status?.certificate;
  }

  /**
   * The request as PEM text. The field is base64 on the wire; a request that does not
   * decode is shown as empty rather than breaking the details view.
   */
  get requestPEM(): string {
    return decodeBase64(this.spec?.request);
  }

  /** The issued certificate as PEM text, once a signer has produced one. */
  get certificatePEM(): string {
    return decodeBase64(this.status?.certificate);
  }

  /**
   * Checks whether the current user has `approve` permission on
   * `certificates.k8s.io/signers` for `signerName` or its `<domain>/*` grant,
   * matching Kubernetes' CSR approval admission controller.
   */
  static async canApproveSigner(signerName: string, cluster?: string): Promise<boolean> {
    const targetCluster = cluster || getCluster() || '';
    const candidates = getSignerPermissionNames(signerName);
    for (const name of candidates) {
      if (!targetCluster && (getCluster() || '') !== '') {
        return false;
      }
      const res = await KubeObject.fetchAuthorization(
        {
          group: 'certificates.k8s.io',
          resource: 'signers',
          verb: 'approve',
          name,
        },
        targetCluster || undefined
      );
      if (res?.status?.allowed) {
        return true;
      }
    }
    return false;
  }

  private async updateApproval(
    type: 'Approved' | 'Denied',
    defaultReason: string,
    defaultMessage: string,
    options?: CSRApprovalOptions
  ): Promise<KubeCertificateSigningRequest> {
    const targetCluster = options?.cluster || this.cluster || undefined;
    const effectiveCluster = targetCluster || getCluster() || '';
    if (!isObjectIdentityCurrent(this, this.cluster)) {
      throw new Error('The cluster identity changed before the CSR decision could be applied.');
    }
    const identityGeneration = getClusterIdentityGeneration(effectiveCluster);
    const expectedUid = this.metadata.uid;
    const apiRoot = getApiRoot('certificates.k8s.io', 'v1');
    const csrUrl = `${apiRoot}/${CertificateSigningRequest.apiName}/${encodeURIComponent(
      this.getName()
    )}`;
    const approvalUrl = `${csrUrl}/approval`;

    for (let attempt = 0; attempt < MAX_APPROVAL_RETRIES; attempt++) {
      const latestData = (await clusterRequest(csrUrl, {
        cluster: effectiveCluster,
        autoLogoutOnAuthError: true,
      })) as KubeCertificateSigningRequest;
      if (!effectiveCluster && (getCluster() || '') !== '') {
        throw new Error('The cluster identity changed before the CSR decision could be applied.');
      }
      const latest = new CertificateSigningRequest(latestData, effectiveCluster);

      if (expectedUid && latest.metadata?.uid !== expectedUid) {
        throw new Error(
          `CertificateSigningRequest ${this.getName()} was replaced and no longer matches the original request.`
        );
      }

      if (latest.state !== 'Pending') {
        throw new Error(
          `CertificateSigningRequest ${this.getName()} is no longer Pending (current state: ${
            latest.state
          }).`
        );
      }

      const existingConditions = latest.conditions.filter(condition => condition.type !== type);
      const updatedCSR: KubeCertificateSigningRequest = {
        ...latest.jsonData,
        status: {
          ...latest.jsonData.status,
          conditions: [
            ...existingConditions,
            {
              type,
              status: 'True',
              reason: options?.reason?.trim() || defaultReason,
              message: options?.message?.trim() || defaultMessage,
              lastUpdateTime: new Date().toISOString(),
            },
          ],
        },
      };

      if (identityGeneration !== getClusterIdentityGeneration(effectiveCluster)) {
        throw new Error('The cluster identity changed before the CSR decision could be applied.');
      }

      try {
        return await put(approvalUrl, updatedCSR, true, { cluster: effectiveCluster });
      } catch (err) {
        const isConflict = (err as ApiError)?.status === 409;
        if (!isConflict || attempt === MAX_APPROVAL_RETRIES - 1) {
          throw err;
        }
      }
    }

    throw new Error(`Failed to update CertificateSigningRequest ${this.getName()} after retries.`);
  }

  /** Approves this signing request via the `/approval` subresource. */
  approve(options?: CSRApprovalOptions): Promise<KubeCertificateSigningRequest> {
    return this.updateApproval(
      'Approved',
      DEFAULT_APPROVE_REASON,
      DEFAULT_APPROVE_MESSAGE,
      options
    );
  }

  /** Denies this signing request via the `/approval` subresource. */
  deny(options?: CSRApprovalOptions): Promise<KubeCertificateSigningRequest> {
    return this.updateApproval('Denied', DEFAULT_DENY_REASON, DEFAULT_DENY_MESSAGE, options);
  }
}

function getSignerPermissionNames(signerName: string): string[] {
  if (!signerName) {
    return [];
  }
  const names = [signerName];
  const slashIndex = signerName.indexOf('/');
  if (slashIndex > 0) {
    const wildcard = `${signerName.slice(0, slashIndex)}/*`;
    if (wildcard !== signerName) {
      names.push(wildcard);
    }
  }
  return names;
}

function decodeBase64(value: string | undefined): string {
  if (!value) {
    return '';
  }

  try {
    return Base64.decode(value);
  } catch (error) {
    console.warn('Failed to decode a certificate signing request field:', error);
    return '';
  }
}

export default CertificateSigningRequest;
