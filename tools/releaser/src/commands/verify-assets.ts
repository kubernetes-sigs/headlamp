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

import chalk from 'chalk';
import fs from 'fs';
import path from 'path';
import { getRelease, downloadReleaseAsset, compareAsset } from '../utils/github.js';
import { sanitizeVersion, isValidVersion } from '../utils/version.js';

/**
 * Checks that each file is attached to the release under the same name, and
 * that the attached copy matches the local file. Exits with an error otherwise.
 *
 * @param releaseVersion Expected tag version, optionally prefixed with `v`.
 * @param files Local paths whose basenames identify the assets to compare byte for byte.
 * @param options Optional restriction to the release selected before upload.
 */
export async function verifyAssets(
  releaseVersion: string,
  files: string[],
  options: {
    /** Numeric GitHub release ID; the pinned release must still have the expected tag. */
    releaseId?: string;
  } = {}
): Promise<void> {
  const version = sanitizeVersion(releaseVersion);
  if (!isValidVersion(version)) {
    console.error(chalk.red(`Error: Invalid semantic version format "${version}".`));
    process.exit(1);
  }

  const release = await getRelease(version, options.releaseId);
  if (!release || release.tag_name !== `v${version}`) {
    console.error(chalk.red(`Error: No matching release found for tag v${version}`));
    process.exit(1);
  }

  let failed = false;
  for (const file of files) {
    const name = path.basename(file);
    let local: Buffer;
    try {
      local = fs.readFileSync(file);
    } catch (error) {
      console.error(chalk.red(`❌ Could not read ${file}: ${error}`));
      failed = true;
      continue;
    }

    const result = compareAsset(local, await downloadReleaseAsset(release, name));
    if (result === 'ok') {
      console.log(chalk.green(`✅ ${name} is attached to the release and matches ${file}`));
    } else if (result === 'missing') {
      console.error(chalk.red(`❌ ${name} is not attached to the release`));
      failed = true;
    } else {
      console.error(chalk.red(`❌ The attached ${name} does not match ${file}`));
      failed = true;
    }
  }

  if (failed) {
    process.exit(1);
  }
}
