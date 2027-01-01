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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import { getCluster } from '../cluster';
import { resetAccessibleNamespaces } from '../queryClient';
import { clusterRequest, put } from './api/v1/clusterRequests';
import { ApiError } from './api/v2/ApiError';
import type {
  CertificateSigningRequestCondition,
  KubeCertificateSigningRequest,
} from './certificateSigningRequest';
import CertificateSigningRequest, {
  DEFAULT_APPROVE_MESSAGE,
  DEFAULT_APPROVE_REASON,
  DEFAULT_DENY_MESSAGE,
  DEFAULT_DENY_REASON,
} from './certificateSigningRequest';
import { KubeObject } from './KubeObject';

vi.mock('../cluster', async importOriginal => {
  const actual = await importOriginal<typeof import('../cluster')>();
  return {
    ...actual,
    getCluster: vi.fn((...args: Parameters<typeof actual.getCluster>) =>
      actual.getCluster(...args)
    ),
  };
});

vi.mock('./api/v1/clusterRequests', async importOriginal => {
  const actual = await importOriginal<typeof import('./api/v1/clusterRequests')>();
  return {
    ...actual,
    clusterRequest: vi.fn(),
    put: vi.fn(),
  };
});

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const REQUEST_PEM =
  '-----BEGIN CERTIFICATE REQUEST-----\nMIIBogIBADAP\n-----END CERTIFICATE REQUEST-----';
const CERTIFICATE_PEM = '-----BEGIN CERTIFICATE-----\nMIIDATCCAemgAw\n-----END CERTIFICATE-----';

const makeCSR = (
  conditions?: CertificateSigningRequestCondition[],
  certificate?: string,
  spec: Partial<KubeCertificateSigningRequest['spec']> = {},
  cluster?: string
) =>
  new CertificateSigningRequest(
    {
      kind: 'CertificateSigningRequest',
      apiVersion: 'certificates.k8s.io/v1',
      metadata: {
        name: 'csr-node-1',
        uid: 'csr-uid',
        creationTimestamp: '2026-09-20T15:00:00Z',
      },
      spec: {
        request: Base64.encode(REQUEST_PEM),
        signerName: 'kubernetes.io/kubelet-serving',
        username: 'system:node:node-1',
        groups: ['system:nodes', 'system:authenticated'],
        usages: ['digital signature', 'server auth'],
        ...spec,
      },
      status: { conditions, certificate },
    } as KubeCertificateSigningRequest,
    cluster
  );

const condition = (type: string, status = 'True'): CertificateSigningRequestCondition => ({
  type,
  status,
  lastUpdateTime: '2026-09-20T15:01:00Z',
});

