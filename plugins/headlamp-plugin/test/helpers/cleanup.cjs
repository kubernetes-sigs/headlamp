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

const fs = require('node:fs');

/**
 * Remove a test fixture, retrying the transient Windows directory lock after the test process releases it.
 *
 * @param {string} directory - Fixture directory to remove.
 */
function removeFixture(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    console.warn(`Windows retained ${directory}; retrying fixture cleanup.`);
    setTimeout(() => {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch (retryError) {
        console.error(`Could not remove test fixture ${directory}:`, retryError);
      }
    }, 1000).unref();
  }
}

module.exports = { removeFixture };
