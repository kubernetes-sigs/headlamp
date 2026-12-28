/*
 * Copyright 2026 The Kubernetes Authors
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

// @ts-check

/** @typedef {{key: string, ns?: string | false, defaultValue?: string, defaultValueSource?: 'explicit' | 'inferred' | 'fallback'}} DefaultEntry */

function createDefaultValuePlugin() {
  return {
    name: 'headlamp-key-defaults',
    /** @param {Map<string, DefaultEntry>} keys */
    onEnd(keys) {
      for (const entry of keys.values()) {
        const prefix = `${entry.ns}|`;
        if (entry.defaultValueSource === 'fallback' && entry.defaultValue?.startsWith(prefix)) {
          entry.defaultValue = entry.defaultValue.slice(prefix.length);
        }
      }
    },
  };
}

module.exports = { createDefaultValuePlugin };
