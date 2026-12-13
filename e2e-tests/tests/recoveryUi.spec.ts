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

import { expect, Page, test } from "@playwright/test";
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

async function observeMultiplexer(page: Page) {
  let request: any;
  let client: any;
  await page.routeWebSocket(
    (url) => url.pathname.endsWith("/wsMultiplexer"),
    (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = JSON.parse(String(message));
        if (
          frame.type === "REQUEST" &&
          frame.path?.includes("/configmaps") &&
          frame.path?.includes("/namespaces/")
        ) {
          request = frame;
          client = socket;
        }
        server.send(message);
      });
      server.onMessage((message) => socket.send(message));
    },
  );
  return {
    ready: () => !!request && !!client,
    expire() {
      client.send(
        JSON.stringify({
          ...request,
          type: "DATA",
          data: JSON.stringify({
            type: "ERROR",
            object: { kind: "Status", apiVersion: "v1", code: 410 },
          }),
        }),
      );
    },
  };
}

test.describe("recovery UI behavior", () => {
  test.skip(
    process.env.HEADLAMP_WATCH_E2E !== "true",
    "Set HEADLAMP_WATCH_E2E=true to use the explicitly selected test cluster",
  );

  test("optional workload API absence does not become a resource alert", async ({
    page,
  }) => {
    if (process.env.HEADLAMP_SA_TOKEN) {
      await new HeadlampPage(page).setAuthCookie(
        cluster,
        process.env.HEADLAMP_SA_TOKEN,
      );
    }
    const optionalNotFoundPaths = new Set<string>();
    await page.route(
      (url) =>
        /\/apis\/(?:jobset\.x-k8s\.io|leaderworkerset\.x-k8s\.io)\//.test(
          url.pathname,
        ),
      async (route) => route.fulfill({ status: 404, json: { code: 404 } }),
    );
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (
        path.includes("/apis/jobset.x-k8s.io/") ||
        path.includes("/apis/leaderworkerset.x-k8s.io/")
      ) {
        if (response.status() === 404) {
          optionalNotFoundPaths.add(
            path.includes("/apis/jobset.x-k8s.io/")
              ? "jobset"
              : "leaderworkerset",
          );
        }
      }
    });
    await page.goto(testAppURL(`/c/${cluster}/workloads`));
    await expect(
      page.getByRole("heading", { name: /workloads/i }),
    ).toBeVisible();
    await expect
      .poll(() => [...optionalNotFoundPaths].sort())
      .toEqual(["jobset", "leaderworkerset"]);
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: /resource not found|jobsets|leaderworkerset/i }),
    ).toHaveCount(0);
  });

  test("recovery errors keep rows visible beside a warning", async ({
    page,
  }) => {
    test.skip(
      process.env.HEADLAMP_WATCH_E2E_TRANSPORT === "legacy",
      "This scenario requires the v2 multiplexer transport",
    );
    const namespace = `headlamp-ui-e2e-${randomUUID().slice(0, 8)}`;
    await kubectl("create", "namespace", namespace);
    try {
      await kubectl(
        "create",
        "configmap",
        "kept-during-recovery",
        "-n",
        namespace,
      );
      if (process.env.HEADLAMP_SA_TOKEN) {
        await new HeadlampPage(page).setAuthCookie(
          cluster,
          process.env.HEADLAMP_SA_TOKEN,
        );
      }
      const watch = await observeMultiplexer(page);
      const listPath = `${appPath}/clusters/${cluster}/api/v1/namespaces/${namespace}/configmaps`;
      let deny = false;
      await page.route(
        (url) => url.pathname === listPath && !url.searchParams.has("watch"),
        async (route) => {
          if (!deny) return route.continue();
          await route.fulfill({
            status: 403,
            json: { kind: "Status", code: 403, message: "E2E recovery denied" },
          });
        },
      );
      await page.goto(
        testAppURL(`/c/${cluster}/configmaps?namespace=${namespace}`),
      );
      const row = page.getByRole("link", {
        name: "kept-during-recovery",
        exact: true,
      });
      await expect(row).toBeVisible();
      await expect.poll(() => watch.ready()).toBe(true);
      deny = true;
      watch.expire();
      const alert = page.getByRole("alert").filter({ hasText: /permissions/i });
      await expect(alert).toBeVisible();
      const details = alert.getByRole("button", { name: /show details/i });
      if (await details.isVisible()) await details.click();
      await expect(alert).toContainText(/E2E recovery denied/i);
      await expect(row).toBeVisible();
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