describe('CertificateSigningRequest', () => {
  it('is a cluster scoped certificates.k8s.io resource', () => {
    expect(CertificateSigningRequest.apiVersion).toBe('certificates.k8s.io/v1');
    expect(CertificateSigningRequest.apiName).toBe('certificatesigningrequests');
    expect(CertificateSigningRequest.isNamespaced).toBe(false);
    expect(CertificateSigningRequest.apiGroupName).toBe('certificates.k8s.io');
  });

  it('reads the signer, requestor, groups and usages off the spec', () => {
    const csr = makeCSR();

    expect(csr.signerName).toBe('kubernetes.io/kubelet-serving');
    expect(csr.requestor).toBe('system:node:node-1');
    expect(csr.groups).toEqual(['system:nodes', 'system:authenticated']);
    expect(csr.usages).toEqual(['digital signature', 'server auth']);
  });

  it('reads the requestor UID and extra attributes off the spec', () => {
    const csr = makeCSR(undefined, undefined, {
      uid: 'f6b5c1c4-7d2e-4c8e-9a43-2f1d8e0b5a17',
      extra: { 'authentication.kubernetes.io/credential-id': ['X509SHA256=2f8a'] },
    });

    expect(csr.requestorUid).toBe('f6b5c1c4-7d2e-4c8e-9a43-2f1d8e0b5a17');
    expect(csr.extra).toEqual({
      'authentication.kubernetes.io/credential-id': ['X509SHA256=2f8a'],
    });
  });

  it('has an empty requestor UID and no extra attributes when the spec has none', () => {
    const csr = makeCSR();

    expect(csr.requestorUid).toBe('');
    expect(csr.extra).toEqual({});
  });

  describe('state', () => {
    it('is Pending while neither approved nor denied', () => {
      expect(makeCSR().state).toBe('Pending');
      expect(makeCSR([]).state).toBe('Pending');
    });

    it('is Approved once approved but before a certificate exists', () => {
      expect(makeCSR([condition('Approved')]).state).toBe('Approved');
    });

    it('is Issued once the signer has produced a certificate', () => {
      const csr = makeCSR([condition('Approved')], Base64.encode(CERTIFICATE_PEM));

      expect(csr.state).toBe('Issued');
      expect(csr.isIssued).toBe(true);
    });

    it('is Denied for a denied request', () => {
      expect(makeCSR([condition('Denied')]).state).toBe('Denied');
    });

    it('reports Failed ahead of approval, since the signer could not issue', () => {
      const csr = makeCSR([condition('Approved'), condition('Failed')]);

      expect(csr.state).toBe('Failed');
    });

    it('ignores conditions that are present but not true', () => {
      expect(makeCSR([condition('Approved', 'False')]).state).toBe('Pending');
    });
  });

  describe('PEM decoding', () => {
    it('decodes the request and the issued certificate', () => {
      const csr = makeCSR([condition('Approved')], Base64.encode(CERTIFICATE_PEM));

      expect(csr.requestPEM).toBe(REQUEST_PEM);
      expect(csr.certificatePEM).toBe(CERTIFICATE_PEM);
    });

    it('is empty when no certificate has been issued yet', () => {
      expect(makeCSR().certificatePEM).toBe('');
    });

    it('falls back to empty text when a field does not decode', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const decode = vi.spyOn(Base64, 'decode').mockImplementation(() => {
        throw new Error('not base64');
      });

      expect(makeCSR().requestPEM).toBe('');

      decode.mockRestore();
      warn.mockRestore();
    });
  });

  describe('approval actions', () => {
    const mockedClusterRequest = vi.mocked(clusterRequest);
    const mockedPut = vi.mocked(put);
    const mockedGetCluster = vi.mocked(getCluster);

    beforeEach(() => {
      mockedClusterRequest.mockReset();
      mockedPut.mockReset();
      mockedGetCluster.mockReset().mockReturnValue(null);
    });

    it('approves a CSR via the /approval subresource with default reason and message', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      mockedClusterRequest.mockResolvedValueOnce(csr.jsonData);
      mockedPut.mockResolvedValueOnce(csr.jsonData);

      await csr.approve();

      expect(mockedClusterRequest).toHaveBeenCalledTimes(1);
      expect(mockedClusterRequest).toHaveBeenCalledWith(
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1',
        { cluster: 'cluster-a', autoLogoutOnAuthError: true }
      );
      expect(mockedPut).toHaveBeenCalledTimes(1);
      const [url, body, autoLogout, options] = mockedPut.mock.calls[0];
      expect(url).toBe(
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1/approval'
      );
      expect(autoLogout).toBe(true);
      expect(options).toEqual({ cluster: 'cluster-a' });
      expect(body.status?.conditions).toEqual([
        expect.objectContaining({
          type: 'Approved',
          status: 'True',
          reason: DEFAULT_APPROVE_REASON,
          message: DEFAULT_APPROVE_MESSAGE,
          lastUpdateTime: expect.any(String),
        }),
      ]);
      // Must not mutate the original jsonData in place.
      expect(csr.conditions).toEqual([]);
    });

    it('denies a CSR with custom reason, message, and cluster override', async () => {
      const csr = makeCSR([condition('Failed', 'False')], undefined, {}, 'cluster-a');
      mockedClusterRequest.mockResolvedValueOnce(csr.jsonData);
      mockedPut.mockResolvedValueOnce(csr.jsonData);

      await csr.deny({
        reason: 'PolicyViolation',
        message: 'Requested signer is not permitted',
        cluster: 'cluster-b',
      });

      expect(mockedClusterRequest).toHaveBeenCalledWith(
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1',
        { cluster: 'cluster-b', autoLogoutOnAuthError: true }
      );
      expect(mockedPut).toHaveBeenCalledTimes(1);
      const [url, body, , options] = mockedPut.mock.calls[0];
      expect(url).toBe(
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1/approval'
      );
      expect(options).toEqual({ cluster: 'cluster-b' });
      expect(body.status?.conditions).toEqual([
        condition('Failed', 'False'),
        expect.objectContaining({
          type: 'Denied',
          status: 'True',
          reason: 'PolicyViolation',
          message: 'Requested signer is not permitted',
          lastUpdateTime: expect.any(String),
        }),
      ]);
    });

    it('replaces an existing condition of the same type and falls back to defaults on blank input', async () => {
      const csr = makeCSR([condition('Denied', 'False')]);
      mockedClusterRequest.mockResolvedValueOnce(csr.jsonData);
      mockedPut.mockResolvedValueOnce(csr.jsonData);

      await csr.deny({ reason: '   ', message: '' });

      const [, body] = mockedPut.mock.calls[0];
      expect(body.status?.conditions).toHaveLength(1);
      expect(body.status?.conditions[0]).toEqual(
        expect.objectContaining({
          type: 'Denied',
          status: 'True',
          reason: DEFAULT_DENY_REASON,
          message: DEFAULT_DENY_MESSAGE,
        })
      );
    });

    it('handles CSRs without a status field, trims inputs, and falls back to csr.cluster on empty cluster override', async () => {
      const csr = new CertificateSigningRequest(
        {
          kind: 'CertificateSigningRequest',
          apiVersion: 'certificates.k8s.io/v1',
          metadata: {
            name: 'csr/special name',
            uid: 'csr-uid-no-status',
            creationTimestamp: '2026-09-20T15:00:00Z',
          },
          spec: {
            request: Base64.encode(REQUEST_PEM),
            signerName: 'kubernetes.io/kubelet-serving',
          },
        } as KubeCertificateSigningRequest,
        'cluster-a'
      );
      mockedClusterRequest.mockResolvedValueOnce(csr.jsonData);
      mockedPut.mockResolvedValueOnce(csr.jsonData);

      await csr.approve({
        reason: '  TrimmedReason  ',
        message: '  Trimmed message  ',
        cluster: '',
      });

      const [url, body, , options] = mockedPut.mock.calls[0];
      expect(url).toBe(
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr%2Fspecial%20name/approval'
      );
      expect(options).toEqual({ cluster: 'cluster-a' });
      expect(body.status?.conditions).toEqual([
        expect.objectContaining({
          type: 'Approved',
          status: 'True',
          reason: 'TrimmedReason',
          message: 'Trimmed message',
          lastUpdateTime: expect.any(String),
        }),
      ]);
    });

    it('uses the latest re-fetched resourceVersion when submitting approval', async () => {
      const staleCSR = makeCSR([], undefined, {}, 'cluster-a');
      staleCSR.jsonData.metadata.resourceVersion = '100';
      const freshData: KubeCertificateSigningRequest = {
        ...staleCSR.jsonData,
        metadata: { ...staleCSR.jsonData.metadata, resourceVersion: '105' },
      };

      mockedClusterRequest.mockResolvedValueOnce(freshData);
      mockedPut.mockResolvedValueOnce(freshData);

      await staleCSR.approve();

      expect(mockedPut).toHaveBeenCalledTimes(1);
      const [, body] = mockedPut.mock.calls[0];
      expect(body.metadata?.resourceVersion).toBe('105');
    });

    it('rejects without calling PUT if the CSR UID changed (recreated)', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      const recreatedData: KubeCertificateSigningRequest = {
        ...csr.jsonData,
        metadata: { ...csr.jsonData.metadata, uid: 'new-recreated-uid' },
      };
      mockedClusterRequest.mockResolvedValueOnce(recreatedData);

      await expect(csr.approve()).rejects.toThrow(/replaced/);
      expect(mockedPut).not.toHaveBeenCalled();
    });

    it('rejects without calling PUT if the re-fetched CSR is no longer Pending', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      const alreadyApproved: KubeCertificateSigningRequest = {
        ...csr.jsonData,
        status: { conditions: [condition('Approved', 'True')] },
      };
      mockedClusterRequest.mockResolvedValueOnce(alreadyApproved);

      await expect(csr.approve()).rejects.toThrow(/no longer Pending/);
      expect(mockedPut).not.toHaveBeenCalled();
    });

    it('retries 409 conflicts by re-fetching and re-verifying up to the retry limit', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      const v1 = { ...csr.jsonData, metadata: { ...csr.jsonData.metadata, resourceVersion: '1' } };
      const v2 = { ...csr.jsonData, metadata: { ...csr.jsonData.metadata, resourceVersion: '2' } };

      mockedClusterRequest.mockResolvedValueOnce(v1).mockResolvedValueOnce(v2);
      mockedPut
        .mockRejectedValueOnce(new ApiError('Conflict', { status: 409 }))
        .mockResolvedValueOnce(v2);

      await csr.approve();

      expect(mockedClusterRequest).toHaveBeenCalledTimes(2);
      expect(mockedPut).toHaveBeenCalledTimes(2);
      expect(mockedPut.mock.calls[0][1].metadata?.resourceVersion).toBe('1');
      expect(mockedPut.mock.calls[1][1].metadata?.resourceVersion).toBe('2');
    });

    it('gives up after 5 consecutive 409 conflicts and propagates the error', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      mockedClusterRequest.mockResolvedValue(csr.jsonData);
      mockedPut.mockRejectedValue(new ApiError('Conflict', { status: 409 }));

      await expect(csr.approve()).rejects.toThrow('Conflict');
      expect(mockedClusterRequest).toHaveBeenCalledTimes(5);
      expect(mockedPut).toHaveBeenCalledTimes(5);
    });

    it('propagates API errors from the /approval PUT request', async () => {
      const csr = makeCSR();
      mockedClusterRequest.mockResolvedValueOnce(csr.jsonData);
      mockedPut.mockRejectedValueOnce(new Error('Forbidden'));

      await expect(csr.approve()).rejects.toThrow('Forbidden');
    });

    it('rejects stale CSR instances at entry when the cluster identity changed', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      resetAccessibleNamespaces('cluster-a');

      await expect(csr.approve()).rejects.toThrow(/cluster identity changed/i);
      expect(mockedClusterRequest).not.toHaveBeenCalled();
      expect(mockedPut).not.toHaveBeenCalled();
    });

    it('rejects before PUT when the cluster identity changes while GET is in flight', async () => {
      const csr = makeCSR([], undefined, {}, 'cluster-a');
      mockedClusterRequest.mockImplementationOnce(async () => {
        resetAccessibleNamespaces('cluster-a');
        return csr.jsonData;
      });

      await expect(csr.deny()).rejects.toThrow(/cluster identity changed/i);
      expect(mockedClusterRequest).toHaveBeenCalledTimes(1);
      expect(mockedPut).not.toHaveBeenCalled();
    });

    it('keeps PUT pinned to the initial effectiveCluster when switching clusters during GET and 409 retries', async () => {
      mockedGetCluster.mockReturnValue(null);
      const csr = makeCSR([], undefined, {}, '');
      expect(csr.cluster).toBe('');

      mockedGetCluster.mockReturnValue('cluster-a');
      const v1 = { ...csr.jsonData, metadata: { ...csr.jsonData.metadata, resourceVersion: '1' } };
      const v2 = { ...csr.jsonData, metadata: { ...csr.jsonData.metadata, resourceVersion: '2' } };

      mockedClusterRequest
        .mockImplementationOnce(async () => {
          mockedGetCluster.mockReturnValue('cluster-b');
          return v1;
        })
        .mockResolvedValueOnce(v2);
      mockedPut
        .mockRejectedValueOnce(new ApiError('Conflict', { status: 409 }))
        .mockResolvedValueOnce(v2);

      await csr.approve();

      expect(mockedClusterRequest).toHaveBeenNthCalledWith(
        1,
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1',
        { cluster: 'cluster-a', autoLogoutOnAuthError: true }
      );
      expect(mockedClusterRequest).toHaveBeenNthCalledWith(
        2,
        '/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-node-1',
        { cluster: 'cluster-a', autoLogoutOnAuthError: true }
      );
      expect(mockedPut).toHaveBeenCalledTimes(2);
      expect(mockedPut.mock.calls[0][3]).toEqual({ cluster: 'cluster-a' });
      expect(mockedPut.mock.calls[1][3]).toEqual({ cluster: 'cluster-a' });
    });

    it('rejects before PUT when active cluster changes from empty to a cluster while GET is in flight', async () => {
      mockedGetCluster.mockReturnValue(null);
      const csr = makeCSR([], undefined, {}, '');
      expect(csr.cluster).toBe('');

      mockedClusterRequest.mockImplementationOnce(async () => {
        mockedGetCluster.mockReturnValue('cluster-b');
        return csr.jsonData;
      });

      await expect(csr.approve()).rejects.toThrow(/cluster identity changed/i);
      expect(mockedClusterRequest).toHaveBeenCalledTimes(1);
      expect(mockedPut).not.toHaveBeenCalled();
    });
  });

  describe('canApproveSigner', () => {
    const mockedGetCluster = vi.mocked(getCluster);

    beforeEach(() => {
      mockedGetCluster.mockReset().mockReturnValue(null);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });
    it('returns true when exact signerName approve permission is allowed', async () => {
      const fetchAuthSpy = vi
        .spyOn(KubeObject, 'fetchAuthorization')
        .mockResolvedValueOnce({ status: { allowed: true } });

      const allowed = await CertificateSigningRequest.canApproveSigner(
        'kubernetes.io/kubelet-serving',
        'cluster-a'
      );

      expect(allowed).toBe(true);
      expect(fetchAuthSpy).toHaveBeenCalledTimes(1);
      expect(fetchAuthSpy).toHaveBeenCalledWith(
        {
          group: 'certificates.k8s.io',
          resource: 'signers',
          verb: 'approve',
          name: 'kubernetes.io/kubelet-serving',
        },
        'cluster-a'
      );
      fetchAuthSpy.mockRestore();
    });

    it('falls back to the <domain>/* wildcard grant when exact signerName is denied', async () => {
      const fetchAuthSpy = vi
        .spyOn(KubeObject, 'fetchAuthorization')
        .mockResolvedValueOnce({ status: { allowed: false } })
        .mockResolvedValueOnce({ status: { allowed: true } });

      const allowed = await CertificateSigningRequest.canApproveSigner(
        'example.com/custom-signer',
        'cluster-a'
      );

      expect(allowed).toBe(true);
      expect(fetchAuthSpy).toHaveBeenCalledTimes(2);
      expect(fetchAuthSpy).toHaveBeenNthCalledWith(
        2,
        {
          group: 'certificates.k8s.io',
          resource: 'signers',
          verb: 'approve',
          name: 'example.com/*',
        },
        'cluster-a'
      );
      fetchAuthSpy.mockRestore();
    });

    it('returns false when both exact and wildcard signer grants are denied', async () => {
      const fetchAuthSpy = vi
        .spyOn(KubeObject, 'fetchAuthorization')
        .mockResolvedValue({ status: { allowed: false } });

      const allowed = await CertificateSigningRequest.canApproveSigner(
        'kubernetes.io/kube-apiserver-client',
        'cluster-a'
      );

      expect(allowed).toBe(false);
      expect(fetchAuthSpy).toHaveBeenCalledTimes(2);
      fetchAuthSpy.mockRestore();
    });

    it('returns false without calling authorization when signerName is empty', async () => {
      const fetchAuthSpy = vi.spyOn(KubeObject, 'fetchAuthorization');

      const allowed = await CertificateSigningRequest.canApproveSigner('', 'cluster-a');

      expect(allowed).toBe(false);
      expect(fetchAuthSpy).not.toHaveBeenCalled();
      fetchAuthSpy.mockRestore();
    });

    it('keeps wildcard fallback SSAR pinned to the initial cluster when active cluster changes', async () => {
      mockedGetCluster.mockReturnValue('cluster-a');
      const fetchAuthSpy = vi
        .spyOn(KubeObject, 'fetchAuthorization')
        .mockImplementationOnce(async () => {
          mockedGetCluster.mockReturnValue('cluster-b');
          return { status: { allowed: false } };
        })
        .mockResolvedValueOnce({ status: { allowed: true } });

      const allowed = await CertificateSigningRequest.canApproveSigner(
        'example.com/custom-signer',
        undefined
      );

      expect(allowed).toBe(true);
      expect(fetchAuthSpy).toHaveBeenNthCalledWith(
        1,
        {
          group: 'certificates.k8s.io',
          resource: 'signers',
          verb: 'approve',
          name: 'example.com/custom-signer',
        },
        'cluster-a'
      );
      expect(fetchAuthSpy).toHaveBeenNthCalledWith(
        2,
        {
          group: 'certificates.k8s.io',
          resource: 'signers',
          verb: 'approve',
          name: 'example.com/*',
        },
        'cluster-a'
      );
    });

    it('returns false before wildcard fallback when active cluster changes from empty to a cluster', async () => {
      mockedGetCluster.mockReturnValue(null);
      const fetchAuthSpy = vi
        .spyOn(KubeObject, 'fetchAuthorization')
        .mockImplementationOnce(async () => {
          mockedGetCluster.mockReturnValue('cluster-b');
          return { status: { allowed: false } };
        });

      const allowed = await CertificateSigningRequest.canApproveSigner(
        'example.com/custom-signer',
        undefined
      );

      expect(allowed).toBe(false);
      expect(fetchAuthSpy).toHaveBeenCalledTimes(1);
    });
  });
});
