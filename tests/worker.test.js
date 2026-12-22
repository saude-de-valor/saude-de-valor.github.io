import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  DAILY_REFRESH_LIMIT,
  IN_PROGRESS_RECONCILE_DELAY_SECONDS,
  OAUTH_TOKEN_FETCH_TIMEOUT_MS,
  POWER_BI_HISTORY_FETCH_TIMEOUT_MS,
  POWER_BI_POST_FETCH_TIMEOUT_MS,
  createWorker,
  extractPowerBiRequestId,
  getRecifeDateInfo,
  isRefreshMatchingAttempt
} from "../worker/worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = fs.readFileSync(
  path.resolve(__dirname, "..", "worker", "schema.sql"),
  "utf8"
);

const SITE_ORIGIN = "https://saude-de-valor.github.io";
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function createTestD1({ onQuery } = {}) {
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
          if (onQuery) {
            const override = onQuery({ sql, method: "first", params: boundParams });
            if (override !== undefined) {
              if (override instanceof Error) {
                throw override;
              }
              return override;
            }
          }
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...boundParams);
          return row === undefined ? null : { ...row };
        },
        async run() {
          if (onQuery) {
            const override = onQuery({ sql, method: "run", params: boundParams });
            if (override !== undefined) {
              if (override instanceof Error) {
                throw override;
              }
              return override;
            }
          }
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

function waitUntilAborted(signal) {
  return new Promise((_, reject) => {
    assert.ok(signal, "Expected an AbortSignal to be passed to fetch");
    if (signal.aborted) {
      reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
      },
      { once: true }
    );
  });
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

  it("7c. confirms acceptance via Power BI history ONLY when requestId matches and startTime >= attemptStartedAtMs", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const reqId = "9f5e6f8c-1234-4abc-9def-1234567890ab";

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () =>
        new Response("Gateway Timeout", {
          status: 504,
          headers: { "x-ms-request-id": reqId }
        }),
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: reqId.toUpperCase(),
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
    assert.equal(body.requestId, reqId);
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);
  });

  it("7d. stays conservative (keeps slot reserved and in_progress=1) on 5xx without matching requestId", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    const nowMs = Date.parse("2026-12-22T15:00:00Z");

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () =>
        new Response("Service Unavailable", {
          status: 503,
          headers: { RequestId: "req-unconfirmed-503" }
        }),
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: "req-old-completed",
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
    assert.equal(body.uncertain, true);
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);
  });

  it("A-01: does not confuse a prior accepted refresh with a second attempt that fails shortly after", async () => {
    // Unit checks for requestId extraction and strict matching (no retroactive skew)
    assert.equal(
      extractPowerBiRequestId(
        new Response("", { headers: { "x-ms-request-id": "ABC-123" } })
      ),
      "abc-123"
    );
    assert.equal(
      extractPowerBiRequestId(
        new Response("", {
          headers: {
            Location: "https://api.powerbi.com/v1.0/myorg/datasets/ds1/refreshes/LOC-999"
          }
        })
      ),
      "loc-999"
    );

    const attemptStart = Date.parse("2026-12-22T15:00:10.000Z");
    assert.equal(
      isRefreshMatchingAttempt(
        { requestId: "req-1", startTime: "2026-12-22T15:00:09.999Z" },
        { attemptStartedAtMs: attemptStart, requestId: "req-1" }
      ),
      false
    );
    assert.equal(
      isRefreshMatchingAttempt(
        { requestId: "req-1", startTime: "2026-12-22T15:00:11.000Z" },
        { attemptStartedAtMs: attemptStart, requestId: null }
      ),
      false
    );
    assert.equal(
      isRefreshMatchingAttempt(
        { requestId: "req-1", startTime: "2026-12-22T15:00:11.000Z" },
        { attemptStartedAtMs: attemptStart, requestId: "req-2" }
      ),
      false
    );

    // End-to-end two-request scenario: 1st accepted at T, 2nd fails 5s later (T + 5s)
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00.000Z");
    let postCallNumber = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => {
        postCallNumber += 1;
        if (postCallNumber === 1) {
          return new Response("", {
            status: 202,
            headers: { "x-ms-request-id": "req-first-accepted" }
          });
        }
        // Second request fails 5 seconds later with 504
        return new Response("Gateway Timeout", {
          status: 504,
          headers: { "x-ms-request-id": "req-second-failed" }
        });
      },
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: "req-first-accepted",
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              status: "Unknown"
            }
          ]
        })
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    // 1st request succeeds
    const firstRes = await requestRefresh(worker, env);
    assert.equal(firstRes.status, 202);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.success, true);
    assert.equal(firstBody.used, 1);
    assert.equal(firstBody.inProgress, false);

    // 2nd request 5s later (within the old 15s skew window!) fails with 504
    currentNowMs += 5_000;
    const secondRes = await requestRefresh(worker, env);
    assert.equal(secondRes.status, 503);
    const secondBody = await secondRes.json();
    assert.equal(secondBody.success, false);
    assert.equal(secondBody.uncertain, true);
    assert.equal(secondBody.confirmedViaHistory, undefined);
    // Conservative: 2nd slot stays reserved and in_progress stays locked
    assert.equal(secondBody.used, 2);
    assert.equal(secondBody.available, 6);
    assert.equal(secondBody.inProgress, true);
  });

  it("A-02a: enforces atomic mutual exclusion during reconciliation so only one request renews the OAuth refresh token", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    let tokenRefreshCalls = 0;
    let historyCalls = 0;
    let powerBiPostCalls = 0;
    let releaseTokenRefresh;

    const { fetchFn } = createMockUpstreamFetch({
      onTokenRefresh: () => {
        tokenRefreshCalls += 1;
        return new Promise((resolve) => {
          releaseTokenRefresh = () =>
            resolve(
              createJsonResponse({
                access_token: "reconciled-access-token",
                refresh_token: "rotated-once-refresh-token",
                expires_in: 3600
              })
            );
        });
      },
      onPowerBiHistory: () => {
        historyCalls += 1;
        return createJsonResponse({
          value: [
            {
              requestId: "req-prev",
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              endTime: "2026-12-22T15:02:00.000Z",
              status: "Completed"
            }
          ]
        });
      },
      onPowerBiPost: () => {
        powerBiPostCalls += 1;
        return new Response("", { status: 202 });
      }
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    // Seed an active in_progress lock from 15:00:00Z
    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 1, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    // Advance past reconcile delay (120s) and fire 5 simultaneous requests
    currentNowMs += 120 * 1000;

    const pending = [
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env),
      requestRefresh(worker, env)
    ];

    // Wait a tick so all 5 attempt to claim the reconciliation lease
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(tokenRefreshCalls, 1);

    releaseTokenRefresh();
    const responses = await Promise.all(pending);
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);

    assert.deepEqual(statuses, [202, 409, 409, 409, 409]);
    assert.equal(tokenRefreshCalls, 1);
    assert.equal(historyCalls, 1);
    assert.equal(powerBiPostCalls, 1);

    const statusBody = await (await requestStatus(worker, env)).json();
    assert.equal(statusBody.used, 2);
    assert.equal(statusBody.available, 6);
    assert.equal(statusBody.inProgress, false);
  });

  it("A-02b: keeps lock intact on failed reconciliation and allows later recovery without permanent deadlock", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    let tokenShouldFail = true;
    let tokenRefreshCalls = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onTokenRefresh: () => {
        tokenRefreshCalls += 1;
        if (tokenShouldFail) {
          return createJsonResponse({ error: "temporarily_unavailable" }, 503);
        }
        return createJsonResponse({
          access_token: "recovered-access-token",
          refresh_token: "recovered-refresh-token",
          expires_in: 3600
        });
      },
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: "req-prev",
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              endTime: "2026-12-22T15:02:00.000Z",
              status: "Completed"
            }
          ]
        })
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 1, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    // At T + 60s, reconciliation claims lease but token renewal fails -> lock MUST stay 1
    currentNowMs += 60 * 1000;
    const failedReconcileRes = await requestRefresh(worker, env);
    assert.equal(failedReconcileRes.status, 503);
    assert.equal((await failedReconcileRes.json()).inProgress, true);
    assert.equal(tokenRefreshCalls, 1);

    // At T + 70s (< 30s since failed reconciliation), concurrent retry gets 409 without renewing token
    currentNowMs += 10 * 1000;
    const debouncedRes = await requestRefresh(worker, env);
    assert.equal(debouncedRes.status, 409);
    assert.equal(tokenRefreshCalls, 1);

    // At T + 100s (>= 30s since failed reconciliation), recovery succeeds cleanly
    tokenShouldFail = false;
    currentNowMs += (IN_PROGRESS_RECONCILE_DELAY_SECONDS + 5) * 1000;
    const recoveredRes = await requestRefresh(worker, env);
    assert.equal(recoveredRes.status, 202);
    const recoveredBody = await recoveredRes.json();
    assert.equal(recoveredBody.success, true);
    assert.equal(recoveredBody.used, 2);
    assert.equal(recoveredBody.inProgress, false);
    assert.equal(tokenRefreshCalls, 2);
  });

  it("A-02c: reconciliation unlocks in_progress when Power BI finished but still enforces 429 if daily limit (8) was reached", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    let powerBiPostCalls = 0;

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: "req-8th",
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              endTime: "2026-12-22T15:03:00.000Z",
              status: "Completed"
            }
          ]
        }),
      onPowerBiPost: () => {
        powerBiPostCalls += 1;
        return new Response("", { status: 202 });
      }
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 8, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    currentNowMs += 60 * 1000;
    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.used, 8);
    assert.equal(body.available, 0);
    assert.equal(body.inProgress, false);
    assert.equal(powerBiPostCalls, 0);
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

    // If Power BI status verification fails after the next reconcile interval -> MUST NOT unlock!
    currentNowMs += (IN_PROGRESS_RECONCILE_DELAY_SECONDS + 1) * 1000;
    historyShouldFail = true;
    const unverifiedRes = await requestRefresh(worker, env);
    assert.equal(unverifiedRes.status, 503);
    assert.equal((await unverifiedRes.json()).inProgress, true);
    assert.equal(powerBiPostCount, 0);

    // Once Power BI explicitly confirms Completed -> unlocks keeping prior count (1) and executes new refresh (2)
    currentNowMs += (IN_PROGRESS_RECONCILE_DELAY_SECONDS + 1) * 1000;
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

  it("C-01 & A-03: preserves dashboard vars in wrangler.toml and restricts GitHub Pages workflow to frontend assets", () => {
    const wranglerToml = fs.readFileSync(
      path.resolve(__dirname, "..", "worker", "wrangler.toml"),
      "utf8"
    );
    assert.match(wranglerToml, /^keep_vars\s*=\s*true\b/m);
    assert.match(wranglerToml, /binding\s*=\s*"DB"/);
    assert.match(wranglerToml, /database_name\s*=\s*"saude-de-valor-refresh-db"/);

    const workflowYaml = fs.readFileSync(
      path.resolve(__dirname, "..", ".github", "workflows", "deploy-pages.yml"),
      "utf8"
    );
    assert.match(workflowYaml, /cp index\.html _site\//);
    assert.match(workflowYaml, /cp favicon\.png _site\//);
    assert.match(workflowYaml, /cp -R css _site\/css/);
    assert.match(workflowYaml, /cp -R js _site\/js/);
    assert.match(workflowYaml, /test ! -e _site\/worker/);
    assert.match(workflowYaml, /path:\s*_site/);
  });

  it("H-01a: keeps cumulative external fetch timeouts strictly below IN_PROGRESS_RECONCILE_DELAY_SECONDS", () => {
    const worstCaseExternalMs =
      OAUTH_TOKEN_FETCH_TIMEOUT_MS +
      POWER_BI_POST_FETCH_TIMEOUT_MS +
      POWER_BI_HISTORY_FETCH_TIMEOUT_MS;

    assert.ok(OAUTH_TOKEN_FETCH_TIMEOUT_MS > 0);
    assert.ok(POWER_BI_POST_FETCH_TIMEOUT_MS > 0);
    assert.ok(POWER_BI_HISTORY_FETCH_TIMEOUT_MS > 0);
    assert.ok(
      worstCaseExternalMs < IN_PROGRESS_RECONCILE_DELAY_SECONDS * 1000,
      `Expected ${worstCaseExternalMs}ms < ${IN_PROGRESS_RECONCILE_DELAY_SECONDS * 1000}ms`
    );
  });

  it("H-01b: aborts slow Power BI POST via AbortSignal timeout, keeps uncertain state locked, and blocks concurrent POST", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let powerBiPostCalls = 0;
    let sawSignal = false;
    let postStartedResolve;
    const postStarted = new Promise((resolve) => {
      postStartedResolve = resolve;
    });

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: (_url, options) => {
        powerBiPostCalls += 1;
        sawSignal = Boolean(options && options.signal);
        postStartedResolve();
        return waitUntilAborted(options && options.signal);
      }
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({
      fetchFn,
      nowFn: () => nowMs,
      timeouts: {
        oauthTokenMs: 200,
        powerBiPostMs: 40,
        powerBiHistoryMs: 200
      }
    });

    await authorizeThroughOAuth(worker, env);

    const firstPromise = requestRefresh(worker, env);
    await postStarted;

    // Concurrent request while the first POST is still waiting MUST receive 409 and NOT send a second POST
    const concurrentRes = await requestRefresh(worker, env);
    assert.equal(concurrentRes.status, 409);
    assert.equal(powerBiPostCalls, 1);

    const firstRes = await firstPromise;
    assert.equal(sawSignal, true);
    assert.equal(firstRes.status, 503);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.success, false);
    assert.equal(firstBody.uncertain, true);
    // Timeout on POST does NOT guarantee Power BI ignored it -> slot remains reserved and in_progress stays 1
    assert.equal(firstBody.used, 1);
    assert.equal(firstBody.available, 7);
    assert.equal(firstBody.inProgress, true);

    // Another attempt immediately after timeout MUST NOT send a new POST without safe reconciliation
    const immediateRetryRes = await requestRefresh(worker, env);
    assert.equal(immediateRetryRes.status, 409);
    assert.equal(powerBiPostCalls, 1);
  });

  it("H-01c: aborts slow OAuth token renewal before Power BI POST, rolls back slot safely, and blocks concurrent attempts", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let tokenCalls = 0;
    let powerBiPostCalls = 0;
    let tokenStartedResolve;
    const tokenStarted = new Promise((resolve) => {
      tokenStartedResolve = resolve;
    });

    const { fetchFn } = createMockUpstreamFetch({
      onTokenRefresh: (_url, options) => {
        tokenCalls += 1;
        tokenStartedResolve();
        return waitUntilAborted(options && options.signal);
      },
      onPowerBiPost: () => {
        powerBiPostCalls += 1;
        return new Response("", { status: 202 });
      }
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({
      fetchFn,
      nowFn: () => nowMs,
      timeouts: {
        oauthTokenMs: 40,
        powerBiPostMs: 200,
        powerBiHistoryMs: 200
      }
    });

    await authorizeThroughOAuth(worker, env);

    const firstPromise = requestRefresh(worker, env);
    await tokenStarted;

    // Concurrent request while token renewal is in flight must get 409 without renewing token again
    const concurrentRes = await requestRefresh(worker, env);
    assert.equal(concurrentRes.status, 409);
    assert.equal(tokenCalls, 1);

    const firstRes = await firstPromise;
    assert.equal(firstRes.status, 500);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.success, false);
    // Pre-Power BI timeout -> guaranteed not sent -> slot rolled back and lock released
    assert.equal(firstBody.used, 0);
    assert.equal(firstBody.available, 8);
    assert.equal(firstBody.inProgress, false);
    assert.equal(powerBiPostCalls, 0);
  });

  it("H-01d: aborts slow Power BI history inspection during reconciliation via AbortSignal and keeps lock intact", async () => {
    const db = createTestD1();
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");
    let historyCalls = 0;
    let powerBiPostCalls = 0;
    let historyStartedResolve;
    const historyStarted = new Promise((resolve) => {
      historyStartedResolve = resolve;
    });

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiHistory: (_url, options) => {
        historyCalls += 1;
        historyStartedResolve();
        return waitUntilAborted(options && options.signal);
      },
      onPowerBiPost: () => {
        powerBiPostCalls += 1;
        return new Response("", { status: 202 });
      }
    });

    const worker = createWorker({
      fetchFn,
      nowFn: () => currentNowMs,
      timeouts: {
        oauthTokenMs: 200,
        powerBiPostMs: 200,
        powerBiHistoryMs: 40
      }
    });

    await authorizeThroughOAuth(worker, env);

    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 2, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    currentNowMs += 60 * 1000;
    const reconcilePromise = requestRefresh(worker, env);
    await historyStarted;

    // Concurrent attempt while reconciliation history check is pending must get 409
    const concurrentRes = await requestRefresh(worker, env);
    assert.equal(concurrentRes.status, 409);
    assert.equal(historyCalls, 1);

    const reconcileRes = await reconcilePromise;
    assert.equal(reconcileRes.status, 503);
    const reconcileBody = await reconcileRes.json();
    assert.equal(reconcileBody.success, false);
    assert.equal(reconcileBody.used, 2);
    assert.equal(reconcileBody.available, 6);
    assert.equal(reconcileBody.inProgress, true);
    assert.equal(powerBiPostCalls, 0);
  });

  it("M-03a: preserves reserved slot and exposes state inconsistency when D1 rollback fails after Power BI 4xx", async () => {
    let failRollback = true;
    const db = createTestD1({
      onQuery({ sql }) {
        if (failRollback && sql.includes("daily_count - 1")) {
          return new Error("D1 write timeout during rollback");
        }
        return undefined;
      }
    });
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiPost: () => createJsonResponse({ error: "BadRequest" }, 400)
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });
    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.uncertain, true);
    assert.equal(body.rollbackFailed, true);
    assert.equal(body.powerBiStatus, 400);
    // Must NOT report used: 0 or hide inconsistency!
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);

    failRollback = false;
    const statusBody = await (await requestStatus(worker, env)).json();
    assert.equal(statusBody.used, 1);
    assert.equal(statusBody.available, 7);
    assert.equal(statusBody.inProgress, true);
  });

  it("M-03b: preserves reserved slot and exposes inconsistency when D1 rollback fails after OAuth token error", async () => {
    const db = createTestD1({
      onQuery({ sql }) {
        if (sql.includes("daily_count - 1")) {
          return new Error("D1 unavailable during rollback");
        }
        return undefined;
      }
    });
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch({
      onTokenRefresh: () => createJsonResponse({ error: "invalid_grant" }, 400)
    });

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });
    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.uncertain, true);
    assert.equal(body.rollbackFailed, true);
    // Slot preserved conservatively and lock not indiscriminately cleared
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);
  });

  it("M-03c: keeps 202 accepted count and reports lockReleasePending=true when D1 release fails after Power BI 202", async () => {
    let failRelease = true;
    const db = createTestD1({
      onQuery({ sql }) {
        if (failRelease && /SET\s+in_progress\s*=\s*0/i.test(sql)) {
          return new Error("D1 write failure during lock release");
        }
        return undefined;
      }
    });
    const env = createTestEnv(db);
    const { fetchFn } = createMockUpstreamFetch();

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    const worker = createWorker({ fetchFn, nowFn: () => nowMs });
    await authorizeThroughOAuth(worker, env);

    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.lockReleasePending, true);
    // Must accurately report the reserved count (1) and honestly report inProgress: true
    assert.equal(body.used, 1);
    assert.equal(body.available, 7);
    assert.equal(body.inProgress, true);

    failRelease = false;
    const statusBody = await (await requestStatus(worker, env)).json();
    assert.equal(statusBody.used, 1);
    assert.equal(statusBody.inProgress, true);
  });

  it("M-03d: aborts reconciliation safely when D1 lock release throws after Power BI confirms completion", async () => {
    let powerBiPostCalls = 0;
    const db = createTestD1({
      onQuery({ sql }) {
        if (/SET\s+in_progress\s*=\s*0/i.test(sql)) {
          return new Error("D1 transient failure on release");
        }
        return undefined;
      }
    });
    const env = createTestEnv(db);
    let currentNowMs = Date.parse("2026-12-22T15:00:00Z");

    const { fetchFn } = createMockUpstreamFetch({
      onPowerBiHistory: () =>
        createJsonResponse({
          value: [
            {
              requestId: "req-done",
              refreshType: "ViaApi",
              startTime: "2026-12-22T15:00:00.000Z",
              endTime: "2026-12-22T15:02:00.000Z",
              status: "Completed"
            }
          ]
        }),
      onPowerBiPost: () => {
        powerBiPostCalls += 1;
        return new Response("", { status: 202 });
      }
    });

    const worker = createWorker({ fetchFn, nowFn: () => currentNowMs });
    await authorizeThroughOAuth(worker, env);

    db.sqlite
      .prepare(
        "INSERT INTO refresh_control (id, day_key, daily_count, in_progress, updated_at) VALUES (1, '2026-12-22', 3, 1, ?)"
      )
      .run(Math.floor(currentNowMs / 1000));

    currentNowMs += 60 * 1000;
    const res = await requestRefresh(worker, env);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.uncertain, true);
    assert.equal(body.lockReleasePending, true);
    assert.equal(body.used, 3);
    assert.equal(body.available, 5);
    assert.equal(body.inProgress, true);
    assert.equal(powerBiPostCalls, 0);
  });
});
