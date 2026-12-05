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

import { expect, Page, test as base } from "@playwright/test";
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

const test = base.extend<{ namespace: string }>({
  namespace: async ({ page }, run) => {
    const namespace = `headlamp-snapshot-e2e-${randomUUID().slice(0, 8)}`;
    await kubectl("create", "namespace", namespace);
    try {
      for (const name of ["snapshot-a", "snapshot-b", "snapshot-c"]) {
        await kubectl(
          "run",
          name,
          "-n",
          namespace,
          "--image=registry.k8s.io/pause:3.9",
          "--restart=Never",
        );
      }
      if (process.env.HEADLAMP_SA_TOKEN) {
        await new HeadlampPage(page).setAuthCookie(
          cluster,
          process.env.HEADLAMP_SA_TOKEN,
        );
      }
      await run(namespace);
    } finally {
      await kubectl(
        "delete",
        "namespace",
        namespace,
        "--ignore-not-found",
        "--wait=false",
      );
    }
  },
});

interface Session {
  close: (options?: { code?: number; reason?: string }) => void;
  requests: Array<{ path?: string; query?: string }>;
}

async function observeMultiplexer(page: Page) {
  const sessions: Session[] = [];
  await page.routeWebSocket(
    (url) => url.pathname.endsWith("/wsMultiplexer"),
    (socket) => {
      const server = socket.connectToServer();
      const session = {
        close: (options = {}) => socket.close(options),
        requests: [] as Session["requests"],
      };
      sessions.push(session);
      socket.onMessage((message) => {
        const request = JSON.parse(String(message));
        if (request.type === "REQUEST") session.requests.push(request);
        server.send(message);
      });
      server.onMessage((message) => socket.send(message));
    },
  );
  return sessions;
}

test.describe("authoritative snapshot recovery", () => {
  test.skip(
    process.env.HEADLAMP_WATCH_E2E !== "true" ||
      process.env.HEADLAMP_WATCH_E2E_TRANSPORT === "legacy",
    "Set HEADLAMP_WATCH_E2E=true to mutate an explicitly selected test cluster",
  );
  test.setTimeout(60000);

  test("keeps pagination coherent across reconnect and cursor deletion", async ({
    page,
    namespace,
  }) => {
    const sessions = await observeMultiplexer(page);
    const podsPath = `${appPath}/clusters/${cluster}/api/v1/namespaces/${namespace}/pods`;
    let limited = false;
    let initialSnapshot = true;
    await page.route(
      (url) => url.pathname === podsPath && !url.searchParams.has("watch"),
      async (route) => {
        const requestURL = new URL(route.request().url());
        if (initialSnapshot && !requestURL.searchParams.has("continue")) {
          requestURL.searchParams.set("limit", "2");
          limited = true;
          initialSnapshot = false;
        }
        const response = await route.fetch({ url: requestURL.toString() });
        await route.fulfill({ response });
      },
    );

    await page.goto(testAppURL(`/c/${cluster}/pods?namespace=${namespace}`));
    await expect.poll(() => limited).toBe(true);
    await expect(page.getByRole("button", { name: "Load more" })).toBeVisible();
    await page.getByRole("button", { name: "Load more" }).click();
    for (const name of ["snapshot-a", "snapshot-b", "snapshot-c"]) {
      await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
    }

    const podPath = `/api/v1/namespaces/${namespace}/pods`;
    let active: Session | undefined;
    await expect
      .poll(() => {
        active = sessions.findLast((session) =>
          session.requests.some((request) => request.path === podPath),
        );
        return !!active;
      })
      .toBe(true);
    const matchingSessions = () =>
      sessions.filter((session) =>
        session.requests.some((request) => request.path === podPath),
      );
    const existingPodSessions = matchingSessions().length;

    active!.close({ code: 1001, reason: "E2E cursor recovery" });
    await expect
      .poll(() => matchingSessions().length)
      .toBeGreaterThan(existingPodSessions);
    await kubectl("delete", "pod", "snapshot-b", "-n", namespace);
    await expect(
      page.getByRole("link", { name: "snapshot-b", exact: true }),
    ).toBeHidden();
    await kubectl(
      "run",
      "snapshot-after-reconnect",
      "-n",
      namespace,
      "--image=registry.k8s.io/pause:3.9",
    );
    await expect(
      page.getByRole("link", { name: "snapshot-after-reconnect", exact: true }),
    ).toBeVisible();
    expect(
      sessions
        .findLast((session) =>
          session.requests.some((request) => request.path === podPath),
        )!
        .requests.some(
          (request) =>
            request.path === podPath &&
            new URLSearchParams(request.query).get("resourceVersion"),
        ),
    ).toBe(true);
  });
});
