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

/*
 * Documentation for testing with nock:
 * https://github.com/nock/nock
 */

import { IDBFactory } from 'fake-indexeddb';
import nock from 'nock';
import { expectTypeOf, Mock, MockedFunction } from 'vitest';
import WS from 'vitest-websocket-mock';
import { encodeBase64 } from '../../../../helpers/base64';
import { getAppUrl } from '../../../../helpers/getAppUrl';
import * as headers from '../../../../helpers/getHeadlampAPIHeaders';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import * as stateless from '../../../../stateless';
import * as cluster from '../../../cluster';
import { encodeClusterPath } from '../../../oidcLogout';
import { queryClient } from '../../../queryClient';
import * as apiProxy from '../../apiProxy';
import type { KubeObjectInterface } from '../../KubeObject';
import { setCluster, testAuth } from './clusterApi';

const realFetch = globalThis.fetch;
const baseApiUrl = getAppUrl();
const wsUrl = baseApiUrl.replace('http', 'ws');
const testPath = '/test/url';
const mockResponse = { message: 'mock response' };
const clusterName = 'test-cluster';
const podName = 'test-pod';
const namespace = 'default';
const errorResponse401 = { error: 'Unauthorized', message: 'Unauthorized' };
const errorResponse500 = { error: 'Internal Server Error', message: 'Unauthorized' };
const streamResultsUrl = `/apis/v1/namespaces/${namespace}/configmaps`;
const errorMessage = {
  type: 'ERROR',
  object: {
    reason: 'InternalError',
    message: 'Mock internal error message.',
    actionType: 'ERROR',
  },
};

const mockSingleResource: [group: string, version: string, resource: string] = [
  'groupA',
  'v1',
  'resourceA',
];
const mockMultipleResource: [group: string, version: string, resource: string][] = [
  ['groupB', 'v1', 'resourceB'],
  ['groupC', 'v1', 'resourceC'],
  ['groupD', 'v1', 'resourceD'],
];

interface TestResource extends KubeObjectInterface {
  spec: { replicas: number };
  status: { readyReplicas: number };
}

interface TestRole extends KubeObjectInterface {
  rules: { verbs: string[] }[];
}

interface InterfacePayload {
  metadata: { name: string };
  data: Record<string, string>;
}

describe('PUT request types', () => {
  it('preserves response and factory types', () => {
    const payload = { metadata: { name: 'test' }, spec: { replicas: 2 } };
    const interfacePayload: InterfacePayload = {
      metadata: { name: 'config' },
      data: { key: 'value' },
    };
    const jsonPut = () => apiProxy.put<TestResource>(testPath, payload);
    const defaultPut = () => apiProxy.put(testPath, payload);
    const interfacePut = () => apiProxy.put(testPath, interfacePayload);
    const defaultInlinePut = () =>
      apiProxy.put(testPath, {
        metadata: { name: 'config' },
        data: { key: 'value' },
      });
    const rawPut = () => apiProxy.put<TestResource>(testPath, payload, true, { isJSON: false });
    const rawPutWithUndefinedLogout = () =>
      apiProxy.put<TestResource>(testPath, payload, undefined, { isJSON: false });
    const dynamicPut = (isJSON: boolean) =>
      apiProxy.put<TestResource>(testPath, payload, true, { isJSON });
    const forwardedOptionsPut = (requestOptions: apiProxy.ClusterRequestParams | undefined) =>
      apiProxy.put<TestResource>(testPath, payload, true, requestOptions);
    const client = apiProxy.apiFactory<TestResource>(...mockSingleResource);
    const defaultClient = apiProxy.apiFactory(...mockSingleResource);
    const namespacedClient = apiProxy.apiFactoryWithNamespace<TestResource>(...mockSingleResource);
    const multiClient = apiProxy.apiFactory<TestResource>(...mockMultipleResource);
    const multiNamespacedClient = apiProxy.apiFactoryWithNamespace<TestResource>(
      ...mockMultipleResource
    );
    const factoryPut = () => client.put(payload);
    const interfaceFactoryPut = () => defaultClient.put(interfacePayload);
    const defaultFactoryPut = () =>
      defaultClient.put({
        metadata: { name: 'config' },
        data: { key: 'value' },
      });
    const namespacedFactoryPut = () => namespacedClient.put(payload);
    const multiFactoryPut = () => multiClient.put(payload);
    const multiNamespacedFactoryPut = () => multiNamespacedClient.put(payload);
    const roleClient = apiProxy.apiFactory<TestRole>(...mockSingleResource);
    const rolePut = () =>
      roleClient.put({ metadata: { name: 'reader' }, rules: [{ verbs: ['get'] }] });
    const invalidRolePut = () =>
      // @ts-expect-error PUT replaces the object, so required resource fields remain required.
      roleClient.put({ metadata: { name: 'reader' } });

    expectTypeOf(jsonPut).returns.toEqualTypeOf<Promise<TestResource>>();
    expectTypeOf(defaultPut).returns.toEqualTypeOf<Promise<KubeObjectInterface>>();
    expectTypeOf(interfacePut).returns.toEqualTypeOf<Promise<KubeObjectInterface>>();
    expectTypeOf(defaultInlinePut).returns.toEqualTypeOf<Promise<KubeObjectInterface>>();
    expectTypeOf(rawPut).returns.toEqualTypeOf<Promise<Response>>();
    expectTypeOf(rawPutWithUndefinedLogout).returns.toEqualTypeOf<Promise<Response>>();
    expectTypeOf(dynamicPut).returns.toEqualTypeOf<Promise<TestResource | Response>>();
    expectTypeOf(forwardedOptionsPut).returns.toEqualTypeOf<Promise<TestResource | Response>>();
    expectTypeOf(factoryPut).returns.toEqualTypeOf<Promise<TestResource>>();
    expectTypeOf(interfaceFactoryPut).returns.toEqualTypeOf<Promise<KubeObjectInterface>>();
    expectTypeOf(defaultFactoryPut).returns.toEqualTypeOf<Promise<KubeObjectInterface>>();
    expectTypeOf(namespacedFactoryPut).returns.toEqualTypeOf<Promise<TestResource>>();
    expectTypeOf(multiFactoryPut).returns.toEqualTypeOf<Promise<TestResource>>();
    expectTypeOf(multiNamespacedFactoryPut).returns.toEqualTypeOf<Promise<TestResource>>();
    expectTypeOf(rolePut).returns.toEqualTypeOf<Promise<TestRole>>();
    expectTypeOf(invalidRolePut).toBeFunction();
    const invalidPut = () =>
      apiProxy.put<TestResource>(testPath, {
        // @ts-expect-error Explicit response types reject incompatible payloads.
        metadata: 'invalid',
        spec: { replicas: 2 },
      });
    expectTypeOf(invalidPut).toBeFunction();
  });
});

const mockConfigMap = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'my-pvc',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc-1234',
  },
  data: {
    storageClassName: 'default',
    volumeMode: 'Filesystem',
    volumeName: 'pvc-abc-1234',
  },
};
const mockConfigMapList = {
  apiVersion: 'v1',
  items: [],
  kind: 'ConfigMapList',
  metadata: {
    resourceVersion: '1234',
    selfLink: '/api/v1/namespaces/default/configmaps',
  },
};
const modifiedConfigMap = {
  ...mockConfigMap,
  metadata: { ...mockConfigMap.metadata, resourceVersion: '5678' },
  data: { ...mockConfigMap.data, volumeName: 'pvc-xyz-5678' },
};
const oldestConfigMap = {
  ...mockConfigMap,
  metadata: {
    ...mockConfigMap.metadata,
    creationTimestamp: '2023-04-25T20:31:27Z',
    name: 'oldest',
    uid: 'abc-oldest',
  },
};
const middleConfigMap = {
  ...mockConfigMap,
  metadata: {
    ...mockConfigMap.metadata,
    creationTimestamp: '2023-04-26T20:31:27Z',
    name: 'middle',
    uid: 'abc-middle',
  },
};
const newestConfigMap = {
  ...mockConfigMap,
  metadata: {
    ...mockConfigMap.metadata,
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'newest',
    uid: 'abc-newest',
  },
};

