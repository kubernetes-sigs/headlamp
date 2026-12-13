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

import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { HeadlampPage } from "./headlampPage";

const execFileAsync = promisify(execFile);
const cluster = process.env.HEADLAMP_WATCH_E2E_CLUSTER || "test";
const context = process.env.HEADLAMP_WATCH_E2E_CONTEXT || "kind-test";
const appURL = new URL(
  process.env.HEADLAMP_TEST_URL || "http://localhost:3000",
);
const appPath = appURL.pathname.replace(/\/+$/, "");
const testAppURL = (path: string) =>
  new URL(`${appPath}${path}`, appURL.origin).toString();

async function kubectl(...args: string[]) {
  return execFileAsync(
    "kubectl",
    ["--context", context, "--request-timeout=15s", ...args],
    {
      timeout: 20000,
    },
  );
}

test.describe("identity reset process boundary", () => {
  test.skip(
    process.env.HEADLAMP_WATCH_E2E !== "true",
    "Set HEADLAMP_WATCH_E2E=true to mutate an explicitly selected test cluster",
  );
  test.setTimeout(60000);

  test("does not render or save a stale Secret under a denied replacement identity", async ({
    page,
  }) => {
    const namespace = `headlamp-identity-e2e-${randomUUID().slice(0, 8)}`;
    await kubectl("create", "namespace", namespace);
    try {
      await kubectl(
        "create",
        "secret",
        "generic",
        "identity-secret",
        "-n",
        namespace,
        "--from-literal=token=previous-identity-secret",
      );
      await kubectl("create", "serviceaccount", "editor", "-n", namespace);
      await kubectl(
        "create",
        "role",
        "secret-editor",
        "-n",
        namespace,
        "--verb=get,list,watch,update,patch",
        "--resource=secrets",
      );
      await kubectl(
        "create",
        "rolebinding",
        "secret-editor",
        "-n",
        namespace,
        "--role=secret-editor",
        `--serviceaccount=${namespace}:editor`,
      );
      await kubectl("create", "serviceaccount", "denied", "-n", namespace);
      const editorToken = (
        await kubectl("create", "token", "editor", "-n", namespace)
      ).stdout.trim();
      const deniedToken = (
        await kubectl("create", "token", "denied", "-n", namespace)
      ).stdout.trim();
      const helper = new HeadlampPage(page);
      await helper.setAuthCookie(cluster, editorToken);
      await page.goto(
        testAppURL(`/c/${cluster}/secrets/${namespace}/identity-secret`),
      );
      await expect(
        page.getByRole("heading", { name: "Secret: identity-secret" }),
      ).toBeVisible();

      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByText("Use minimal editor").click();
      const editor = page.locator('textarea[aria-label="yaml Code"]');
      await expect(editor).toBeVisible();
      await editor.fill(
        (await editor.inputValue()).replace(
          "metadata:\n",
          'metadata:\n  annotations:\n    e2e.headlamp.dev/queued-save: "true"\n',
        ),
      );
      let patches = 0;
      page.on("request", (request) => {
        if (
          request.method() === "PATCH" &&
          new URL(request.url()).pathname.includes("/secrets/identity-secret")
        ) {
          patches++;
        }
      });
      await page.clock.install();
      await page.getByRole("button", { name: /save & apply/i }).click();

      await helper.setAuthCookie(cluster, deniedToken);
      await page.evaluate((currentCluster) => {
        const channel = new BroadcastChannel("headlamp-identity-reset");
        channel.postMessage({ cluster: currentCluster });
        channel.close();
      }, cluster);

      await page.clock.runFor(6500);
      expect(patches).toBe(0);
      await expect(editor).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Edit", exact: true }),
      ).toHaveCount(0);
      const { stdout } = await kubectl(
        "get",
        "secret",
        "identity-secret",
        "-n",
        namespace,
        "-o=json",
      );
      expect(
        JSON.parse(stdout).metadata.annotations?.[
          "e2e.headlamp.dev/queued-save"
        ],
      ).toBeUndefined();
    } finally {
      await kubectl(
        "delete",
        "namespace",
        namespace,
        "--ignore-not-found",
        "--wait=false",
      );
    }
  });
});
