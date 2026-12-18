import { checkServiceStatus, requestPowerBiRefresh } from "./refresh-api.js";
import { NOTIFICATION_DURATIONS, createNotificationManager } from "./notifications.js";

export const DEFAULT_BUTTON_LABEL = "Atualizar dados";
export const LOADING_BUTTON_LABEL = "Enviando...";

export const UI_MESSAGES = {
  loading: "Enviando solicitação de atualização ao Power BI...",
  reloaded: "Relatório recarregado.",
  authorizationPending:
    "O serviço de atualização está aguardando autorização do proprietário."
};

/**
 * Coordinates toolbar actions, Power BI refresh requests, explicit iframe reloads,
 * and status notifications.
 *
 * @param {object} options
 * @param {HTMLButtonElement} options.button
 * @param {HTMLElement} options.statusElement
 * @param {HTMLElement | null} [options.statusTextElement]
 * @param {HTMLButtonElement | null} [options.statusCloseButton]
 * @param {HTMLButtonElement | null} [options.reloadButton]
 * @param {HTMLIFrameElement | null} [options.reportFrame]
 * @param {HTMLElement | null} [options.labelElement]
 * @param {typeof fetch} [options.fetchFn]
 * @param {typeof setTimeout} [options.setTimeoutFn]
 * @param {typeof clearTimeout} [options.clearTimeoutFn]
 */
export function createAppController({
  button,
  statusElement,
  statusTextElement = null,
  statusCloseButton = null,
  reloadButton = null,
  reportFrame = null,
  labelElement = null,
  fetchFn,
  setTimeoutFn,
  clearTimeoutFn
}) {
  const httpFetch = fetchFn || globalThis.fetch.bind(globalThis);
  const buttonLabel = labelElement || button.querySelector(".refresh-button-label");
  const originalReportUrl = reportFrame
    ? reportFrame.getAttribute("src") || reportFrame.src || ""
    : "";

  const notifications = createNotificationManager({
    container: statusElement,
    textElement: statusTextElement,
    closeButton: statusCloseButton,
    setTimeoutFn,
    clearTimeoutFn
  });

  let isRequestInFlight = false;

  function setButtonState(state, labelText) {
    button.dataset.state = state;
    if (buttonLabel) {
      buttonLabel.textContent = labelText;
    } else {
      button.textContent = labelText;
    }
  }

  function setReloadButtonVisible(isVisible) {
    if (reloadButton) {
      reloadButton.hidden = !isVisible;
    }
  }

  function resolveAutoHideDuration(outcome) {
    if (outcome.persistent) {
      return NOTIFICATION_DURATIONS.persistent;
    }

    return outcome.state === "success"
      ? NOTIFICATION_DURATIONS.success
      : NOTIFICATION_DURATIONS.transientError;
  }

  async function initialize() {
    const serviceStatus = await checkServiceStatus(httpFetch);
    if (!isRequestInFlight && serviceStatus.authorized === false) {
      notifications.show({
        state: "warning",
        message: UI_MESSAGES.authorizationPending,
        autoHideMs: NOTIFICATION_DURATIONS.persistent,
        dismissible: true
      });
    }
  }

  async function handleRefreshRequest() {
    if (isRequestInFlight) {
      return null;
    }

    isRequestInFlight = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    setReloadButtonVisible(false);
    setButtonState("loading", LOADING_BUTTON_LABEL);
    notifications.show({
      state: "loading",
      message: UI_MESSAGES.loading,
      autoHideMs: NOTIFICATION_DURATIONS.persistent,
      dismissible: false
    });

    try {
      const outcome = await requestPowerBiRefresh(httpFetch);
      setButtonState(outcome.state, DEFAULT_BUTTON_LABEL);
      notifications.show({
        state: outcome.state,
        message: outcome.message,
        autoHideMs: resolveAutoHideDuration(outcome),
        dismissible: outcome.dismissible
      });
      setReloadButtonVisible(outcome.accepted);
      return outcome;
    } finally {
      isRequestInFlight = false;
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  function handleReloadReport() {
    if (!reportFrame || !originalReportUrl) {
      return false;
    }

    // Reassigning the original src triggers a fresh iframe navigation without
    // mutating the report URL or adding extra query parameters.
    reportFrame.src = originalReportUrl;
    setReloadButtonVisible(false);
    setButtonState("idle", DEFAULT_BUTTON_LABEL);
    notifications.show({
      state: "info",
      message: UI_MESSAGES.reloaded,
      autoHideMs: NOTIFICATION_DURATIONS.reload,
      dismissible: false
    });

    return true;
  }

  button.addEventListener("click", handleRefreshRequest);

  if (reloadButton) {
    reloadButton.addEventListener("click", handleReloadReport);
  }

  return {
    initialize,
    handleRefreshRequest,
    handleReloadReport,
    hideNotification: notifications.hide,
    isBusy: () => isRequestInFlight
  };
}

let isBootstrapped = false;

export function bootstrap() {
  if (isBootstrapped || typeof document === "undefined") {
    return null;
  }

  const button = document.getElementById("refresh-button");
  const statusElement = document.getElementById("refresh-status");
  const statusTextElement = document.getElementById("refresh-status-text");
  const statusCloseButton = document.getElementById("refresh-status-close");
  const reloadButton = document.getElementById("reload-button");
  const reportFrame = document.getElementById("report-frame");

  if (!button || !statusElement) {
    return null;
  }

  isBootstrapped = true;

  const controller = createAppController({
    button,
    statusElement,
    statusTextElement,
    statusCloseButton,
    reloadButton,
    reportFrame
  });

  controller.initialize();
  return controller;
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
}