describe('apiProxy', () => {
  describe('clusterRequest', () => {
    afterEach(() => {
      setBackendToken(null);
      nock.cleanAll();
    });

    it('Successfully makes a request', async () => {
      nock(baseApiUrl).get(testPath).reply(200, mockResponse);

      const response = await apiProxy.clusterRequest(testPath);
      expect(response).toEqual(mockResponse);
    });

    it('adds backend credentials to non-cluster requests', async () => {
      let backendTokenHeader: string | string[] | undefined;
      setBackendToken('desktop-token');
      nock(baseApiUrl)
        .get(testPath)
        .reply(function () {
          backendTokenHeader = this.req.headers['x-headlamp_backend-token'];
          return [200, mockResponse];
        });

      await apiProxy.clusterRequest(testPath);

      expect(backendTokenHeader).toBe('desktop-token');
    });

    it('Successfully handles clusterRequest with status 401', async () => {
      expect.assertions(1);

      nock(baseApiUrl).get(testPath).reply(401, errorResponse401);

      try {
        await expect(apiProxy.clusterRequest(testPath)).rejects.toThrow(errorResponse401.error);
      } catch (error: any) {
        expect(error.status).toEqual(401);
      }
    });

    it('Successfully appends query parameters', async () => {
      const queryParams = {
        watch: '1',
        param1: 'value1',
        param2: 'value2',
      };

      nock(baseApiUrl).get(testPath).query(queryParams).reply(200, mockResponse);

      const response = await apiProxy.clusterRequest(testPath, {}, queryParams);
      expect(response).toEqual(mockResponse);
    });

    it.each([
      ['Headers', new Headers({ 'X-CUSTOM-HEADER': 'headers-value' }), 'headers-value'],
      ['header tuples', [['X-CUSTOM-HEADER', 'tuple-value']] as [string, string][], 'tuple-value'],
    ])('adds backend credentials to %s input', async (_name, headers, customHeader) => {
      setBackendToken('desktop-token');
      nock(baseApiUrl)
        .get(`/clusters/${clusterName}${testPath}`)
        .matchHeader('X-CUSTOM-HEADER', customHeader)
        .matchHeader('X-HEADLAMP_BACKEND-TOKEN', 'desktop-token')
        .reply(200, mockResponse);

      const response = await apiProxy.clusterRequest(testPath, { cluster: clusterName, headers });

      expect(response).toEqual(mockResponse);
    });

    it('auto-logs out after a 401 with a Headers authorization value', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      nock(baseApiUrl).get(`/clusters/${clusterName}${testPath}`).reply(401, errorResponse401);
      const logoutRequest = nock(baseApiUrl)
        .post(`/encoded-clusters/${encodeClusterPath(clusterName)}/clear-token`)
        .reply(200);

      await expect(
        apiProxy.clusterRequest(testPath, {
          cluster: clusterName,
          headers: new Headers({ Authorization: '******' }),
        })
      ).rejects.toThrow(errorResponse401.error);

      expect(consoleError).toHaveBeenCalledWith(
        'Logging out due to auth error',
        expect.objectContaining({ status: 401, path: testPath })
      );
      await vi.waitFor(() => expect(logoutRequest.isDone()).toBe(true));
    });

    it('does not auto-log out after a clusterless 401', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      nock(baseApiUrl).get(testPath).reply(401, errorResponse401);
      const logoutRequest = nock(baseApiUrl)
        .post(/\/encoded-clusters\/.*\/clear-token/)
        .reply(200);

      await expect(
        apiProxy.clusterRequest(testPath, {
          headers: new Headers({ Authorization: '******' }),
        })
      ).rejects.toThrow(errorResponse401.error);

      expect(logoutRequest.isDone()).toBe(false);
    });
  });

  describe('apiFactory, apiFactoryWithNamespace', () => {
    let cb: Mock;
    let errCb: Mock;

    beforeEach(() => {
      store.dispatch(
        setConfig({
          clusters: { [clusterName]: { name: clusterName, auth_type: '' } },
        })
      );
      nock(baseApiUrl)
        .persist()
        .get(
          uri =>
            uri.includes(mockSingleResource[2]) ||
            uri.includes(mockMultipleResource[0][2]) ||
            uri.includes(mockMultipleResource[1][2]) ||
            uri.includes(mockMultipleResource[2][2])
        )
        .reply(200, mockConfigMapList);

      cb = vi.fn();
      errCb = vi.fn();

      // vi.spyOn(console, 'warn');
    });

    afterEach(() => {
      nock.cleanAll();
      WS.clean();
      vi.restoreAllMocks();
    });

    describe('singleApiFactory', () => {
      it('Successfully creates API client for single resource', async () => {
        const server = new WS(
          `${wsUrl}clusters/${clusterName}/apis/${mockSingleResource[0]}/${mockSingleResource[1]}/${mockSingleResource[2]}`
        );

        const client = apiProxy.apiFactory(...mockSingleResource);
        client.list(cb, errCb, {}, clusterName);

        await server.connected;
        console.log('connected');

        expect(cb).toHaveBeenNthCalledWith(1, []);

        server.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
        expect(cb).toHaveBeenNthCalledWith(2, [{ actionType: 'ADDED', ...mockConfigMap }]);

        server.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
        expect(cb).toHaveBeenNthCalledWith(3, [{ actionType: 'MODIFIED', ...modifiedConfigMap }]);
      });

      it('applies a MODIFIED event whose resourceVersion is distinct but collapses under parseInt', async () => {
        const server = new WS(
          `${wsUrl}clusters/${clusterName}/apis/${mockSingleResource[0]}/${mockSingleResource[1]}/${mockSingleResource[2]}`
        );

        const client = apiProxy.apiFactory(...mockSingleResource);
        client.list(cb, errCb, {}, clusterName);

        await server.connected;

        // Two distinct resourceVersions above Number.MAX_SAFE_INTEGER that both
        // parseInt() to the same number. resourceVersion is opaque, so the newer
        // MODIFIED event must still be applied.
        const addedObject = {
          ...mockConfigMap,
          metadata: { ...mockConfigMap.metadata, resourceVersion: '18014398509481984' },
        };
        const modifiedObject = {
          ...mockConfigMap,
          metadata: { ...mockConfigMap.metadata, resourceVersion: '18014398509481985' },
          data: { ...mockConfigMap.data, volumeName: 'pvc-updated' },
        };

        server.send(JSON.stringify({ type: 'ADDED', object: addedObject }));
        server.send(JSON.stringify({ type: 'MODIFIED', object: modifiedObject }));

        expect(cb).toHaveBeenLastCalledWith([{ actionType: 'MODIFIED', ...modifiedObject }]);
      });

      it('applies a MODIFIED event even when the object has no resourceVersion', async () => {
        const server = new WS(
          `${wsUrl}clusters/${clusterName}/apis/${mockSingleResource[0]}/${mockSingleResource[1]}/${mockSingleResource[2]}`
        );

        const client = apiProxy.apiFactory(...mockSingleResource);
        client.list(cb, errCb, {}, clusterName);

        await server.connected;

        const addedObject = {
          ...mockConfigMap,
          metadata: { ...mockConfigMap.metadata, resourceVersion: '1' },
        };
        // A MODIFIED event with no resourceVersion must still be applied, not dropped.
        const modifiedObject = {
          ...mockConfigMap,
          metadata: { ...mockConfigMap.metadata, resourceVersion: undefined },
          data: { ...mockConfigMap.data, volumeName: 'pvc-no-rv' },
        };

        server.send(JSON.stringify({ type: 'ADDED', object: addedObject }));
        server.send(JSON.stringify({ type: 'MODIFIED', object: modifiedObject }));

        expect(cb).toHaveBeenLastCalledWith([
          expect.objectContaining({
            actionType: 'MODIFIED',
            data: expect.objectContaining({ volumeName: 'pvc-no-rv' }),
          }),
        ]);
      });
    });

    describe('multipleApiFactory', () => {
      it('Successfully creates API client for multiple resources', async () => {
        expect.assertions(10);

        const connections = mockMultipleResource.map(async ([group, version, resource]) => {
          const server = new WS(
            `${wsUrl}clusters/${clusterName}/apis/${group}/${version}/${resource}`
          );
          const client = apiProxy.apiFactory(group, version, resource);
          client.list(cb, errCb, {}, clusterName);

          await server.connected;

          expect(cb).toHaveBeenCalledWith([]);

          server.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
          expect(cb).toHaveBeenCalledWith([{ actionType: 'ADDED', ...mockConfigMap }]);

          server.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
          expect(cb).toHaveBeenCalledWith([{ actionType: 'MODIFIED', ...modifiedConfigMap }]);
        });

        await Promise.all(connections);
        expect(cb).toHaveBeenCalledTimes(3 * mockMultipleResource.length);
      });
    });

    describe('simpleApiFactoryWithNamespace', () => {
      it('Successfully creates API client for single namespaced resource', async () => {
        expect.assertions(4);

        const mockServer = new WS(
          `${wsUrl}clusters/${clusterName}/apis/${mockSingleResource[0]}/${mockSingleResource[1]}/namespaces/${namespace}/${mockSingleResource[2]}`
        );

        const client = apiProxy.apiFactoryWithNamespace(...mockSingleResource);
        expect(client.isNamespaced).toBe(true);

        client.list(namespace, cb, errCb, {}, clusterName);

        await mockServer.connected;

        expect(cb).toHaveBeenNthCalledWith(1, []);

        mockServer.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
        expect(cb).toHaveBeenNthCalledWith(2, [{ actionType: 'ADDED', ...mockConfigMap }]);

        mockServer.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
        expect(cb).toHaveBeenNthCalledWith(3, [{ actionType: 'MODIFIED', ...modifiedConfigMap }]);
      });
    });

    describe('multipleApiFactoryWithNamespace', () => {
      it('Successfully creates API client for multiple namespaced resources', async () => {
        expect.assertions(10);

        const connections = mockMultipleResource.map(async ([group, version, resource]) => {
          const mockServer = new WS(
            `${wsUrl}clusters/${clusterName}/apis/${group}/${version}/namespaces/${namespace}/${resource}`
          );
          const client = apiProxy.apiFactoryWithNamespace(group, version, resource);
          client.list(namespace, cb, errCb, {}, clusterName);

          await mockServer.connected;

          expect(cb).toHaveBeenCalledWith([]);

          mockServer.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
          expect(cb).toHaveBeenCalledWith([{ actionType: 'ADDED', ...mockConfigMap }]);

          mockServer.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
          expect(cb).toHaveBeenCalledWith([{ actionType: 'MODIFIED', ...modifiedConfigMap }]);
        });

        await Promise.all(connections);
        expect(cb).toHaveBeenCalledTimes(3 * mockMultipleResource.length);
      });

      it('omits scale when includeScale is false for all versions', () => {
        const client = apiProxy.apiFactoryWithNamespace(
          ['example.com', 'v1', 'widgets', false],
          ['example.com', 'v1beta1', 'widgets', false]
        );
        expect(client.scale).toBeUndefined();
      });

      it('exposes scale with 404 fallback across versions when includeScale is true', async () => {
        const scaleScope = nock(baseApiUrl)
          .patch(
            `/clusters/${clusterName}/apis/example.com/v1/namespaces/${namespace}/widgets/demo/scale`,
            {
              spec: { replicas: 3 },
            }
          )
          .reply(404, { status: 'Failure', code: 404 })
          .patch(
            `/clusters/${clusterName}/apis/example.com/v1beta1/namespaces/${namespace}/widgets/demo/scale`,
            {
              spec: { replicas: 3 },
            }
          )
          .reply(200, { spec: { replicas: 3 } });

        const client = apiProxy.apiFactoryWithNamespace(
          ['example.com', 'v1', 'widgets', true],
          ['example.com', 'v1beta1', 'widgets', true]
        );
        expect(client.scale).toBeDefined();
        const res = await client.scale!.patch(
          { spec: { replicas: 3 } },
          { name: 'demo', namespace } as any,
          clusterName
        );
        expect(res).toEqual({ spec: { replicas: 3 } });
        expect(scaleScope.isDone()).toBe(true);
      });
    });
  });

  describe('request, post, patch, put, delete', () => {
    const testData = { key: 'value' };

    beforeEach(() => {
      nock(baseApiUrl)
        // Successful GET request
        .persist()
        .get(`/clusters/${clusterName}${testPath}`)
        .reply(200, mockResponse)
        // Successful POST request
        .persist()
        .post(`/clusters/${clusterName}${testPath}`, testData)
        .reply(200, mockResponse)
        // Successful PATCH request
        .persist()
        .patch(`/clusters/${clusterName}${testPath}`, testData)
        .reply(200, mockResponse)
        // Successful PUT request
        .persist()
        .put(`/clusters/${clusterName}${testPath}`, testData)
        .reply(200, mockResponse)
        // Successful DELETE request
        .persist()
        .delete(`/clusters/${clusterName}${testPath}`)
        .reply(200, mockResponse);
    });

    afterEach(() => {
      nock.cleanAll();
    });

    describe('request', () => {
      it('Successfully calls request', async () => {
        const response = await apiProxy.request(
          `/clusters/${clusterName}${testPath}`,
          {},
          true,
          true
        );
        expect(response).toEqual(mockResponse);
      });

      it.each([
        [401, errorResponse401],
        [500, errorResponse500],
      ])('Successfully handles request with error status %d', async (statusCode, errorResponse) => {
        nock.cleanAll();
        nock(baseApiUrl)
          .persist()
          .get(`/clusters/${clusterName}${testPath}`)
          .reply(statusCode, { message: errorResponse.error });

        await expect(
          apiProxy.request(`/clusters/${clusterName}${testPath}`, {}, true, true)
        ).rejects.toThrow(errorResponse.error);
      });
    });

    describe('post, patch, put, delete', () => {
      it('Successfully calls post', async () => {
        const response = await apiProxy.post(testPath, testData, true, { cluster: clusterName });
        expect(response).toEqual(mockResponse);
      });
      it('Successfully calls patch', async () => {
        const response = await apiProxy.patch(testPath, testData, true, { cluster: clusterName });
        expect(response).toEqual(mockResponse);
      });
      it('Successfully calls put', async () => {
        const response = await apiProxy.put(testPath, testData, true, { cluster: clusterName });
        expect(response).toEqual(mockResponse);
      });
      it('Successfully calls remove', async () => {
        const response = await apiProxy.remove(testPath, { cluster: clusterName });
        expect(response).toEqual(mockResponse);
      });

      // Requests with 401 and 500 errors
      it.each([
        ['post', 401, errorResponse401],
        ['post', 500, errorResponse500],
        ['patch', 401, errorResponse401],
        ['patch', 500, errorResponse500],
        ['put', 401, errorResponse401],
        ['put', 500, errorResponse500],
        ['remove', 401, errorResponse401],
        ['remove', 500, errorResponse500],
      ])('Successfully handles %s with status %d', async (method, statusCode, errorResponse) => {
        nock.cleanAll();
        const scope = nock(baseApiUrl).persist();
        let promise;

        switch (method) {
          case 'post':
            scope
              .post(`/clusters/${clusterName}${testPath}`, testData)
              .reply(statusCode, { message: errorResponse.error });
            promise = apiProxy[method](testPath, testData, true, { cluster: clusterName });
            break;
          case 'patch':
            scope
              .patch(`/clusters/${clusterName}${testPath}`, testData)
              .reply(statusCode, { message: errorResponse.error });
            promise = apiProxy[method](testPath, testData, true, { cluster: clusterName });
            break;
          case 'put':
            scope
              .put(`/clusters/${clusterName}${testPath}`, testData)
              .reply(statusCode, { message: errorResponse.error });
            promise = apiProxy[method](testPath, testData, true, { cluster: clusterName });
            break;
          case 'remove':
            scope
              .delete(`/clusters/${clusterName}${testPath}`)
              .reply(statusCode, { message: errorResponse.error });
            promise = apiProxy[method](testPath, { cluster: clusterName });
            break;
          default:
            throw new Error(`Unsupported method: ${method}`);
        }
        await expect(promise).rejects.toThrow(errorResponse.error);
      });
    });
  });

  describe('streamResult', () => {
    let mockServer: WS;
    let cb: Mock;
    let errCb: Mock;

    beforeEach(() => {
      nock(baseApiUrl)
        .get(`/clusters/${clusterName}${streamResultsUrl}/${mockConfigMap.metadata.name}`)
        .query(true)
        .reply(200, mockConfigMap);

      cb = vi.fn();
      errCb = vi.fn();

      mockServer = new WS(`${wsUrl}clusters/${clusterName}${streamResultsUrl}`);
      vi.spyOn(cluster, 'getCluster').mockReturnValue(clusterName);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // vi.spyOn(console, 'warn').mockImplementation();
    });

    afterEach(() => {
      nock.cleanAll();
      WS.clean();
      vi.restoreAllMocks();
    });

    it('Successfully handles ADDED, MODIFIED, and DELETED types', async () => {
      expect.assertions(4);

      apiProxy.streamResult(streamResultsUrl, mockConfigMap.metadata.name, cb, errCb, {
        watch: '1',
      });

      await mockServer.connected;

      expect(cb).toHaveBeenNthCalledWith(1, mockConfigMap);

      mockServer.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
      expect(cb).toHaveBeenNthCalledWith(2, mockConfigMap);

      mockServer.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
      expect(cb).toHaveBeenNthCalledWith(3, modifiedConfigMap);

      mockServer.send(JSON.stringify({ type: 'DELETED', object: mockConfigMap }));
      expect(cb).toHaveBeenNthCalledWith(4, mockConfigMap);
    });

    it('Successfully handles error messages', async () => {
      expect.assertions(2);

      apiProxy.streamResult(streamResultsUrl, mockConfigMap.metadata.name, cb, errCb, {
        watch: '1',
      });

      await mockServer.connected;
      expect(cb).toHaveBeenNthCalledWith(1, mockConfigMap);

      mockServer.send(JSON.stringify(errorMessage));
      expect(cb).toHaveBeenNthCalledWith(2, errorMessage.object);
    });

    it('Successfully handles stream cancellation', () =>
      new Promise<void>(done => {
        expect.assertions(2);

        apiProxy
          .streamResult(streamResultsUrl, mockConfigMap.metadata.name, cb, errCb, { watch: '1' })
          .then(cancel => {
            mockServer.on('connection', async (socket: any) => {
              socket.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
              expect(cb).toHaveBeenNthCalledWith(2, mockConfigMap);
              cancel();
              socket.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));

              expect(cb).toHaveBeenCalledTimes(2);
              done();
            });
          })
          .catch(err => done(err));
      }));
  });

  describe('streamResults, streamResultsForCluster', () => {
    let mockServer: WS;
    let cb: Mock;
    let errCb: Mock;

    beforeEach(() => {
      nock(baseApiUrl)
        .get(`/clusters/${clusterName}${streamResultsUrl}`)
        .query(true)
        .reply(200, mockConfigMapList);

      cb = vi.fn();
      errCb = vi.fn();

      mockServer = new WS(`${wsUrl}clusters/${clusterName}${streamResultsUrl}`);
      vi.spyOn(cluster, 'getCluster').mockReturnValue(clusterName);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // vi.spyOn(console, 'warn').mockImplementation();
    });

    afterEach(() => {
      nock.cleanAll();
      WS.clean();
      vi.restoreAllMocks();
    });

    describe('streamResults', () => {
      it('Successfully starts a stream and receives data', () =>
        new Promise<void>(done => {
          expect.assertions(2);

          apiProxy.streamResults(streamResultsUrl, cb, errCb, {
            watch: '1',
          });

          mockServer.on('connection', async (socket: any) => {
            expect(cb).toHaveBeenNthCalledWith(1, []);

            socket.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
            expect(cb).toHaveBeenNthCalledWith(2, [{ actionType: 'ADDED', ...mockConfigMap }]);

            done();
          });
        }));
    });

    describe('streamResultsForCluster', () => {
      it('Successfully handles ADDED, MODIFIED, and DELETED types', () =>
        new Promise<void>(done => {
          expect.assertions(4);

          apiProxy.streamResultsForCluster(
            streamResultsUrl,
            { cb, errCb, cluster: clusterName },
            { watch: '1' }
          );

          mockServer.on('connection', async (socket: any) => {
            expect(cb).toHaveBeenNthCalledWith(1, []);

            socket.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
            expect(cb).toHaveBeenNthCalledWith(2, [{ actionType: 'ADDED', ...mockConfigMap }]);

            socket.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));
            expect(cb).toHaveBeenNthCalledWith(3, [
              { actionType: 'MODIFIED', ...modifiedConfigMap },
            ]);

            socket.send(JSON.stringify({ type: 'DELETED', object: mockConfigMap }));
            expect(cb).toHaveBeenNthCalledWith(4, []);

            done();
          });
        }));

      it('Successfully handles error messages', () =>
        new Promise<void>(done => {
          apiProxy.streamResultsForCluster(
            streamResultsUrl,
            { cb, errCb, cluster: clusterName },
            { watch: '1' }
          );

          mockServer.on('connection', async (socket: any) => {
            socket.send(JSON.stringify(errorMessage));
            expect(console.error).toHaveBeenCalledWith(
              'Error in update',
              expect.objectContaining({
                object: expect.objectContaining({
                  actionType: errorMessage.object.actionType,
                  message: errorMessage.object.message,
                  reason: errorMessage.object.reason,
                }),
                type: errorMessage.type,
              })
            );
            done();
          });
        }));

      it('Successfully handles stream cancellation', () =>
        new Promise<void>(done => {
          expect.assertions(2);

          apiProxy
            .streamResultsForCluster(
              streamResultsUrl,
              { cb, errCb, cluster: clusterName },
              { watch: '1' }
            )
            .then(cancel => {
              mockServer.on('connection', async socket => {
                socket.send(JSON.stringify({ type: 'ADDED', object: mockConfigMap }));
                expect(cb).toHaveBeenCalledWith([{ actionType: 'ADDED', ...mockConfigMap }]);
                cancel();
                socket.send(JSON.stringify({ type: 'MODIFIED', object: modifiedConfigMap }));

                expect(cb).toHaveBeenCalledWith([{ actionType: 'ADDED', ...mockConfigMap }]);
                done();
              });
            })
            .catch(err => done(err));
        }));

      it('Keeps the most recent resources when over the limit', () =>
        new Promise<void>(done => {
          expect.assertions(1);

          apiProxy.streamResultsForCluster(
            streamResultsUrl,
            { cb, errCb, cluster: clusterName },
            { watch: '1', limit: 2 }
          );

          mockServer.on('connection', async (socket: any) => {
            for (const configMap of [oldestConfigMap, middleConfigMap, newestConfigMap]) {
              socket.send(JSON.stringify({ type: 'ADDED', object: configMap }));
            }

            const lastCall = cb.mock.calls[cb.mock.calls.length - 1][0];
            expect(lastCall.map((item: any) => item.metadata.name)).toEqual([
              newestConfigMap.metadata.name,
              middleConfigMap.metadata.name,
            ]);

            done();
          });
        }));
    });
  });

  describe('stream', () => {
    let mockServer: WS;
    let cb: Mock;
    let connectCb: Mock;
    let failCb: Mock;

    beforeEach(() => {
      cb = vi.fn();
      connectCb = vi.fn();
      failCb = vi.fn();

      mockServer = new WS(`${wsUrl}clusters/${clusterName}${testPath}`);
      vi.spyOn(cluster, 'getCluster').mockReturnValue(clusterName);
      // vi.spyOn(console, 'warn').mockImplementation();
    });

    afterEach(() => {
      WS.clean();
      vi.restoreAllMocks();
    });

    it('Successfully connects to the server and receives messages', () =>
      new Promise<void>(done => {
        expect.assertions(2);

        apiProxy.stream(testPath, cb, { connectCb, failCb, isJson: true });

        mockServer.on('connection', async (socket: any) => {
          expect(connectCb).toHaveBeenCalled();

          socket.send(JSON.stringify(mockResponse));
          expect(cb).toHaveBeenNthCalledWith(1, mockResponse);

          done();
        });
      }));

    it('Successfully handles WebSocket errors', () =>
      new Promise<void>(done => {
        apiProxy.stream(testPath, cb, { connectCb, failCb, isJson: true });

        mockServer.on('connection', async (socket: any) => {
          socket.close();

          // Sleep to avoid timing out
          await new Promise(resolve => setTimeout(resolve, 100));
          expect(failCb).toHaveBeenCalled();

          done();
        });
      }));

    it('Successfully handles stream cancellation', () =>
      new Promise<void>(done => {
        const { cancel } = apiProxy.stream(testPath, cb, { connectCb, failCb, isJson: true });

        mockServer.on('connection', async () => {
          cancel();

          mockServer.send(JSON.stringify(mockResponse));
          expect(cb).not.toHaveBeenCalled();

          done();
        });
      }));
  });

  describe('apply', () => {
    beforeEach(() => {
      nock(baseApiUrl)
        .get(`/clusters/test-cluster/api/v1`)
        .reply(200, {
          kind: 'APIResourceList',
          resources: [
            {
              kind: 'ConfigMap',
              name: 'configmaps',
              namespaced: true,
            },
          ],
        });

      vi.spyOn(cluster, 'getCluster').mockReturnValue(clusterName);
      // vi.spyOn(console, 'warn').mockImplementation();
    });

    afterEach(() => {
      nock.cleanAll();
      vi.restoreAllMocks();
    });

    it('Successfully creates a new resource with POST', async () => {
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(201, mockConfigMap);

      const response = await apiProxy.apply(mockConfigMap);
      expect(response).toEqual(mockConfigMap);
    });

    it('Successfully creates a new resource with POST dry-run query params', async () => {
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .query({ dryRun: 'All' })
        .reply(201, mockConfigMap);

      const response = await apiProxy.apply(mockConfigMap, undefined, { dryRun: true });
      expect(response).toEqual(mockConfigMap);
    });

    it('Successfully updates an existing resource with PUT', async () => {
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(409, errorMessage);

      nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .reply(200, modifiedConfigMap);

      const response = await apiProxy.apply(mockConfigMap);
      expect(response).toEqual(modifiedConfigMap);
    });

    it('Successfully updates an existing resource with PUT dry-run query params', async () => {
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .query({ dryRun: 'All' })
        .reply(409, errorMessage);

      nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .query({ dryRun: 'All' })
        .reply(200, modifiedConfigMap);

      const response = await apiProxy.apply(mockConfigMap, undefined, { dryRun: true });
      expect(response).toEqual(modifiedConfigMap);
    });

    it('Successfully handles failing POST and PUT requests', async () => {
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(409, errorMessage);

      nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .reply(500, errorResponse500);

      await expect(apiProxy.apply(mockConfigMap)).rejects.toThrow(errorResponse500.error);
    });

    it('Rejects with the POST error on 409 without issuing PUT when createOnly is true', async () => {
      const conflictResponse = {
        kind: 'Status',
        status: 'Failure',
        message: `configmaps "${mockConfigMap.metadata.name}" already exists`,
        reason: 'AlreadyExists',
        code: 409,
      };
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(409, conflictResponse);

      const putScope = nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .reply(200, modifiedConfigMap);

      const err = await apiProxy
        .apply(mockConfigMap, undefined, { createOnly: true })
        .catch(error => error);
      expect(err.status).toBe(409);
      expect(err.message).toContain(conflictResponse.message);
      expect(putScope.isDone()).toBe(false);
    });

    it('Rejects with the POST error on 403 without issuing PUT when createOnly is true', async () => {
      const forbiddenResponse = {
        kind: 'Status',
        status: 'Failure',
        message: 'configmaps is forbidden: User cannot create resource "configmaps"',
        reason: 'Forbidden',
        code: 403,
      };
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(403, forbiddenResponse);

      const putScope = nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .reply(200, modifiedConfigMap);

      const err = await apiProxy
        .apply(mockConfigMap, undefined, { createOnly: true })
        .catch(error => error);
      expect(err.status).toBe(403);
      expect(err.message).toContain(forbiddenResponse.message);
      expect(putScope.isDone()).toBe(false);
    });

    it('Rejects with the POST error on 409 dry-run without issuing PUT when createOnly is true', async () => {
      const conflictResponse = {
        kind: 'Status',
        status: 'Failure',
        message: `configmaps "${mockConfigMap.metadata.name}" already exists`,
        reason: 'AlreadyExists',
        code: 409,
      };
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .query({ dryRun: 'All' })
        .reply(409, conflictResponse);

      const putScope = nock(baseApiUrl)
        .put(
          `/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps/${mockConfigMap.metadata.name}`
        )
        .query({ dryRun: 'All' })
        .reply(200, modifiedConfigMap);

      const err = await apiProxy
        .apply(mockConfigMap, undefined, { dryRun: true, createOnly: true })
        .catch(error => error);
      expect(err.status).toBe(409);
      expect(err.message).toContain(conflictResponse.message);
      expect(putScope.isDone()).toBe(false);
    });

    it('Successfully assigns default namespace if not given', async () => {
      const configMapWithoutNamespace = {
        ...mockConfigMap,
        metadata: { ...mockConfigMap.metadata, namespace: undefined },
      };

      nock(baseApiUrl)
        .post(`/clusters/${clusterName}/api/v1/namespaces/${namespace}/configmaps`)
        .reply(201, mockConfigMap);

      const response = await apiProxy.apply(configMapWithoutNamespace);
      expect(response).toEqual(mockConfigMap);
    });
  });

  describe('metrics', () => {
    let onMetrics: Mock;
    let onError: Mock;

    beforeEach(() => {
      onMetrics = vi.fn();
      onError = vi.fn();
      // vi.spyOn(console, 'warn').mockImplementation();
    });

    afterEach(() => {
      nock.cleanAll();
      vi.restoreAllMocks();
    });

    it('Successfully retrieves metrics', async () => {
      expect.assertions(2);

      const mockMetrics = [{ metricName: 'cpu_usage', value: '42' }];

      nock(baseApiUrl)
        .persist()
        .get('/apis/metrics.k8s.io/v1/nodes')
        .reply(200, { items: mockMetrics });

      apiProxy.metrics('/apis/metrics.k8s.io/v1/nodes', onMetrics, onError);

      // Sleep to avoid timing out
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(onMetrics).toHaveBeenCalledWith(mockMetrics);
      expect(onError).not.toHaveBeenCalled();
    });

    it('Successfully handles metrics with error status 500', async () => {
      expect.assertions(2);

      nock(baseApiUrl).get('/apis/metrics.k8s.io/v1/nodes').reply(500, errorResponse500);

      apiProxy.metrics('/apis/metrics.k8s.io/v1/nodes', onMetrics, onError);

      // Sleep to avoid timing out
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(onMetrics).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalled();
    });

    it('Successfully handles metrics cancellation', async () => {
      expect.assertions(2);

      nock(baseApiUrl).get('/apis/metrics.k8s.io/v1/nodes').reply(200, { items: [] });

      const cancel = await apiProxy.metrics('/apis/metrics.k8s.io/v1/nodes', onMetrics, onError);

      cancel();

      // Sleep to avoid timing out
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(onMetrics).toHaveBeenNthCalledWith(1, []);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('testAuth', () => {
    const apiPath = '/apis/authorization.k8s.io/v1/selfsubjectrulesreviews';
    const customNamespace = 'custom-namespace';
    const specDefault = { namespace: namespace };
    const specCustom = { namespace: customNamespace };

    beforeEach(() => {
      store.dispatch(
        setConfig({
          clusters: { [clusterName]: { name: clusterName, auth_type: '' } },
        })
      );
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}${apiPath}`, { spec: specDefault })
        .reply(200, mockResponse);

      nock(baseApiUrl)
        .post(`/clusters/${clusterName}${apiPath}`, { spec: specCustom })
        .reply(200, mockResponse);
    });

    afterEach(() => {
      nock.cleanAll();
    });

    it('Successfully handles authentication with default namespace', async () => {
      const response = await apiProxy.testAuth(clusterName);
      expect(response).toEqual(mockResponse);
    });

    it('Successfully handles authentication with custom namespace', async () => {
      const response = await apiProxy.testAuth(clusterName, customNamespace);
      expect(response).toEqual(mockResponse);
    });

    it.each([
      [401, errorResponse401, namespace],
      [500, errorResponse500, namespace],
      [401, errorResponse401, customNamespace],
      [500, errorResponse500, customNamespace],
    ])(
      'Successfully handles authentication with error status %d',
      async (statusCode, errorResponse, namespace) => {
        nock.cleanAll();
        nock(baseApiUrl)
          .post(`/clusters/${clusterName}${apiPath}`, { spec: specDefault })
          .reply(statusCode, { message: errorResponse.error });

        nock(baseApiUrl)
          .post(`/clusters/${clusterName}${apiPath}`, { spec: specCustom })
          .reply(statusCode, { message: errorResponse.error });

        await expect(apiProxy.testAuth(clusterName, namespace)).rejects.toThrow(
          errorResponse.error
        );
      }
    );
  });

  describe('getClusterUserInfo', () => {
    const apiPath = '/apis/authentication.k8s.io/v1/selfsubjectreviews';
    const mePath = '/me';
    const mockUserInfo = {
      username: 'test-user',
      uid: 'test-uid',
      groups: ['test-group'],
    };
    const mockSuccessResponse = {
      status: {
        userInfo: mockUserInfo,
      },
    };

    afterEach(() => {
      nock.cleanAll();
    });

    it('Successfully returns user info from /me API', async () => {
      nock(baseApiUrl)
        .get(`/clusters/${clusterName}${mePath}`)
        .reply(200, {
          username: 'me-user',
          groups: ['me-group'],
        });

      const userInfo = await apiProxy.getClusterUserInfo(clusterName);
      expect(userInfo).toEqual({ username: 'me-user', groups: ['me-group'] });
    });

    it('Falls back to SelfSubjectReview when /me API is unavailable', async () => {
      nock(baseApiUrl).get(`/clusters/${clusterName}${mePath}`).reply(404);
      nock(baseApiUrl).post(`/clusters/${clusterName}${apiPath}`).reply(200, mockSuccessResponse);

      const userInfo = await apiProxy.getClusterUserInfo(clusterName);
      expect(userInfo).toEqual(mockUserInfo);
    });

    it('Falls back to cluster name when both APIs return error', async () => {
      nock(baseApiUrl).get(`/clusters/${clusterName}${mePath}`).reply(404);
      nock(baseApiUrl)
        .post(`/clusters/${clusterName}${apiPath}`)
        .reply(404, { message: 'Not Found' });

      const userInfo = await apiProxy.getClusterUserInfo(clusterName);
      expect(userInfo).toEqual({ username: clusterName });
    });

    it('Falls back to cluster name when both APIs return no user info', async () => {
      nock(baseApiUrl).get(`/clusters/${clusterName}${mePath}`).reply(200, {});
      nock(baseApiUrl).post(`/clusters/${clusterName}${apiPath}`).reply(200, {});

      const userInfo = await apiProxy.getClusterUserInfo(clusterName);
      expect(userInfo).toEqual({ username: clusterName });
    });
  });

  describe('testClusterHealth', () => {
    const apiPath = '/healthz';

    beforeEach(() => {
      nock(baseApiUrl)
        .persist()
        .get(`/clusters/${clusterName}${apiPath}`)
        .reply(200, 'ok', { 'content-type': 'text/plain' });
    });

    afterEach(() => {
      nock.cleanAll();
    });

    it('Should not raise an error on success', async () => {
      await apiProxy.testClusterHealth(clusterName);
    });

    it.each([
      [401, errorResponse401],
      [500, errorResponse500],
    ])(
      'Successfully handles cluster health check with error status %d',
      async (statusCode, errorResponse) => {
        nock.cleanAll();
        nock(baseApiUrl)
          .persist()
          .get(`/clusters/${clusterName}${apiPath}`)
          .reply(statusCode, { message: errorResponse.error });

        await expect(apiProxy.testClusterHealth(clusterName)).rejects.toThrow(errorResponse.error);
      }
    );
  });

  describe('setCluster, deleteCluster', () => {
    afterEach(() => {
      nock.cleanAll();
    });

    describe('deleteCluster', () => {
      it('Successfully deletes a cluster', async () => {
        nock(baseApiUrl).persist().delete(`/cluster/${clusterName}`).reply(200, mockResponse);

        const response = await apiProxy.deleteCluster(clusterName);
        expect(response).toEqual(mockResponse);
      });

      it.each([
        [401, errorResponse401],
        [500, errorResponse500],
      ])(
        'Successfully handles deleteCluster with error status %d',
        async (statusCode, errorResponse) => {
          nock.cleanAll();
          nock(baseApiUrl)
            .persist()
            .delete(`/cluster/${clusterName}`)
            .reply(statusCode, { message: errorResponse.error });

          await expect(apiProxy.deleteCluster(clusterName)).rejects.toThrow(errorResponse.error);
        }
      );
    });
  });

  describe('startPortForward, stopOrDeletePortForward, listPortForward', () => {
    const containerPort = 8080;
    const service = 'test-service';
    const serviceNamespace = 'default';
    const port = '8080';
    const mockId = '1234';
    const mockStartResponse = { message: 'Port forwarding started' };
    const mockStopResponse = { message: 'Port forwarding stopped' };
    const mockListResponse = [
      {
        id: mockId,
        podname: podName,
        containerPort: containerPort,
        service: service,
        namespace: namespace,
      },
    ];

    beforeEach(() => {
      (global.fetch as MockedFunction<typeof fetch>) = vi
        .fn()
        .mockImplementation((url, options) => {
          if (url.includes('portforward') && !url.includes('list')) {
            if (options.method === 'POST' && url.includes('portforward')) {
              return Promise.resolve(
                new Response(JSON.stringify(mockStartResponse), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              );
            } else if (options.method === 'DELETE' && url.includes('portforward')) {
              return Promise.resolve(
                new Response(JSON.stringify(mockStopResponse), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              );
            }
          } else if (url.includes('portforward') && url.includes('list')) {
            return Promise.resolve(
              new Response(JSON.stringify(mockListResponse), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            );
          }
          return Promise.reject(new Error('Not Found'));
        });
    });

    afterEach(() => {
      vi.resetAllMocks();
    });

    describe('startPortForward', () => {
      it('Successfully starts a port forward', async () => {
        const response = await apiProxy.startPortForward(
          clusterName,
          namespace,
          podName,
          containerPort,
          service,
          serviceNamespace,
          port,
          baseApiUrl,
          mockId
        );
        expect(response).toEqual(mockStartResponse);
      });

      it('Normalizes leading-zero port numbers before sending', async () => {
        await apiProxy.startPortForward(
          clusterName,
          namespace,
          podName,
          containerPort,
          service,
          serviceNamespace,
          '08080',
          baseApiUrl,
          mockId
        );

        const fetchMock = global.fetch as MockedFunction<typeof fetch>;
        const [, init] = fetchMock.mock.calls[0];
        const sentBody = JSON.parse(String(init?.body));
        expect(sentBody.port).toBe('8080');
      });
    });

    describe('stopOrDeletePortForward', () => {
      it('Successfully deletes a port forward', async () => {
        const response = await apiProxy.stopOrDeletePortForward(clusterName, mockId);
        const data = JSON.parse(response);
        expect(data).toEqual(mockStopResponse);
      });
    });

    describe('listPortForward', () => {
      it('Successfully list port forwards', async () => {
        const response = await apiProxy.listPortForward(clusterName);
        expect(response).toEqual(mockListResponse);
      });
    });
  });

  describe('drainNode, drainNodeStatus', () => {
    const nodeName = 'test-node';
    const drainNodeErrorResponse = 'Something went wrong';

    beforeEach(() => {
      (global.fetch as MockedFunction<typeof fetch>) = vi
        .fn()
        .mockImplementation((url, options) => {
          if (options.method === 'POST' && url.includes('drain-node')) {
            if (options.body.includes(nodeName)) {
              return Promise.resolve(
                new Response(JSON.stringify(mockResponse), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              );
            }
          } else if (url.includes('drain-node-status')) {
            return Promise.resolve(
              new Response(JSON.stringify(mockResponse), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            );
          } else {
            return Promise.reject(new Error('Not Found'));
          }
        });
    });

    afterEach(() => {
      setBackendToken(null);
      vi.resetAllMocks();
    });

    describe('drainNode', () => {
      it('Successfully drains a node', async () => {
        setBackendToken('desktop-token');
        const response = await apiProxy.drainNode(clusterName, nodeName);
        expect(response).toEqual(mockResponse);

        const [url, options] = (fetch as Mock).mock.lastCall!;

        expect(url).toBe(`${baseApiUrl}clusters/${clusterName}/drain-node`);
        expect(options.credentials).toBe('include');
        expect(options.method).toBe('POST');
        expect(new Headers(options.headers).get('content-type')).toEqual('application/json');
        expect(new Headers(options.headers).get('X-HEADLAMP_BACKEND-TOKEN')).toEqual(
          'desktop-token'
        );
        expect(options.body).toEqual(JSON.stringify({ cluster: clusterName, nodeName }));
      });

      it('Successfully handles drainNode with error', async () => {
        (global.fetch as MockedFunction<typeof fetch>) = vi.fn().mockImplementation(() => {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve(drainNodeErrorResponse),
            headers: new Headers(),
          });
        });

        await expect(apiProxy.drainNode(clusterName, 'invalid-node')).rejects.toThrow(
          drainNodeErrorResponse
        );
      });
    });

    describe('drainNodeStatus', () => {
      it('Successfully gets drain node status', async () => {
        setBackendToken('desktop-token');
        const response = await apiProxy.drainNodeStatus(clusterName, nodeName);
        expect(response).toEqual(mockResponse);

        const [url, options] = (fetch as Mock).mock.lastCall!;

        expect(url).toBe(
          `${baseApiUrl}clusters/${clusterName}/drain-node-status?nodeName=${nodeName}`
        );
        expect(options.credentials).toBe('include');
        expect(options.method).toBe('GET');
        expect(new Headers(options.headers).get('content-type')).toEqual('application/json');
        expect(new Headers(options.headers).get('X-HEADLAMP_BACKEND-TOKEN')).toEqual(
          'desktop-token'
        );
      });

      it('Successfully handles drainNodeStatus with error', async () => {
        (global.fetch as MockedFunction<typeof fetch>) = vi.fn().mockImplementation(() => {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve(drainNodeErrorResponse),
            headers: new Headers(),
          });
        });

        await expect(apiProxy.drainNodeStatus(clusterName, 'invalid-node')).rejects.toThrow(
          drainNodeErrorResponse
        );
      });
    });
  });

  describe('deletePlugin', () => {
    const pluginName = 'test-plugin';
    const pluginType = 'user';
    const fakePluginName = 'fake-plugin';

    beforeEach(() => {
      (global.fetch as MockedFunction<typeof fetch>) = vi
        .fn()
        .mockImplementation((url, options) => {
          const isSuccessfulDelete =
            options.method === 'DELETE' &&
            (url.endsWith(`/plugins/${pluginName}`) ||
              url.endsWith(`/plugins/${pluginName}?type=${pluginType}`));

          if (isSuccessfulDelete) {
            return Promise.resolve(
              new Response(JSON.stringify(mockResponse), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            );
          } else if (url.endsWith(`/plugins/${fakePluginName}`) && options.method === 'DELETE') {
            return Promise.resolve(
              new Response(JSON.stringify({ message: 'Plugin not found' }), {
                status: 404,
                headers: { 'content-type': 'application/json' },
              })
            );
          } else {
            return Promise.reject(new Error('Not Found'));
          }
        });
    });

    const baseUrl = getAppUrl();
    const name = 'oidc-cluster';
    const identityPath = `/clusters/${name}/apis/authentication.k8s.io/v1/selfsubjectreviews`;
    const rulesPath = `/clusters/${name}/apis/authorization.k8s.io/v1/selfsubjectrulesreviews`;
    const identityRequest = { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' };
    const identity = (username: unknown) => ({ status: { userInfo: { username } } });
    const rules = { status: { resourceRules: [], nonResourceRules: [], incomplete: false } };
    const kubeconfig = encodeBase64(
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        preferences: {},
        clusters: [{ name: 'api', cluster: { server: 'https://api.example' } }],
        contexts: [{ name, context: { cluster: 'api', user: 'transport-user' } }],
        'current-context': name,
        users: [{ name: 'transport-user', user: { 'auth-provider': { name: 'oidc' } } }],
      })
    );

    describe('auth request and user-import boundaries', () => {
      let logout: nock.Scope;
      let fallback: nock.Scope;
      beforeEach(() => {
        // Earlier base tests assign fetch directly; this boundary needs the real network adapter.
        vi.stubGlobal('fetch', realFetch);
        vi.stubGlobal('indexedDB', new IDBFactory());
        store.dispatch(setConfig({ clusters: { [name]: { name, auth_type: 'oidc' } } }));
        store.dispatch(setStatelessConfig({ statelessClusters: {} }));
        vi.spyOn(cluster, 'getCluster').mockReturnValue(name);
        // Exercise the request branch which could auto-logout on 401 if the probe enabled it.
        vi.spyOn(headers, 'getHeadlampAPIHeaders').mockReturnValue({
          authorization: 'Bearer fixture',
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        queryClient.clear();
        localStorage.clear();
        logout = nock(baseUrl)
          .post(/\/encoded-clusters\/.*\/clear-token/)
          .reply(200, {});
        fallback = nock(baseUrl)
          .post(rulesPath, { spec: { namespace: 'default' } })
          .reply(201, rules);
      });
      afterEach(() => {
        expect(logout.isDone()).toBe(false);
        queryClient.clear();
        nock.cleanAll();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      });

      it.each([
        [201, 'mapped-subject', null],
        [201, 'system:anonymous-reader', null],
        [201, 'system:anonymous', 401],
        [201, '', 502],
        [201, '   ', 502],
        [201, null, 502],
        [201, 42, 502],
        [201, undefined, 502],
        [401, null, 401],
        [403, null, 403],
        [500, null, 500],
        [502, null, 502],
        [408, null, 408],
      ] as const)(
        'SSReview HTTP %s identity %s yields %s without SSRR',
        async (status, username, error) => {
          const timer = vi.spyOn(globalThis, 'setTimeout');
          nock(baseUrl)
            .post(identityPath, identityRequest)
            .reply(status, username === undefined ? {} : identity(username));
          const result = testAuth();
          if (error) await expect(result).rejects.toMatchObject({ status: error });
          else await expect(result).resolves.toEqual(identity(username));
          expect(timer).toHaveBeenCalledWith(expect.any(Function), 5000);
          expect(fallback.isDone()).toBe(false);
        }
      );

      it.each(['network', 'timeout'])('propagates %s without fallback', async mode => {
        const fetch = vi
          .spyOn(globalThis, 'fetch')
          .mockRejectedValueOnce(
            mode === 'timeout'
              ? Object.assign(new Error('aborted'), { name: 'AbortError' })
              : new TypeError('offline')
          );
        await expect(testAuth(name)).rejects.toMatchObject({
          status: mode === 'timeout' ? 408 : 502,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][0]).toContain(identityPath);
        expect(fallback.isDone()).toBe(false);
      });

      it.each([201, 401])('404 preserves same-cluster/namespace SSRR result %s', async status => {
        const timer = vi.spyOn(globalThis, 'setTimeout');
        nock(baseUrl).post(identityPath, identityRequest).reply(404, {});
        const sameCluster = nock(baseUrl)
          .post(rulesPath, { spec: { namespace: 'team' } })
          .reply(status, rules);
        vi.mocked(cluster.getCluster).mockReturnValue('unrelated-cluster');
        const result = testAuth(name, 'team');
        if (status === 201) await expect(result).resolves.toEqual(rules);
        else await expect(result).rejects.toMatchObject({ status });
        expect(sameCluster.isDone()).toBe(true);
        expect(timer.mock.calls.filter(([, delay]) => delay === 5000)).toHaveLength(2);
        expect(fallback.isDone()).toBe(false);
      });

      it.each([null, 'unknown'])(
        'absent selected entry %s fails without probing',
        async selected => {
          vi.mocked(cluster.getCluster).mockReturnValue(selected);
          const fetch = vi.spyOn(globalThis, 'fetch');
          await expect(testAuth()).rejects.toMatchObject({ status: 503 });
          expect(fetch).not.toHaveBeenCalled();
        }
      );

      it('known empty stateless auth wins over server OIDC, unlike absent config', async () => {
        store.dispatch(
          setStatelessConfig({ statelessClusters: { [name]: { name, auth_type: '' } } })
        );
        await expect(testAuth(name)).resolves.toEqual(rules);
        expect(fallback.isDone()).toBe(true);
      });

      it('stateless OIDC probes use imported credential headers', async () => {
        store.dispatch(setConfig({ clusters: null }));
        store.dispatch(
          setStatelessConfig({ statelessClusters: { [name]: { name, auth_type: 'oidc' } } })
        );
        await stateless.storeStatelessClusterKubeconfig(kubeconfig);
        localStorage.setItem('headlamp-userId', 'fixture-user');
        nock(baseUrl)
          .matchHeader('KUBECONFIG', kubeconfig)
          .matchHeader('X-HEADLAMP-USER-ID', 'fixture-user')
          .post(identityPath, identityRequest)
          .reply(201, identity('transport-user'));
        await expect(testAuth(name)).resolves.toEqual(identity('transport-user'));
        expect(fallback.isDone()).toBe(false);
      });

      it.each([false, true])(
        'user import resets auth only after storage succeeds (failed=%s)',
        async failed => {
          queryClient.setQueryData(['auth', name], 'old-success');
          queryClient.setQueryData(['pods', name], 'keep-resources');
          const realStore = stateless.storeStatelessClusterKubeconfig;
          let finish!: () => void;
          vi.spyOn(stateless, 'storeStatelessClusterKubeconfig').mockImplementation(async value => {
            await new Promise<void>(resolve => {
              finish = resolve;
            });
            if (failed) throw new Error('storage failed');
            await realStore(value);
            return undefined;
          });
          const parsed = nock(baseUrl)
            .post('/parseKubeConfig', { kubeconfigs: [kubeconfig] })
            .reply(200, { clusters: [] });
          const importing = setCluster({ kubeconfig });
          const outcome = importing.catch(error => error);
          await vi.waitFor(() => expect(finish).toBeDefined());
          expect(queryClient.getQueryData(['auth', name])).toBe('old-success');
          finish();
          if (failed) expect(await outcome).toBeInstanceOf(Error);
          else await importing;
          expect(parsed.isDone()).toBe(!failed);
          expect(queryClient.getQueryData(['auth', name])).toBe(failed ? 'old-success' : undefined);
          expect(queryClient.getQueryData(['pods', name])).toBe('keep-resources');
        }
      );
    });

    afterEach(() => {
      vi.resetAllMocks();
    });

    it('Successfully deletes a plugin', async () => {
      const response = await apiProxy.deletePlugin(pluginName);
      expect(response).toEqual(mockResponse);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(`plugins/${pluginName}`),
        expect.objectContaining({
          method: 'DELETE',
          headers: {},
        })
      );
    });

    it('Successfully deletes a user plugin when type is provided', async () => {
      const response = await apiProxy.deletePlugin(pluginName, 'user');
      expect(response).toEqual(mockResponse);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(`plugins/${pluginName}?type=${pluginType}`),
        expect.objectContaining({
          method: 'DELETE',
          headers: {},
        })
      );
    });

    it('Successfully handles deletePlugin with error', async () => {
      await expect(apiProxy.deletePlugin(fakePluginName)).rejects.toThrow('Plugin not found');
    });
  });
});
