import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REFRESH_ENDPOINT,
  STATUS_ENDPOINT,
  API_MESSAGES,
  parseJsonSafely,
  parseUsageFromPayload,
  buildRefreshOutcome,
  checkServiceStatus,
  requestPowerBiRefresh
} from "../js/refresh-api.js";
import {
  DEFAULT_BUTTON_LABEL,
  UI_MESSAGES,
  buildQuotaDisplay,
  createAppController,
  formatLimitReachedMessage,
  formatNextResetLabel,
  formatShortResetLabel
} from "../js/main.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const htmlPath = path.join(repoRoot, "index.html");

const ORIGINAL_REPORT_URL =
  "https://app.powerbi.com/view?r=eyJrIjoiY2YxOWFiZjgtNTY5YS00NzdjLWI1OGItZDk2MTM0NWJkYTBkIiwidCI6ImE2Zjc0ZWZhLTM2NzQtNDQ5YS1hY2FlLWMwYTIzODYzNzUwNCJ9&pageName=7b8713fa634f6f963240";

function createMockElement(initialText = "", initialHidden = true) {
  const listeners = new Map();
  const attributes = new Map();

  return {
    dataset: {},
    style: {},
    disabled: false,
    hidden: initialHidden,
    textContent: initialText,
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    addEventListener(event, handler) {
      if (!listeners.has(event)) {
        listeners.set(event, []);
      }
      listeners.get(event).push(handler);
    },
    querySelector() {
      return null;
    },
    async click() {
      const handlers = listeners.get("click") || [];
      let lastResult;
      for (const handler of handlers) {
        lastResult = await handler();
      }
      return lastResult;
    }
  };
}

function createMockDocument(initialVisibilityState = "visible") {
  const listeners = new Map();

  return {
    visibilityState: initialVisibilityState,
    addEventListener(event, handler) {
      if (!listeners.has(event)) {
        listeners.set(event, []);
      }
      listeners.get(event).push(handler);
    },
    async dispatchVisibilityChange(nextState) {
      if (typeof nextState === "string") {
        this.visibilityState = nextState;
      }
      const handlers = listeners.get("visibilitychange") || [];
      let lastResult;
      for (const handler of handlers) {
        lastResult = await handler();
      }
      return lastResult;
    }
  };
}

function createMockIframe(initialSrc = ORIGINAL_REPORT_URL) {
  let currentSrc = initialSrc;
  const srcAssignments = [];

  return {
    get src() {
      return currentSrc;
    },
    set src(value) {
      currentSrc = value;
      srcAssignments.push(value);
    },
    getAttribute(name) {
      return name === "src" ? initialSrc : null;
    },
    srcAssignments
  };
}

function createMockTimers() {
  let nextId = 1;
  const scheduled = new Map();

  return {
    setTimeoutFn(callback, delayMs) {
      const id = nextId++;
      scheduled.set(id, { id, callback, delayMs });
      return id;
    },
    clearTimeoutFn(id) {
      scheduled.delete(id);
    },
    scheduled,
    runAll() {
      for (const [id, entry] of Array.from(scheduled.entries())) {
        scheduled.delete(id);
        entry.callback();
      }
    }
  };
}

function createMockResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    }
  };
}

function setupApp(fetchFn) {
  const button = createMockElement("", false);
  const label = createMockElement(DEFAULT_BUTTON_LABEL, false);
  const statusElement = createMockElement("", true);
  const statusTextElement = createMockElement("", false);
  const statusCloseButton = createMockElement("×", true);
  const reloadButton = createMockElement("Recarregar relatório", true);
  const quotaElement = createMockElement("", true);
  const quotaTextElement = createMockElement("", false);
  const reportFrame = createMockIframe();
  const documentObj = createMockDocument("visible");
  const timers = createMockTimers();

  const controller = createAppController({
    button,
    statusElement,
    statusTextElement,
    statusCloseButton,
    reloadButton,
    reportFrame,
    labelElement: label,
    quotaElement,
    quotaTextElement,
    documentObj,
    fetchFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });

  return {
    button,
    label,
    statusElement,
    statusTextElement,
    statusCloseButton,
    reloadButton,
    quotaElement,
    quotaTextElement,
    reportFrame,
    documentObj,
    timers,
    controller
  };
}

