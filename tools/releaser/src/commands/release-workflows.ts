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

import { Command } from 'commander';
import { findReleaseRemote, validateReleaseRemote } from '../utils/git.js';

/**
 * Validate an explicit remote or select a matching one for `--repo`.
 *
 * @param command Commander subcommand whose `remote` option may be set before its action.
 */
export function selectReleaseRemote(command: Command): void {
  const { remote, repo } = command.optsWithGlobals<{
    /** Explicit local remote name, taking precedence over automatic selection. */
    remote?: string;
    /** Global repository argument requesting automatic remote selection. */
    repo?: string;
  }>();
  if (remote !== undefined) {
    validateReleaseRemote(remote);
  } else if (repo !== undefined) {
    command.setOptionValue('remote', findReleaseRemote());
  }
}
