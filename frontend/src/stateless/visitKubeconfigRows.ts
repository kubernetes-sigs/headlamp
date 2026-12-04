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

/** Visits rows synchronously and resolves only after the guarded transaction commits. */
export function visitKubeconfigRows<T>(
  mode: IDBTransactionMode,
  visit: (cursor: IDBCursorWithValue | null, store: IDBObjectStore) => { value: T } | undefined,
  direction: IDBCursorDirection = 'next',
  guard?: { assertActive: () => void; signal?: AbortSignal }
): Promise<T> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction | undefined;
    let failure: unknown;
    let settled = false;
    const stopListening = () => guard?.signal?.removeEventListener('abort', onAbort);
    const rejectOperation = (error: unknown) => {
      if (settled) return;
      settled = true;
      stopListening();
      reject(error);
    };
    const fail = (error: unknown) => {
      failure = error;
      if (transaction) {
        try {
          transaction.abort();
        } catch {
          rejectOperation(error);
        }
      } else {
        rejectOperation(error);
      }
    };
    const onAbort = () => {
      try {
        guard?.assertActive();
      } catch (error) {
        fail(error);
      }
    };
    if (guard?.signal) {
      guard.signal.addEventListener('abort', onAbort, { once: true });
      if (guard.signal.aborted) onAbort();
    }
    if (settled) return;

    let opening: IDBOpenDBRequest;
    try {
      opening = indexedDB.open('kubeconfigs', 1);
    } catch (error) {
      rejectOperation(error);
      return;
    }
    opening.onupgradeneeded = () => {
      const db = opening.result;
      if (!db.objectStoreNames.contains('kubeconfigStore')) {
        db.createObjectStore('kubeconfigStore', { keyPath: 'id', autoIncrement: true });
      }
    };
    opening.onerror = () => {
      console.error(opening.error);
      rejectOperation(opening.error);
    };
    opening.onsuccess = () => {
      const db = opening.result;
      if (settled) {
        db.close();
        return;
      }
      try {
        guard?.assertActive();
        transaction = db.transaction(['kubeconfigStore'], mode);
      } catch (error) {
        db.close();
        console.error(error);
        rejectOperation(error);
        return;
      }
      const activeTransaction = transaction;
      let result: { value: T } | undefined;
      activeTransaction.oncomplete = () => {
        db.close();
        try {
          guard?.assertActive();
          if (!result) throw new Error('Kubeconfig transaction completed without a result');
          settled = true;
          stopListening();
          resolve(result.value);
        } catch (error) {
          console.error(error);
          rejectOperation(error);
        }
      };
      activeTransaction.onabort = () => {
        db.close();
        const error =
          failure ?? activeTransaction.error ?? new Error('Kubeconfig transaction aborted');
        console.error(error);
        rejectOperation(error);
      };
      try {
        const store = activeTransaction.objectStore('kubeconfigStore');
        const cursorRequest = store.openCursor(undefined, direction);
        cursorRequest.onsuccess = () => {
          try {
            guard?.assertActive();
            const cursor = cursorRequest.result;
            result = visit(cursor, store);
            if (!result && cursor) {
              cursor.continue();
            }
          } catch (error) {
            fail(error);
          }
        };
      } catch (error) {
        fail(error);
      }
    };
  });
}
