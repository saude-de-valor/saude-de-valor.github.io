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
  buildRefreshOutcome,
  checkServiceStatus,
  requestPowerBiRefresh
} from "../js/refresh-api.js";
import { createAppController } from "../js/main.js";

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
  const label = createMockElement("Atualizar dados", false);
  const statusElement = createMockElement("", true);
  const statusTextElement = createMockElement("", false);
  const statusCloseButton = createMockElement("×", true);
  const reloadButton = createMockElement("Recarregar relatório", true);
  const reportFrame = createMockIframe();
  const timers = createMockTimers();

  const controller = createAppController({
    button,
    statusElement,
    statusTextElement,
    statusCloseButton,
    reloadButton,
    reportFrame,
    labelElement: label,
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
    reportFrame,
    timers,
    controller
  };
}

describe("refresh-api.js (unit tests with mocked fetch)", () => {
  it("handles HTTP 202 with success:true", async () => {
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
    assert.equal(outcome.message, API_MESSAGES.accepted);
  });

  it("handles HTTP 500 server error", async () => {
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
    assert.equal(outcome.message, API_MESSAGES.serverError);
  });

  it("handles HTTP 429 daily limit as persistent dismissible error", async () => {
    const outcome = await requestPowerBiRefresh(async () =>
      createMockResponse(429, { success: false })
    );

    assert.equal(outcome.state, "error");
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.persistent, true);
    assert.equal(outcome.dismissible, true);
    assert.equal(
      outcome.message,
      "Limite diário atingido. Você poderá solicitar uma nova atualização amanhã."
    );
  });

  it("handles network failures gracefully", async () => {
    const outcome = await requestPowerBiRefresh(async () => {
      throw new TypeError("Failed to fetch");
    });

    assert.equal(outcome.state, "error");
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.persistent, false);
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
    assert.equal(invalidJsonOutcome.message, API_MESSAGES.invalidResponse);

    const falseSuccessOutcome = buildRefreshOutcome(202, { success: false });
    assert.equal(falseSuccessOutcome.state, "error");
    assert.equal(falseSuccessOutcome.accepted, false);
  });

  it("checks GET /api/status without throwing on errors", async () => {
    const calls = [];
    const okStatus = await checkServiceStatus(async (url, options) => {
      calls.push({ url, options });
      return createMockResponse(200, { authorized: true });
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, STATUS_ENDPOINT);
    assert.equal(calls[0].options.method, "GET");
    assert.equal(okStatus.authorized, true);

    const failedStatus = await checkServiceStatus(async () => {
      throw new TypeError("Offline");
    });
    assert.equal(failedStatus.authorized, null);
  });
});

describe("main.js integration & HTML structure (mocked)", () => {
  it("index.html links external CSS and ES Module entrypoint with intact Power BI iframe", () => {
    const html = fs.readFileSync(htmlPath, "utf8");
    const apiSource = fs.readFileSync(path.join(repoRoot, "js", "refresh-api.js"), "utf8");
    const mainSource = fs.readFileSync(path.join(repoRoot, "js", "main.js"), "utf8");

    assert.match(html, /<link rel="stylesheet" href="\.\/css\/styles\.css">/);
    assert.match(html, /<script type="module" src="\.\/js\/main\.js"><\/script>/);
    assert.doesNotMatch(html, /<style>/);
    assert.equal((html.match(/<iframe\b/g) || []).length, 1);
    assert.ok(html.includes(`src="${ORIGINAL_REPORT_URL}"`));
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
    assert.equal(statusTextElement.textContent, "Relatório recarregado.");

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
});
