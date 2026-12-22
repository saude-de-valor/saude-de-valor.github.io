import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  DAILY_REFRESH_LIMIT,
  createWorker,
  getRecifeDateInfo
} from "../worker/worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = fs.readFileSync(
  path.resolve(__dirname, "..", "worker", "schema.sql"),
  "utf8"
);

const SITE_ORIGIN = "https://saude-de-valor.github.io";
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function createTestD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schemaSql);

  return {
    sqlite,
    prepare(sql) {
      let boundParams = [];

      const statement = {
        bind(...params) {
          boundParams = params;
          return statement;
        },
        async first() {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...boundParams);
          return row === undefined ? null : { ...row };
        },
        async run() {
          const stmt = sqlite.prepare(sql);
          const info = stmt.run(...boundParams);
          return {
            success: true,
            meta: {
              changes: Number(info.changes || 0),
              last_row_id: Number(info.lastInsertRowid || 0)
            }
          };
        }
      };

      return statement;
    }
  };
}

function createTestEnv(db) {
  return {
    DB: db,
    TENANT_ID: "test-tenant-id",
    CLIENT_ID: "test-client-id",
    CLIENT_SECRET: "test-client-secret",
    DATASET_ID: "test-dataset-id",
    TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    OWNER_SETUP_KEY: "test-owner-setup-key"
  };
}

function createJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

