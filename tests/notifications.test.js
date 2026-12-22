import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { NOTIFICATION_DURATIONS, createNotificationManager } from "../js/notifications.js";

function createMockElement(initialHidden = true) {
  const listeners = new Map();
  const attributes = new Map();

  return {
    dataset: {},
    hidden: initialHidden,
    textContent: "",
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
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
    click() {
      const handlers = listeners.get("click") || [];
      for (const handler of handlers) {
        handler();
      }
    }
  };
}

function createMockTimers() {
  let nextId = 1;
  const scheduled = new Map();
  const allCallbacks = [];
  const clearedIds = [];

  return {
    setTimeoutFn(callback, delayMs) {
      const id = nextId++;
      const entry = { id, callback, delayMs };
      scheduled.set(id, entry);
      allCallbacks.push(entry);
      return id;
    },
    clearTimeoutFn(id) {
      clearedIds.push(id);
      scheduled.delete(id);
    },
    scheduled,
    allCallbacks,
    clearedIds,
    runAll() {
      for (const [id, entry] of Array.from(scheduled.entries())) {
        scheduled.delete(id);
        entry.callback();
      }
    }
  };
}

function setupManager() {
  const container = createMockElement(true);
  const textElement = createMockElement(false);
  const closeButton = createMockElement(true);
  const timers = createMockTimers();

  const manager = createNotificationManager({
    container,
    textElement,
    closeButton,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });

  return { container, textElement, closeButton, timers, manager };
}

describe("notifications.js (unit tests)", () => {
  it("defines expected durations for each notification type", () => {
    assert.equal(NOTIFICATION_DURATIONS.success, 6000);
    assert.equal(NOTIFICATION_DURATIONS.reload, 4000);
    assert.equal(NOTIFICATION_DURATIONS.transientError, 6000);
    assert.equal(NOTIFICATION_DURATIONS.persistent, null);
  });

  it("displays a message and auto-hides after the configured duration", () => {
    const { container, textElement, closeButton, timers, manager } = setupManager();

    manager.show({
      state: "success",
      message: "Solicitação enviada com sucesso. A atualização pode levar alguns minutos.",
      autoHideMs: NOTIFICATION_DURATIONS.success,
      dismissible: false
    });

    assert.equal(container.hidden, false);
    assert.equal(container.dataset.state, "success");
    assert.equal(
      textElement.textContent,
      "Solicitação enviada com sucesso. A atualização pode levar alguns minutos."
    );
    assert.equal(closeButton.hidden, true);
    assert.equal(timers.scheduled.size, 1);
    assert.equal(Array.from(timers.scheduled.values())[0].delayMs, 6000);

    timers.runAll();
    assert.equal(container.hidden, true);
    assert.equal(textElement.textContent, "");
    assert.equal(container.dataset.state, undefined);
  });

  it("auto-hides reload confirmation after 4000ms", () => {
    const { container, textElement, timers, manager } = setupManager();

    manager.show({
      state: "info",
      message: "Relatório recarregado.",
      autoHideMs: NOTIFICATION_DURATIONS.reload,
      dismissible: false
    });

    assert.equal(timers.scheduled.size, 1);
    assert.equal(Array.from(timers.scheduled.values())[0].delayMs, 4000);

    timers.runAll();
    assert.equal(container.hidden, true);
    assert.equal(textElement.textContent, "");
  });

  it("keeps persistent messages visible until manually dismissed via close button", () => {
    const { container, textElement, closeButton, timers, manager } = setupManager();

    manager.show({
      state: "error",
      message: "Limite diário atingido. Você poderá solicitar uma nova atualização amanhã.",
      autoHideMs: NOTIFICATION_DURATIONS.persistent,
      dismissible: true
    });

    assert.equal(container.hidden, false);
    assert.equal(closeButton.hidden, false);
    assert.equal(timers.scheduled.size, 0);

    closeButton.click();
    assert.equal(container.hidden, true);
    assert.equal(textElement.textContent, "");
    assert.equal(closeButton.hidden, true);
  });

  it("replaces previous messages and prevents stale timers from hiding newer ones", () => {
    const { container, textElement, closeButton, timers, manager } = setupManager();

    manager.show({
      state: "success",
      message: "Mensagem 1",
      autoHideMs: NOTIFICATION_DURATIONS.success,
      dismissible: false
    });
    assert.equal(timers.allCallbacks.length, 1);
    const staleCallback = timers.allCallbacks[0].callback;

    manager.show({
      state: "error",
      message: "Mensagem 2",
      autoHideMs: NOTIFICATION_DURATIONS.persistent,
      dismissible: true
    });

    assert.equal(timers.clearedIds.length, 1);
    assert.equal(timers.scheduled.size, 0);
    assert.equal(container.hidden, false);
    assert.equal(container.dataset.state, "error");
    assert.equal(textElement.textContent, "Mensagem 2");
    assert.equal(closeButton.hidden, false);

    // Even if an old callback fires out of order, the newer message remains intact
    staleCallback();
    assert.equal(container.hidden, false);
    assert.equal(textElement.textContent, "Mensagem 2");
  });

  it("uses polite status semantics by default and reserves alert/assertive for urgent messages", () => {
    const { container, manager } = setupManager();

    manager.show({
      state: "error",
      message: "Erro temporário recuperável.",
      autoHideMs: NOTIFICATION_DURATIONS.transientError,
      dismissible: true
    });
    assert.equal(container.getAttribute("role"), "status");
    assert.equal(container.getAttribute("aria-live"), "polite");

    manager.show({
      state: "error",
      message: "Limite diário atingido.",
      autoHideMs: NOTIFICATION_DURATIONS.persistent,
      dismissible: true,
      assertive: true
    });
    assert.equal(container.getAttribute("role"), "alert");
    assert.equal(container.getAttribute("aria-live"), "assertive");

    manager.hide();
    assert.equal(container.hidden, true);
    assert.equal(container.getAttribute("role"), "status");
    assert.equal(container.getAttribute("aria-live"), "polite");
  });
});