describe("refresh-api.js (unit tests with mocked fetch)", () => {
  it("handles HTTP 202 with success:true as accepted (not completed) and polite", async () => {
    const calls = [];
    const outcome = await requestPowerBiRefresh(async (url, options) => {
      calls.push({ url, options });
      return createMockResponse(202, {
        success: true,
        message: "Power BI accepted the refresh request."
      });
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, REFRESH_ENDPOINT);
    assert.equal(calls[0].options.method, "POST");
    assert.equal(outcome.state, "success");
    assert.equal(outcome.accepted, true);
    assert.equal(outcome.persistent, false);
    assert.equal(outcome.dismissible, true);
    assert.equal(outcome.assertive, false);
    assert.equal(outcome.message, API_MESSAGES.accepted);
    assert.match(outcome.message, /aceita pelo Power BI/i);
    assert.match(outcome.message, /Recarregar relatório/);
  });

  it("handles HTTP 500 server error as recoverable polite error", async () => {
    const calls = [];
    const outcome = await requestPowerBiRefresh(async (url, options) => {
      calls.push({ url, options });
      return createMockResponse(500, {
        success: false,
        message: "Internal server error."
      });
    });

    assert.equal(calls.length, 1);
    assert.equal(outcome.state, "error");
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.persistent, false);
    assert.equal(outcome.dismissible, true);
    assert.equal(outcome.assertive, false);
    assert.equal(outcome.message, API_MESSAGES.serverError);
  });

  it("handles HTTP 429 daily limit as persistent dismissible assertive error", async () => {
    const outcome = await requestPowerBiRefresh(async () =>
      createMockResponse(429, { success: false })
    );

    assert.equal(outcome.state, "error");
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.persistent, true);
    assert.equal(outcome.dismissible, true);
    assert.equal(outcome.assertive, true);
    assert.equal(outcome.message, API_MESSAGES.rateLimited);
  });

  it("handles network failures gracefully as recoverable polite errors", async () => {
    const outcome = await requestPowerBiRefresh(async () => {
      throw new TypeError("Failed to fetch");
    });

    assert.equal(outcome.state, "error");
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.persistent, false);
    assert.equal(outcome.dismissible, true);
    assert.equal(outcome.assertive, false);
    assert.equal(outcome.message, API_MESSAGES.networkError);
  });

  it("handles invalid JSON and success !== true on HTTP 202", async () => {
    const parsed = await parseJsonSafely(createMockResponse(202, "<html>Invalid</html>"));
    assert.equal(parsed, null);

    const invalidJsonOutcome = await requestPowerBiRefresh(async () =>
      createMockResponse(202, "<html>Invalid</html>")
    );
    assert.equal(invalidJsonOutcome.state, "error");
    assert.equal(invalidJsonOutcome.accepted, false);
    assert.equal(invalidJsonOutcome.assertive, false);
    assert.equal(invalidJsonOutcome.message, API_MESSAGES.invalidResponse);

    const falseSuccessOutcome = buildRefreshOutcome(202, { success: false });
    assert.equal(falseSuccessOutcome.state, "error");
    assert.equal(falseSuccessOutcome.accepted, false);
    assert.equal(falseSuccessOutcome.assertive, false);
  });

  it("reserves assertive flag for blocking outcomes (401, 403, 429, 503 uncertain) and keeps recoverable errors polite", () => {
    assert.equal(buildRefreshOutcome(401, { success: false }).assertive, true);
    assert.equal(buildRefreshOutcome(403, { success: false }).assertive, true);
    assert.equal(buildRefreshOutcome(429, { success: false }).assertive, true);
    assert.equal(buildRefreshOutcome(503, { success: false, uncertain: true }).assertive, true);

    assert.equal(buildRefreshOutcome(409, { success: false }).assertive, false);
    assert.equal(buildRefreshOutcome(500, { success: false }).assertive, false);
    assert.equal(buildRefreshOutcome(503, { success: false }).assertive, false);
    assert.equal(buildRefreshOutcome(502, { success: false }).assertive, false);
  });

  it("checks GET /api/status without throwing on errors and reports ok flag", async () => {
    const calls = [];
    const okStatus = await checkServiceStatus(async (url, options) => {
      calls.push({ url, options });
      return createMockResponse(200, { authorized: true });
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, STATUS_ENDPOINT);
    assert.equal(calls[0].options.method, "GET");
    assert.equal(okStatus.ok, true);
    assert.equal(okStatus.authorized, true);

    const httpErrorStatus = await checkServiceStatus(async () =>
      createMockResponse(503, { error: "Service unavailable" })
    );
    assert.equal(httpErrorStatus.ok, false);
    assert.equal(httpErrorStatus.authorized, null);
    assert.equal(httpErrorStatus.usage, null);

    const failedStatus = await checkServiceStatus(async () => {
      throw new TypeError("Offline");
    });
    assert.equal(failedStatus.ok, false);
    assert.equal(failedStatus.authorized, null);
    assert.equal(failedStatus.usage, null);
  });

  it("parses daily usage fields from GET /api/status and POST /api/refresh responses", async () => {
    const statusResult = await checkServiceStatus(async () =>
      createMockResponse(200, {
        service: "Saude de Valor Power BI Refresh",
        authorized: true,
        dailyLimit: 8,
        used: 3,
        available: 5,
        usageDate: "2026-12-22",
        nextResetAt: "2026-12-23T00:00:00-03:00",
        inProgress: false
      })
    );

    assert.equal(statusResult.ok, true);
    assert.equal(statusResult.authorized, true);
    assert.deepEqual(statusResult.usage, {
      dailyLimit: 8,
      used: 3,
      available: 5,
      usageDate: "2026-12-22",
      nextResetAt: "2026-12-23T00:00:00-03:00",
      inProgress: false
    });

    assert.equal(parseUsageFromPayload({ dailyLimit: 0, used: 0, available: 0 }), null);
    assert.equal(parseUsageFromPayload(null), null);

    const conflictOutcome = buildRefreshOutcome(409, {
      success: false,
      dailyLimit: 8,
      used: 4,
      available: 4,
      inProgress: true
    });
    assert.equal(conflictOutcome.state, "error");
    assert.equal(conflictOutcome.assertive, false);
    assert.equal(conflictOutcome.message, API_MESSAGES.conflict);
    assert.equal(conflictOutcome.usage.used, 4);

    const uncertainOutcome = buildRefreshOutcome(503, {
      success: false,
      uncertain: true,
      dailyLimit: 8,
      used: 4,
      available: 4,
      inProgress: true
    });
    assert.equal(uncertainOutcome.state, "error");
    assert.equal(uncertainOutcome.persistent, true);
    assert.equal(uncertainOutcome.assertive, true);
    assert.equal(uncertainOutcome.message, API_MESSAGES.uncertain);
    assert.equal(uncertainOutcome.usage.inProgress, true);
  });
});

