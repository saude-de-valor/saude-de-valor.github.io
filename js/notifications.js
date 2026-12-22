export const NOTIFICATION_DURATIONS = {
  success: 6000,
  reload: 4000,
  transientError: 6000,
  persistent: null
};

/**
 * Creates a centralized notification manager for the status toast element.
 * Handles message replacement, auto-dismissal timers, manual dismissal,
 * and race-condition guards so stale timers never hide newer messages.
 *
 * @param {object} options
 * @param {HTMLElement} options.container
 * @param {HTMLElement | null} [options.textElement]
 * @param {HTMLButtonElement | null} [options.closeButton]
 * @param {typeof setTimeout} [options.setTimeoutFn]
 * @param {typeof clearTimeout} [options.clearTimeoutFn]
 */
export function createNotificationManager({
  container,
  textElement = null,
  closeButton = null,
  setTimeoutFn = globalThis.setTimeout.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout.bind(globalThis)
}) {
  const resolvedTextElement = textElement || container.querySelector(".refresh-status-text");
  const resolvedCloseButton = closeButton || container.querySelector(".refresh-status-close");

  let activeTimerId = null;
  let activeMessageToken = 0;

  function clearTimer() {
    if (activeTimerId !== null) {
      clearTimeoutFn(activeTimerId);
      activeTimerId = null;
    }
  }

  function hide() {
    clearTimer();
    activeMessageToken += 1;
    container.hidden = true;

    if (resolvedTextElement) {
      resolvedTextElement.textContent = "";
    } else {
      container.textContent = "";
    }

    if (resolvedCloseButton) {
      resolvedCloseButton.hidden = true;
    }

    delete container.dataset.state;
    if (typeof container.setAttribute === "function") {
      container.setAttribute("role", "status");
      container.setAttribute("aria-live", "polite");
    }
  }

  /**
   * Displays a notification message, replacing any currently visible one.
   * Assertive announcements are reserved for blocking or high-priority events.
   *
   * @param {object} params
   * @param {"loading" | "success" | "error" | "warning" | "info"} params.state
   * @param {string} params.message
   * @param {number | null} [params.autoHideMs]
   * @param {boolean} [params.dismissible]
   * @param {boolean} [params.assertive]
   */
  function show({
    state,
    message,
    autoHideMs = null,
    dismissible = false,
    assertive = false
  }) {
    clearTimer();
    activeMessageToken += 1;
    const token = activeMessageToken;

    container.dataset.state = state;

    if (typeof container.setAttribute === "function") {
      container.setAttribute("role", assertive ? "alert" : "status");
      container.setAttribute("aria-live", assertive ? "assertive" : "polite");
    }

    if (resolvedTextElement) {
      resolvedTextElement.textContent = message;
    } else {
      container.textContent = message;
    }

    if (resolvedCloseButton) {
      resolvedCloseButton.hidden = !dismissible;
    }

    container.hidden = false;

    if (typeof autoHideMs === "number" && autoHideMs > 0) {
      activeTimerId = setTimeoutFn(() => {
        if (token !== activeMessageToken) {
          return;
        }
        activeTimerId = null;
        hide();
      }, autoHideMs);
    }
  }

  if (resolvedCloseButton) {
    resolvedCloseButton.addEventListener("click", hide);
  }

  return {
    show,
    hide,
    clearTimer
  };
}
