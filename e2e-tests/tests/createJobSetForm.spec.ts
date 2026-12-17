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

import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CreateResourceFormPage } from './createResourceFormPage';
import { HeadlampPage } from './headlampPage';

const execFileAsync = promisify(execFile);

let tempDirectory: string;
let kubeconfig: string;
let jobSetCrdInstalled = false;

async function kubectl(...args: string[]) {
  const { stdout } = await execFileAsync('kubectl', [
    '--kubeconfig',
    kubeconfig,
    '--context=kind-test',
    ...args,
  ]);
  return stdout;
}

test.describe('CreateResourceForm – JobSet', () => {
  test.beforeAll(async () => {
    tempDirectory = await mkdtemp(join(tmpdir(), 'headlamp-e2e-'));
    kubeconfig = join(tempDirectory, 'kubeconfig');
    // JobSet is an add-on API that the setup script installs. Any failure here
    // (no kind cluster, no kubectl, no CRD) skips only the apply test.
    try {
      const { stdout } = await execFileAsync('kind', ['get', 'kubeconfig', '--name', 'test']);
      await writeFile(kubeconfig, stdout);
      await kubectl('get', 'crd', 'jobsets.jobset.x-k8s.io');
      jobSetCrdInstalled = true;
    } catch {
      jobSetCrdInstalled = false;
    }
  });

  test.afterAll(async () => {
    await rm(tempDirectory, { recursive: true, force: true });
  });

  test.beforeEach(async ({ page }) => {
    const headlampPage = new HeadlampPage(page);
    await headlampPage.navigateToCluster('test', process.env.HEADLAMP_TEST_TOKEN);
  });

  test('offers JobSet in the resource picker and keeps Apply disabled until valid', async ({
    page,
  }) => {
    const formPage = new CreateResourceFormPage(page, 'Create / Apply');
    await formPage.openCreateFormFor('JobSet');

    const workers = page.getByRole('group', { name: 'Replicated Job 1', exact: true });
    await expect(workers.getByRole('textbox', { name: 'Replicated Job 1 Name' })).toHaveValue(
      'workers'
    );
    await expect(formPage.applyButton()).toBeDisabled();

    const name = workers.getByRole('textbox', { name: 'Replicated Job 1 Name' });
    await name.fill('Workers');
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    await formPage.a11y();
  });

  test('creates a JobSet with two replicated jobs via the form', async ({ page }) => {
    test.skip(!jobSetCrdInstalled, 'The JobSet CRD is not installed on the test cluster');
    test.setTimeout(60000);
    // Run-unique name so a JobSet left over from an earlier run can't make Apply an update.
    const name = `e2e-form-jobset-${Date.now()}`;
    const formPage = new CreateResourceFormPage(page, 'Create / Apply');

    try {
      await formPage.openCreateFormFor('JobSet');
      await formPage.a11y();

      // The base object seeds one replicated job with an empty container.
      await expect(formPage.applyButton()).toBeDisabled();
      await formPage.fillMetadata({ name, namespace: 'default' });

      const workers = page.getByRole('group', { name: 'Replicated Job 1', exact: true });
      await expect(workers.getByRole('textbox', { name: 'Replicated Job 1 Name' })).toHaveValue(
        'workers'
      );
      await workers.getByRole('textbox', { name: 'Container name' }).fill('worker');
      await workers.getByRole('textbox', { name: 'Container image' }).fill('busybox:1.36');
      await expect(formPage.applyButton()).toBeEnabled();

      // A new replicated job starts unnamed, which keeps Apply disabled. Focus
      // moves to its name so keyboard users can type it straight away.
      await page.getByRole('button', { name: 'New Replicated Job' }).click();
      await expect(formPage.applyButton()).toBeDisabled();

      const leader = page.getByRole('group', { name: 'Replicated Job 2', exact: true });
      const leaderName = leader.getByRole('textbox', { name: 'Replicated Job 2 Name' });
      await expect(leaderName).toBeFocused();
      await leader.getByRole('spinbutton', { name: 'Replicated Job 2 Parallelism' }).fill('2');
      await leader.getByRole('textbox', { name: 'Container name' }).fill('leader');
      await leader.getByRole('textbox', { name: 'Container image' }).fill('busybox:1.36');

      // The API keys replicated jobs by name, so a duplicate name is explained
      // on the field and keeps Apply disabled.
      await leaderName.fill('workers');
      await expect(leaderName).toHaveAttribute('aria-invalid', 'true');
      await expect(leaderName).toHaveAccessibleDescription('Replicated job names must be unique.');
      await expect(formPage.applyButton()).toBeDisabled();
      await formPage.a11y();
      await leaderName.fill('leader');
      await expect(leaderName).toHaveAttribute('aria-invalid', 'false');

      // Apply closes the activity on its own once the apply succeeds.
      await formPage.clickApply();
      await formPage.waitForAppliedToast(name);
      await formPage.waitForClosed();

      // Check the form values reached the stored JobSet.
      const replicatedJobs = await kubectl(
        '--namespace=default',
        'get',
        'jobset',
        name,
        '-o',
        'jsonpath={range .spec.replicatedJobs[*]}{.name}:{.template.spec.parallelism}:' +
          '{.template.spec.template.spec.containers[0].image}:' +
          '{.template.spec.template.spec.restartPolicy}{"\\n"}{end}'
      );
      expect(replicatedJobs.trim().split('\n')).toEqual([
        'workers:1:busybox:1.36:Never',
        'leader:2:busybox:1.36:Never',
      ]);
    } finally {
      await kubectl(
        '--namespace=default',
        'delete',
        'jobset',
        name,
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined);
    }
  });
});