describe("main.js integration & HTML structure (mocked)", () => {
  it("index.html links external CSS and ES Module entrypoint with intact Power BI iframe and refined labels", () => {
    const html = fs.readFileSync(htmlPath, "utf8");
    const apiSource = fs.readFileSync(path.join(repoRoot, "js", "refresh-api.js"), "utf8");
    const mainSource = fs.readFileSync(path.join(repoRoot, "js", "main.js"), "utf8");

    assert.match(html, /<link rel="stylesheet" href="\.\/css\/styles\.css">/);
    assert.match(html, /<script type="module" src="\.\/js\/main\.js"><\/script>/);
    assert.doesNotMatch(html, /<style>/);
    assert.equal((html.match(/<iframe\b/g) || []).length, 1);
    assert.ok(html.includes(`src="${ORIGINAL_REPORT_URL}"`));
    assert.match(html, /Solicitar atualização/);
    assert.match(html, /id="refresh-quota-text"/);
    assert.match(html, /id="refresh-quota"[^>]*role="status"/);
    assert.doesNotMatch(html, /role="progressbar"/);
    assert.doesNotMatch(html, /id="refresh-quota-bar"/);
    assert.doesNotMatch(apiSource, /mock|simulate|debug/i);
    assert.doesNotMatch(mainSource, /mock|simulate|debug/i);
  });

  it("sends a single POST on click, keeps reload button after 6s toast, and reloads iframe once on manual click", async () => {
    let postCalls = 0;
    const { button, statusElement, statusTextElement, reloadButton, reportFrame, timers } =
      setupApp(async () => {
        postCalls += 1;
        return createMockResponse(202, {
          success: true,
          message: "Power BI accepted the refresh request."
        });
      });

    await button.click();
    assert.equal(postCalls, 1);
    assert.equal(reloadButton.hidden, false);
    assert.equal(reportFrame.srcAssignments.length, 0);
    assert.equal(statusTextElement.textContent, API_MESSAGES.accepted);
    assert.equal(statusElement.getAttribute("role"), "status");
    assert.equal(statusElement.getAttribute("aria-live"), "polite");

    // 6s timer hides success message while keeping reload button visible
    timers.runAll();
    assert.equal(statusElement.hidden, true);
    assert.equal(reloadButton.hidden, false);

    // Manual click reloads iframe once without firing another POST
    await reloadButton.click();
    assert.equal(postCalls, 1);
    assert.equal(reportFrame.srcAssignments.length, 1);
    assert.equal(reportFrame.srcAssignments[0], ORIGINAL_REPORT_URL);
    assert.equal(reloadButton.hidden, true);
    assert.equal(statusTextElement.textContent, UI_MESSAGES.reloaded);

    timers.runAll();
    assert.equal(statusElement.hidden, true);
    assert.equal(postCalls, 1);
  });

  it("prevents duplicate POST calls while a request is in flight", async () => {
    let resolveFetch;
    let postCalls = 0;
    const { button, controller } = setupApp(() => {
      postCalls += 1;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    });

    const firstRequest = button.click();
    assert.equal(controller.isBusy(), true);
    assert.equal(button.disabled, true);
    assert.equal(await button.click(), null);
    assert.equal(postCalls, 1);

    resolveFetch(createMockResponse(500, { success: false }));
    await firstRequest;
    assert.equal(controller.isBusy(), false);
    assert.equal(button.disabled, false);
  });

  it("displays minimalist single-line daily quota across normal, warning, and exhausted states with accessible announcements", async () => {
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.match(html, /id="refresh-quota"/);
    assert.match(html, /id="refresh-quota-text"/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /aria-atomic="true"/);
    assert.doesNotMatch(html, /role="progressbar"/);

    assert.equal(
      formatNextResetLabel("2026-12-23T00:00:00-03:00"),
      "00:00 de 23/12 (horário de Recife)"
    );
    assert.equal(
      formatShortResetLabel("2026-12-23T00:00:00-03:00"),
      "Renova às 00:00 (Recife)"
    );
    assert.equal(
      formatLimitReachedMessage("2026-12-23T00:00:00-03:00"),
      "Limite diário de solicitações atingido. Nova cota disponível às 00:00 de 23/12 (horário de Recife)."
    );

    const singularWarning = buildQuotaDisplay({
      dailyLimit: 8,
      used: 7,
      available: 1,
      nextResetAt: "2026-12-23T00:00:00-03:00"
    });
    assert.equal(singularWarning.state, "warning");
    assert.equal(singularWarning.text, "1 de 8 disponível");
    assert.match(singularWarning.ariaLabel, /^1 de 8 disponível\./);

    let statusCallCount = 0;
    let postCallCount = 0;
    let serverUsed = 2;

    const {
      button,
      statusElement,
      statusTextElement,
      quotaElement,
      quotaTextElement,
      controller
    } = setupApp(async (url, options) => {
      if (url === STATUS_ENDPOINT && options.method === "GET") {
        statusCallCount += 1;
        return createMockResponse(200, {
          service: "Saude de Valor Power BI Refresh",
          authorized: true,
          dailyLimit: 8,
          used: serverUsed,
          available: Math.max(0, 8 - serverUsed),
          usageDate: "2026-12-22",
          nextResetAt: "2026-12-23T00:00:00-03:00",
          inProgress: false
        });
      }

      if (url === REFRESH_ENDPOINT && options.method === "POST") {
        postCallCount += 1;
        serverUsed += 1;
        return createMockResponse(202, {
          success: true,
          message: "Power BI accepted the refresh request.",
          dailyLimit: 8,
          used: serverUsed,
          available: Math.max(0, 8 - serverUsed),
          usageDate: "2026-12-22",
          nextResetAt: "2026-12-23T00:00:00-03:00",
          inProgress: false
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Normal state: only "6 de 8 disponíveis"
    await controller.initialize();
    assert.equal(statusCallCount, 1);
    assert.equal(quotaElement.hidden, false);
    assert.equal(quotaElement.dataset.state, "normal");
    assert.equal(quotaTextElement.textContent, "6 de 8 disponíveis");
    assert.match(quotaElement.getAttribute("aria-label"), /^6 de 8 disponíveis\./);
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute("aria-describedby"), null);

    // After refresh accepted, counter updates immediately to "5 de 8 disponíveis"
    await button.click();
    assert.equal(postCallCount, 1);
    assert.equal(quotaElement.dataset.state, "normal");
    assert.equal(quotaTextElement.textContent, "5 de 8 disponíveis");

    // Warning state (available <= 2): preserves exact threshold and same text format
    serverUsed = 6;
    await controller.refreshStatus();
    assert.equal(statusCallCount, 2);
    assert.equal(quotaElement.dataset.state, "warning");
    assert.equal(quotaTextElement.textContent, "2 de 8 disponíveis");
    assert.match(quotaElement.getAttribute("aria-label"), /^2 de 8 disponíveis\..*Atenção/i);
    assert.equal(button.disabled, false);

    // Exhausted state (0 available): shows inline renewal time in Recife timezone
    serverUsed = 8;
    await controller.refreshStatus();
    assert.equal(statusCallCount, 3);
    assert.equal(quotaElement.dataset.state, "exhausted");
    assert.equal(quotaTextElement.textContent, "0 disponíveis · Renova às 00:00 (Recife)");
    assert.match(
      quotaElement.getAttribute("aria-label"),
      /^0 disponíveis · Renova às 00:00 \(Recife\)\./
    );
    assert.equal(button.disabled, true);
    assert.equal(button.dataset.state, "limit-reached");
    assert.equal(button.getAttribute("aria-describedby"), "refresh-quota");
    assert.equal(statusElement.hidden, false);
    assert.equal(statusElement.getAttribute("role"), "status");
    assert.equal(statusElement.getAttribute("aria-live"), "polite");
    assert.equal(
      statusTextElement.textContent,
      "Limite diário de solicitações atingido. Nova cota disponível às 00:00 de 23/12 (horário de Recife)."
    );

    // Explicit user attempt while limit is reached does not send POST and announces assertively
    const blockedResult = await controller.handleRefreshRequest();
    assert.equal(blockedResult, null);
    assert.equal(postCallCount, 1);
    assert.equal(statusElement.getAttribute("role"), "alert");
    assert.equal(statusElement.getAttribute("aria-live"), "assertive");
  });

  it("shows a single polite warning and 'Serviço indisponível' without fictional numbers when Worker status fails", async () => {
    let statusCalls = 0;
    const {
      button,
      statusElement,
      statusTextElement,
      quotaElement,
      quotaTextElement,
      timers,
      controller
    } = setupApp(async () => {
      statusCalls += 1;
      throw new TypeError("Failed to fetch");
    });

    await controller.initialize();
    assert.equal(statusCalls, 1);
    assert.equal(quotaElement.hidden, false);
    assert.equal(quotaElement.dataset.state, "unavailable");
    assert.equal(quotaTextElement.textContent, "Serviço indisponível");
    assert.doesNotMatch(quotaTextElement.textContent, /\d/);
    assert.match(quotaElement.getAttribute("aria-label"), /^Serviço indisponível\./);
    assert.equal(button.disabled, false);

    assert.equal(statusElement.hidden, false);
    assert.equal(statusElement.dataset.state, "warning");
    assert.equal(statusElement.getAttribute("role"), "status");
    assert.equal(statusElement.getAttribute("aria-live"), "polite");
    assert.equal(statusTextElement.textContent, UI_MESSAGES.statusUnavailable);

    // After auto-hide, another failed status check must not spam duplicate warnings
    timers.runAll();
    assert.equal(statusElement.hidden, true);

    await controller.refreshStatus();
    assert.equal(statusCalls, 2);
    assert.equal(statusElement.hidden, true);
    assert.equal(quotaElement.dataset.state, "unavailable");
  });

  it("re-checks /api/status on visibilitychange and recovers automatically after day rollover", async () => {
    let statusCalls = 0;
    let serverUsed = 8;
    let usageDate = "2026-12-22";
    let nextResetAt = "2026-12-23T00:00:00-03:00";

    const {
      button,
      statusElement,
      quotaElement,
      quotaTextElement,
      documentObj,
      controller
    } = setupApp(async (url, options) => {
      assert.equal(url, STATUS_ENDPOINT);
      assert.equal(options.method, "GET");
      statusCalls += 1;
      return createMockResponse(200, {
        service: "Saude de Valor Power BI Refresh",
        authorized: true,
        dailyLimit: 8,
        used: serverUsed,
        available: Math.max(0, 8 - serverUsed),
        usageDate,
        nextResetAt,
        inProgress: false
      });
    });

    await controller.initialize();
    assert.equal(statusCalls, 1);
    assert.equal(button.disabled, true);
    assert.equal(button.dataset.state, "limit-reached");
    assert.equal(quotaElement.dataset.state, "exhausted");
    assert.equal(quotaTextElement.textContent, "0 disponíveis · Renova às 00:00 (Recife)");
    assert.equal(statusElement.hidden, false);

    // Tab becomes hidden -> should NOT query /api/status
    await documentObj.dispatchVisibilityChange("hidden");
    assert.equal(statusCalls, 1);

    // Day rolls over in America/Recife and user returns to the tab -> recovers automatically
    serverUsed = 0;
    usageDate = "2026-12-23";
    nextResetAt = "2026-12-24T00:00:00-03:00";
    await documentObj.dispatchVisibilityChange("visible");

    assert.equal(statusCalls, 2);
    assert.equal(button.disabled, false);
    assert.equal(button.dataset.state, "idle");
    assert.equal(button.getAttribute("aria-describedby"), null);
    assert.equal(quotaElement.dataset.state, "normal");
    assert.equal(quotaTextElement.textContent, "8 de 8 disponíveis");
    assert.equal(statusElement.hidden, true);
  });
});