async function authorizeThroughOAuth(worker, env) {
  const form = new URLSearchParams({ setupKey: env.OWNER_SETUP_KEY });
  const startResponse = await worker.fetch(
    new Request("https://saude-de-valor-refresh.yatosama924.workers.dev/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form
    }),
    env
  );

  assert.equal(startResponse.status, 302);
  const redirectLocation = startResponse.headers.get("Location");
  const redirectUrl = new URL(redirectLocation);
  const state = redirectUrl.searchParams.get("state");
  assert.ok(state);

  const callbackResponse = await worker.fetch(
    new Request(
      `https://saude-de-valor-refresh.yatosama924.workers.dev/auth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
      { method: "GET" }
    ),
    env
  );

  assert.equal(callbackResponse.status, 200);
}

function createMockUpstreamFetch({
  onTokenRefresh,
  onPowerBiPost,
  onPowerBiHistory
} = {}) {
  const calls = [];

  const fetchFn = async (url, options = {}) => {
    const target = String(url);
    const method = (options.method || "GET").toUpperCase();
    calls.push({ url: target, method, options });

    if (target.includes("/oauth2/v2.0/token")) {
      const bodyText = options.body ? options.body.toString() : "";
      if (bodyText.includes("grant_type=authorization_code")) {
        return createJsonResponse({
          access_token: "initial-access-token",
          refresh_token: "initial-refresh-token",
          expires_in: 3600
        });
      }

      if (onTokenRefresh) {
        return onTokenRefresh(target, options);
      }

      return createJsonResponse({
        access_token: "renewed-access-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 3600
      });
    }

    if (target.includes("/refreshes?$top=1") && method === "GET") {
      if (onPowerBiHistory) {
        return onPowerBiHistory(target, options);
      }
      return createJsonResponse({ value: [] }, 200);
    }

    if (target.endsWith("/refreshes") && method === "POST") {
      if (onPowerBiPost) {
        return onPowerBiPost(target, options);
      }
      return new Response("", { status: 202 });
    }

    throw new Error(`Unexpected fetch URL in test: ${method} ${target}`);
  };

  return { fetchFn, calls };
}

function requestStatus(worker, env) {
  return worker.fetch(
    new Request("https://saude-de-valor-refresh.yatosama924.workers.dev/api/status", {
      method: "GET",
      headers: { Origin: SITE_ORIGIN }
    }),
    env
  );
}

function requestRefresh(worker, env) {
  return worker.fetch(
    new Request("https://saude-de-valor-refresh.yatosama924.workers.dev/api/refresh", {
      method: "POST",
      headers: { Origin: SITE_ORIGIN }
    }),
    env
  );
}

describe("Cloudflare Worker — daily refresh counter & D1 refresh_control", () => {
  it("computes America/Recife date key and next reset timestamp accurately across UTC boundary", () => {
    // 2026-12-23T02:59:59Z === 2026-12-22 23:59:59 in America/Recife (-03:00)
    const beforeMidnightRecife = getRecifeDateInfo(Date.parse("2026-12-23T02:59:59Z"));
    assert.equal(beforeMidnightRecife.dayKey, "2026-12-22");
    assert.equal(beforeMidnightRecife.nextResetAt, "2026-12-23T00:00:00-03:00");

    // 2026-12-23T03:00:00Z === 2026-12-23 00:00:00 in America/Recife (-03:00)
    const atMidnightRecife = getRecifeDateInfo(Date.parse("2026-12-23T03:00:00Z"));
    assert.equal(atMidnightRecife.dayKey, "2026-12-23");
    assert.equal(atMidnightRecife.nextResetAt, "2026-12-24T00:00:00-03:00");
  });

  it("1. returns initial count (0 used, 8 available) when refresh_control is empty or from a previous day", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch();
    const nowMs = Date.parse("2026-12-22T15:00:00Z"); // 12:00 Recife
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });

    await authorizeThroughOAuth(worker, env);

    const emptyStatusRes = await requestStatus(worker, env);
    assert.equal(emptyStatusRes.status, 200);
    assert.equal(emptyStatusRes.headers.get("Access-Control-Allow-Origin"), SITE_ORIGIN);
    assert.equal(emptyStatusRes.headers.get("Cache-Control"), "no-store");

    const emptyBody = await emptyStatusRes.json();
    assert.deepEqual(emptyBody, {
      service: "Saude de Valor Power BI Refresh",
      authorized: true,
      dailyLimit: DAILY_REFRESH_LIMIT,
      used: 0,
      available: 8,
      usageDate: "2026-12-22",
      nextResetAt: "2026-12-23T00:00:00-03:00",
      inProgress: false
    });

    // Existing row from a prior day (mirrors current production D1 state)
    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-18', 5, 0, 1797601125)"
      )
      .run();

    const priorDayStatusRes = await requestStatus(worker, env);
    const priorDayBody = await priorDayStatusRes.json();
    assert.equal(priorDayBody.used, 0);
    assert.equal(priorDayBody.available, 8);
    assert.equal(priorDayBody.usageDate, "2026-12-22");
  });

  it("2. increments daily_count and releases in_progress after Power BI accepts (202)", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const { fetchFn, calls } = createMockUpstreamFetch();
    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });

    await authorizeThroughOAuth(worker, env);

    const refreshRes = await requestRefresh(worker, env);
    assert.equal(refreshRes.status, 202);
    const body = await refreshRes.json();
    assert.equal(body.success, true);
    assert.equal(body.dailyLimit, 8);
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.usageDate, "2026-12-22");
    assert.equal(body.nextResetAt, "2026-12-23T00:00:00-03:00");
    assert.equal(body.inProgress, false);

    const powerBiPosts = calls.filter((c) => c.url.endsWith("/refreshes") && c.method === "POST");
    assert.equal(powerBiPosts.length, 1);

    const statusRes = await requestStatus(worker, env);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.used, 1);
    assert.equal(statusBody.available, 7);
    assert.equal(statusBody.inProgress, false);
  });

  it("3. does not count requests explicitly rejected by Power BI (4xx)", async () => {
    for (const rejectedStatus of [400, 401, 403, 429]) {
      const db = createTestD1();
      const env = createTestEnv(db);
      const { fetchFn } = createMockUpstreamFetch({
        onPowerBiPost: () => createJsonResponse({ error: "rejected" }, rejectedStatus)
      });
      const nowMs = Date.parse("2026-12-22T15:00:00Z");
      const worker = createWorker({ fetchFn, nowFn: () => nowMs });

      await authorizeThroughOAuth(worker, env);

      const refreshRes = await requestRefresh(worker, env);
      assert.equal(refreshRes.status, rejectedStatus);
      const body = await refreshRes.json();
      assert.equal(body.success, false);
      assert.equal(body.used, 0);
      assert.equal(body.available, 8);
      assert.equal(body.inProgress, false);

      const statusBody = await (await requestStatus(worker, env)).json();
      assert.equal(statusBody.used, 0);
      assert.equal(statusBody.available, 8);
      assert.equal(statusBody.inProgress, false);
    }
  });

  it("4. blocks with HTTP 429 without calling Power BI once daily limit (8) is reached", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let powerBiPostCount = 0;
    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => {
        powerBiPostCount += 1;
        return new Response("", { status: 202 });
      }
    });
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });

    await authorizeThroughOAuth(worker, env);

    for (let i = 1; i <= DAILY_REFRESH_LIMIT; i += 1) {
      currentNowMs += 1000;
      const res = await requestRefresh(worker, env);
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.used, i);
      assert.equal(body.available, DAILY_REFRESH_LIMIT - i);
    }

    assert.equal(powerBiPostCount, DAILY_REFRESH_LIMIT);

    // 9th request must be rejected locally before calling Power BI
    currentNowMs += 1000;
    const blockedRes = await requestRefresh(worker, env);
    assert.equal(blockedRes.status, 429);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.success, false);
    assert.equal(blockedBody.used, 8);
    assert.equal(blockedBody.available, 0);
    assert.equal(powerBiPostCount, DAILY_REFRESH_LIMIT);
  });

  it("5. automatically resets daily count on a new America/Recife day", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch();

    // 23:59:59 in America/Recife on 2026-12-22
    let currentNowMs = Date.parse("2026-12-23T02:59:59Z");
    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });

    await authorizeThroughOAuth(worker, env);

    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 8, 0, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    // Still 2026-12-22 in Recife -> limit reached
    const stillBlocked = await requestRefresh(worker, env);
    assert.equal(stillBlocked.status, 429);
    assert.equal((await stillBlocked.json()).available, 0);

    // 00:00:01 in America/Recife on 2026-12-23
    currentNowMs = Date.parse("2026-12-23T03:00:01Z");

    const resetStatus = await (await requestStatus(worker, env)).json();
    assert.equal(resetStatus.usageDate, "2026-12-23");
    assert.equal(resetStatus.used, 0);
    assert.equal(resetStatus.available, 8);
    assert.equal(resetStatus.nextResetAt, "2026-12-24T00:00:00-03:00");

    const acceptedNextDay = await requestRefresh(worker, env);
    assert.equal(acceptedNextDay.status, 202);
    const nextDayBody = await acceptedNextDay.json();
    assert.equal(nextDayBody.usageDate, "2026-12-23");
    assert.equal(nextDayBody.used, 1);
    assert.equal(nextDayBody.available, 7);
  });

  it("6. enforces atomic concurrency so simultaneous requests never exceed the limit", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let releasePowerBi;
    let powerBiPostCount = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => {
        powerBiPostCount += 1;
        return new Promise((resolve) => {
          releasePowerBi = () => resolve(new Response("", { status: 202 }));
        });
      }
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });

    await authorizeThroughOAuth(worker, env);

    // Start with 7/8 used (only 1 slot left) and fire 5 simultaneous requests
    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 7, 0, ?)"
      )
      .run(Math.floor(nowMs / 1000) - 60);

    const pending = [
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env)
    ];

    // Wait a tick for the winning request to reach Power BI POST
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(powerBiPostCount, 1);

    releasePowerBi();
    const responses = await Promise.all(pending);
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);

    assert.deepEqual(statuses, [202, 409, 409, 409, 409]);
    assert.equal(powerBiPostCount, 1);

    const finalStatus = await (await requestStatus(worker, env)).json();
    assert.equal(finalStatus.used, 8);
    assert.equal(finalStatus.available, 0);
    assert.equal(finalStatus.inProgress, false);

    // Subsequent call after release must now hit 429
    const afterLimitRes = await requestRefresh(worker, env);
    assert.equal(afterLimitRes.status, 429);
    assert.equal(powerBiPostCount, 1);
  });

  it("7a. rolls back reservation and releases lock when Microsoft token renewal fails before calling Power BI", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let powerBiPostCount = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onTokenRefresh: () =>
        createJsonResponse({ error: "invalid_grant", error_description: "Token expired" }, 400),
      onPowerBiPost: () => {
        powerBiPostCount += 1;
        return new Response("", { status: 202 });
      }
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });

    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.used, 0);
    assert.equal(body.available, 8);
    assert.equal(body.inProgress, false);
    assert.equal(powerBiPostCount, 0);
  });

  it("7b. keeps slot reserved and in_progress locked on uncertain Power BI network failure when status cannot be verified", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => Promise.reject(new TypeError("Network reset")),
      onPowerBiHistory: () => Promise.reject(new TypeError("Network reset"))
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });

    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.uncertain, true);
    // Conservative handling: slot NOT released blindly!
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);

    const statusBody = await (await requestStatus(worker, env)).json();
    assert.equal(statusBody.used, 1);
    assert.equal(statusBody.available, 7);
    assert.equal(statusBody.inProgress, true);
  });

  it("7c. confirms acceptance via Power BI history after 504 timeout and keeps in_progress locked while still Unknown", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const nowMs = Date.parse("2026-12-22T15:00:00Z");

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => new Response("Gateway Timeout", { status: 504 }),
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:01.000Z",
              status: "Unknown"
            }
          ]
        })
    });

    const worker = createWorker({ fetchFn, nowFn: () => nowMs });
    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.confirmedViaHistory, true);
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);
  });

  it("7d. rolls back reservation on explicit 503 when Power BI history confirms no refresh was started", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const nowMs = Date.parse("2026-12-22T15:00:00Z");

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => new Response("Service Unavailable", { status: 503 }),
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              refreshType: "ViaApi",
              startTime: "2026-12-22T10:00:00.000Z",
              endTime: "2026-12-22T10:02:00.000Z",
              status: "Completed"
            }
          ]
        })
    });

    const worker = createWorker({ fetchFn, nowFn: () => nowMs });
    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.used, 0);
    assert.equal(body.available, 8);
    assert.equal(body.inProgress, false);
  });

  it("7e. never releases in_progress by timeout alone; only unlocks after Power BI confirms completion", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    let powerBiHistoryStatus = "Unknown";
    let historyShouldFail = false;
    let powerBiPostCount = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiHistory: () => {
        if (historyShouldFail) {
          return Promise.reject(new TypeError("Power BI unreachable"));
        }
        return createJsonResponse({
          value: [
            {
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              ...(powerBiHistoryStatus === "Completed"
                ? { endTime: "2026-12-22T15:05:00.000Z" }
                : {}),
              status: powerBiHistoryStatus
            }
          ]
        });
      },
      onPowerBiPost: () => {
        powerBiPostCount += 1;
        return new Response("", { status: 202 });
      }
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    // Seed an active in_progress lock from 15:00:00Z with 1 used slot
    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 1, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    // Advance 2 hours (7200s): Power BI still reports Unknown -> MUST NOT unlock!
    currentNowMs += 7200 * 1000;
    const stillRunningRes = await requestRefresh(worker, env);
    assert.equal(stillRunningRes.status, 409);
    const stillRunningBody = await stillRunningRes.json();
    assert.equal(stillRunningBody.inProgress, true);
    assert.equal(stillRunningBody.used, 1);
    assert.equal(powerBiPostCount, 0);

    // If Power BI status verification fails -> MUST NOT unlock!
    historyShouldFail = true;
    const unverifiedRes = await requestRefresh(worker, env);
    assert.equal(unverifiedRes.status, 503);
    assert.equal((await unverifiedRes.json()).inProgress, true);
    assert.equal(powerBiPostCount, 0);

    // Once Power BI explicitly confirms Completed -> unlocks keeping prior count (1) and executes new refresh (2)
    historyShouldFail = false;
    powerBiHistoryStatus = "Completed";
    const nextRes = await requestRefresh(worker, env);
    assert.equal(nextRes.status, 202);
    const nextBody = await nextRes.json();
    assert.equal(nextBody.success, true);
    assert.equal(nextBody.used, 2);
    assert.equal(nextBody.available, 6);
    assert.equal(nextBody.inProgress, false);
    assert.equal(powerBiPostCount, 1);
  });

  it("preserves OAuth protection (403 on wrong setup key, 401 when unauthorized) and CORS rules", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch();
    const worker = createWorker({
      fetchFn,
      nowFn: () => Date.parse("2026-12-22T15:00:00Z")
    });

    // Unauthorized status still returns usage snapshot safely
    const unauthStatus = await (await requestStatus(worker, env)).json();
    assert.equal(unauthStatus.authorized, false);
    assert.equal(unauthStatus.dailyLimit, 8);
    assert.equal(unauthStatus.used, 0);
    assert.equal(unauthStatus.available, 8);

    // Unauthorized POST /api/refresh returns 401 without modifying refresh_control
    const unauthRefresh = await requestRefresh(worker, env);
    assert.equal(unauthRefresh.status, 401);

    // Wrong setupKey is rejected with 403
    const wrongSetupRes = await worker.fetch(
      new Request("https://saude-de-valor-refresh.yatosama924.workers.dev/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ setupKey: "wrong-key" })
      }),
      env
    );
    assert.equal(wrongSetupRes.status, 403);

    // Disallowed origin does not receive Access-Control-Allow-Origin
    const foreignOriginRes = await worker.fetch(
      new Request("https://saude-de-valor-refresh.yatosama924.workers.dev/api/status", {
        method: "GET",
        headers: { Origin: "https://example.com" }
      }),
      env
    );
    assert.equal(foreignOriginRes.headers.get("Access-Control-Allow-Origin"), null);
  });
});
