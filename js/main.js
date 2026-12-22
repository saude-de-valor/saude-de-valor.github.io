import { API_MESSAGES, checkServiceStatus, requestPowerBiRefresh } from "./refresh-api.js";
import { NOTIFICATION_DURATIONS, createNotificationManager } from "./notifications.js";

export const DEFAULT_BUTTON_LABEL = "Solicitar atualização";
export const LOADING_BUTTON_LABEL = "Enviando...";

export const UI_MESSAGES = {
  loading: "Enviando solicitação de atualização ao Power BI...",
  reloaded:
    "Relatório recarregado. Se os dados ainda não mudaram, aguarde mais alguns minutos e recarregue novamente.",
  authorizationPending:
    "O serviço de atualização está aguardando autorização do proprietário.",
  statusUnavailable:
    "Não foi possível consultar o serviço de atualização. Tente novamente em instantes.",
  quotaUnavailableBadge: "Serviço indisponível",
  limitReachedBadge: "Limite diário atingido"
};

/**
 * Formats an ISO-8601 nextResetAt timestamp in America/Recife (-03:00)
 * into a concise human-readable string (e.g. "00:00 de 23/12 (horário de Recife)").
 *
 * @param {string | null | undefined} nextResetAt
 * @returns {string | null}
 */
export function formatNextResetLabel(nextResetAt) {
  if (typeof nextResetAt !== "string") {
    return null;
  }

  const match = nextResetAt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match) {
    return null;
  }

  const [, , month, day, hours, minutes] = match;
  return `${hours}:${minutes} de ${day}/${month} (horário de Recife)`;
}

/**
 * Formats a compact renewal label for inline display in desktop and mobile toolbars
 * (e.g. "Renova às 00:00 (Recife)").
 *
 * @param {string | null | undefined} nextResetAt
 * @returns {string | null}
 */
export function formatShortResetLabel(nextResetAt) {
  if (typeof nextResetAt !== "string") {
    return null;
  }

  const match = nextResetAt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match) {
    return null;
  }

  const [, , , , hours, minutes] = match;
  return `Renova às ${hours}:${minutes} (Recife)`;
}

/**
 * Builds a clear daily limit message enriched with the renewal time when available.
 *
 * @param {string | null | undefined} nextResetAt
 * @returns {string}
 */
export function formatLimitReachedMessage(nextResetAt) {
  const resetLabel = formatNextResetLabel(nextResetAt);
  if (resetLabel) {
    return `Limite diário de solicitações atingido. Nova cota disponível às ${resetLabel}.`;
  }
  return API_MESSAGES.rateLimited;
}

/**
 * Computes UI display labels, progress percentage, and state from usage metrics.
 *
 * @param {{
 *   dailyLimit: number,
 *   used: number,
 *   available: number,
 *   nextResetAt?: string | null
 * }} usage
 */
export function buildQuotaDisplay(usage) {
  const percentage = Math.min(
    100,
    Math.max(0, Math.round((usage.used / usage.dailyLimit) * 100))
  );
  const isLimitReached = usage.available <= 0;
  const resetLabel = formatNextResetLabel(usage.nextResetAt);
  const shortResetText = formatShortResetLabel(usage.nextResetAt) || "";
  const usedText = `${usage.used}/${usage.dailyLimit} usadas`;

  if (isLimitReached) {
    const tooltip = resetLabel
      ? `Limite diário de ${usage.dailyLimit} solicitações atingido. Próxima renovação às ${resetLabel}.`
      : `Limite diário de ${usage.dailyLimit} solicitações atingido.`;

    return {
      state: "exhausted",
      isLimitReached: true,
      percentage,
      availableText: UI_MESSAGES.limitReachedBadge,
      usedText,
      resetText: shortResetText,
      tooltip
    };
  }

  const availableText =
    usage.available === 1
      ? "1 solicitação disponível"
      : `${usage.available} solicitações disponíveis`;
  const state = usage.available <= 2 ? "warning" : "normal";
  const tooltip = resetLabel
    ? `${usage.available} de ${usage.dailyLimit} solicitações disponíveis hoje. Próxima renovação às ${resetLabel}.`
    : `${usage.available} de ${usage.dailyLimit} solicitações disponíveis hoje.`;

  return {
    state,
    isLimitReached: false,
    percentage,
    availableText,
    usedText,
    resetText: shortResetText,
    tooltip
  };
}

/**
 * Coordinates toolbar actions, Power BI refresh requests, daily usage display,
 * explicit iframe reloads, visibility re-checks, and status notifications.
 *
 * @param {object} options
 * @param {HTMLButtonElement} options.button
 * @param {HTMLElement} options.statusElement
 * @param {HTMLElement | null} [options.statusTextElement]
 * @param {HTMLButtonElement | null} [options.statusCloseButton]
 * @param {HTMLButtonElement | null} [options.reloadButton]
 * @param {HTMLIFrameElement | null} [options.reportFrame]
 * @param {HTMLElement | null} [options.labelElement]
 * @param {HTMLElement | null} [options.quotaElement]
 * @param {HTMLElement | null} [options.quotaAvailableElement]
 * @param {HTMLElement | null} [options.quotaSeparatorElement]
 * @param {HTMLElement | null} [options.quotaUsedElement]
 * @param {HTMLElement | null} [options.quotaMetaElement]
 * @param {HTMLElement | null} [options.quotaBarElement]
 * @param {HTMLElement | null} [options.quotaFillElement]
 * @param {HTMLElement | null} [options.quotaResetElement]
 * @param {Document | null} [options.documentObj]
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
  quotaElement = null,
  quotaAvailableElement = null,
  quotaSeparatorElement = null,
  quotaUsedElement = null,
  quotaMetaElement = null,
  quotaBarElement = null,
  quotaFillElement = null,
  quotaResetElement = null,
  documentObj = typeof document !== "undefined" ? document : null,
  fetchFn,
  setTimeoutFn,
  clearTimeoutFn
}) {
  const httpFetch = fetchFn || globalThis.fetch.bind(globalThis);
  const buttonLabel = labelElement || button.querySelector(".refresh-button-label");
  const resolvedQuotaAvailable =
    quotaAvailableElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-available") : null);
  const resolvedQuotaSeparator =
    quotaSeparatorElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-separator") : null);
  const resolvedQuotaUsed =
    quotaUsedElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-used") : null);
  const resolvedQuotaMeta =
    quotaMetaElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-meta") : null);
  const resolvedQuotaBar =
    quotaBarElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-bar") : null);
  const resolvedQuotaFill =
    quotaFillElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-fill") : null);
  const resolvedQuotaReset =
    quotaResetElement ||
    (quotaElement ? quotaElement.querySelector(".refresh-quota-reset") : null);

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
  let isStatusCheckInFlight = false;
  let currentUsage = null;
  let hasNotifiedUnavailable = false;
  let hasNotifiedLimitOnStatus = false;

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

  function applyUnavailableToUi() {
    if (currentUsage !== null || !quotaElement) {
      return;
    }

    quotaElement.hidden = false;
    quotaElement.dataset.state = "unavailable";
    quotaElement.setAttribute("title", UI_MESSAGES.statusUnavailable);

    if (resolvedQuotaAvailable) {
      resolvedQuotaAvailable.textContent = UI_MESSAGES.quotaUnavailableBadge;
    }
    if (resolvedQuotaSeparator) {
      resolvedQuotaSeparator.hidden = true;
    }
    if (resolvedQuotaUsed) {
      resolvedQuotaUsed.textContent = "";
      resolvedQuotaUsed.hidden = true;
    }
    if (resolvedQuotaMeta) {
      resolvedQuotaMeta.hidden = true;
    }
    if (resolvedQuotaBar) {
      resolvedQuotaBar.hidden = true;
    }
    if (resolvedQuotaReset) {
      resolvedQuotaReset.textContent = "";
      resolvedQuotaReset.hidden = true;
    }
  }

  function applyUsageToUi(usage) {
    if (!usage) {
      return;
    }

    currentUsage = usage;
    const display = buildQuotaDisplay(usage);

    if (quotaElement) {
      quotaElement.hidden = false;
      quotaElement.dataset.state = display.state;
      quotaElement.setAttribute("title", display.tooltip);
    }

    if (resolvedQuotaAvailable) {
      resolvedQuotaAvailable.textContent = display.availableText;
    }

    if (resolvedQuotaSeparator) {
      resolvedQuotaSeparator.hidden = false;
    }

    if (resolvedQuotaUsed) {
      resolvedQuotaUsed.textContent = display.usedText;
      resolvedQuotaUsed.hidden = false;
    }

    if (resolvedQuotaMeta) {
      resolvedQuotaMeta.hidden = false;
    }

    if (resolvedQuotaBar) {
      resolvedQuotaBar.hidden = false;
      resolvedQuotaBar.setAttribute("aria-valuemax", String(usage.dailyLimit));
      resolvedQuotaBar.setAttribute("aria-valuenow", String(usage.used));
      resolvedQuotaBar.setAttribute(
        "aria-valuetext",
        display.resetText
          ? `${display.availableText}, ${display.usedText}. ${display.resetText}`
          : `${display.availableText}, ${display.usedText}`
      );
    }

    if (resolvedQuotaFill && resolvedQuotaFill.style) {
      resolvedQuotaFill.style.width = `${display.percentage}%`;
    }

    if (resolvedQuotaReset) {
      resolvedQuotaReset.textContent = display.resetText;
      resolvedQuotaReset.hidden = !display.resetText;
    }

    if (!isRequestInFlight) {
      if (display.isLimitReached) {
        button.disabled = true;
        setButtonState("limit-reached", DEFAULT_BUTTON_LABEL);
        button.setAttribute("title", display.tooltip);
        if (quotaElement && typeof button.setAttribute === "function") {
          button.setAttribute("aria-describedby", "refresh-quota");
        }
      } else {
        button.disabled = false;
        if (button.dataset.state === "limit-reached") {
          setButtonState("idle", DEFAULT_BUTTON_LABEL);
        }
        button.removeAttribute("title");
        if (typeof button.removeAttribute === "function") {
          button.removeAttribute("aria-describedby");
        }
      }
    }
  }

  async function refreshStatus() {
    if (isStatusCheckInFlight) {
      return null;
    }

    isStatusCheckInFlight = true;
    try {
      const serviceStatus = await checkServiceStatus(httpFetch);

      if (!serviceStatus.ok) {
        applyUnavailableToUi();
        if (!isRequestInFlight && !hasNotifiedUnavailable) {
          hasNotifiedUnavailable = true;
          notifications.show({
            state: "warning",
            message: UI_MESSAGES.statusUnavailable,
            autoHideMs: NOTIFICATION_DURATIONS.transientError,
            dismissible: true,
            assertive: false
          });
        }
        return serviceStatus;
      }

      hasNotifiedUnavailable = false;

      if (serviceStatus.usage) {
        const wasLimitReached = Boolean(currentUsage && currentUsage.available <= 0);
        applyUsageToUi(serviceStatus.usage);

        if (serviceStatus.usage.available > 0) {
          hasNotifiedLimitOnStatus = false;
          if (wasLimitReached && !isRequestInFlight) {
            notifications.hide();
          }
        }
      }

      if (!isRequestInFlight) {
        if (serviceStatus.authorized === false) {
          notifications.show({
            state: "warning",
            message: UI_MESSAGES.authorizationPending,
            autoHideMs: NOTIFICATION_DURATIONS.persistent,
            dismissible: true,
            assertive: true
          });
        } else if (serviceStatus.usage && serviceStatus.usage.available <= 0) {
          if (!hasNotifiedLimitOnStatus) {
            hasNotifiedLimitOnStatus = true;
            notifications.show({
              state: "warning",
              message: formatLimitReachedMessage(serviceStatus.usage.nextResetAt),
              autoHideMs: NOTIFICATION_DURATIONS.persistent,
              dismissible: true,
              assertive: false
            });
          }
        }
      }

      return serviceStatus;
    } finally {
      isStatusCheckInFlight = false;
    }
  }

  async function initialize() {
    return refreshStatus();
  }

  async function handleRefreshRequest() {
    if (isRequestInFlight) {
      return null;
    }

    if (currentUsage && currentUsage.available <= 0) {
      notifications.show({
        state: "error",
        message: formatLimitReachedMessage(currentUsage.nextResetAt),
        autoHideMs: NOTIFICATION_DURATIONS.persistent,
        dismissible: true,
        assertive: true
      });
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
      dismissible: false,
      assertive: false
    });

    try {
      const outcome = await requestPowerBiRefresh(httpFetch);
      setButtonState(outcome.state, DEFAULT_BUTTON_LABEL);

      if (outcome.usage) {
        hasNotifiedUnavailable = false;
        applyUsageToUi(outcome.usage);
      }

      const finalMessage =
        outcome.message === API_MESSAGES.rateLimited && currentUsage
          ? formatLimitReachedMessage(currentUsage.nextResetAt)
          : outcome.message;

      notifications.show({
        state: outcome.state,
        message: finalMessage,
        autoHideMs: resolveAutoHideDuration(outcome),
        dismissible: outcome.dismissible,
        assertive: Boolean(outcome.assertive)
      });
      setReloadButtonVisible(outcome.accepted);
      return outcome;
    } finally {
      isRequestInFlight = false;
      button.removeAttribute("aria-busy");

      if (currentUsage && currentUsage.available <= 0) {
        const display = buildQuotaDisplay(currentUsage);
        button.disabled = true;
        setButtonState("limit-reached", DEFAULT_BUTTON_LABEL);
        button.setAttribute("title", display.tooltip);
        if (quotaElement && typeof button.setAttribute === "function") {
          button.setAttribute("aria-describedby", "refresh-quota");
        }
      } else {
        button.disabled = false;
        button.removeAttribute("title");
        if (typeof button.removeAttribute === "function") {
          button.removeAttribute("aria-describedby");
        }
      }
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

    if (currentUsage && currentUsage.available <= 0) {
      setButtonState("limit-reached", DEFAULT_BUTTON_LABEL);
    } else {
      setButtonState("idle", DEFAULT_BUTTON_LABEL);
    }

    notifications.show({
      state: "info",
      message: UI_MESSAGES.reloaded,
      autoHideMs: NOTIFICATION_DURATIONS.reload,
      dismissible: true,
      assertive: false
    });

    return true;
  }

  function handleVisibilityChange() {
    if (!documentObj || documentObj.visibilityState !== "visible") {
      return null;
    }
    if (isRequestInFlight) {
      return null;
    }
    return refreshStatus();
  }

  button.addEventListener("click", handleRefreshRequest);

  if (reloadButton) {
    reloadButton.addEventListener("click", handleReloadReport);
  }

  if (documentObj && typeof documentObj.addEventListener === "function") {
    documentObj.addEventListener("visibilitychange", handleVisibilityChange);
  }

  return {
    initialize,
    refreshStatus,
    handleRefreshRequest,
    handleReloadReport,
    handleVisibilityChange,
    hideNotification: notifications.hide,
    isBusy: () => isRequestInFlight,
    getUsage: () => currentUsage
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
  const quotaElement = document.getElementById("refresh-quota");
  const quotaAvailableElement = document.getElementById("refresh-quota-available");
  const quotaSeparatorElement = document.getElementById("refresh-quota-separator");
  const quotaUsedElement = document.getElementById("refresh-quota-used");
  const quotaMetaElement = document.getElementById("refresh-quota-meta");
  const quotaBarElement = document.getElementById("refresh-quota-bar");
  const quotaFillElement = document.getElementById("refresh-quota-fill");
  const quotaResetElement = document.getElementById("refresh-quota-reset");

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
    reportFrame,
    quotaElement,
    quotaAvailableElement,
    quotaSeparatorElement,
    quotaUsedElement,
    quotaMetaElement,
    quotaBarElement,
    quotaFillElement,
    quotaResetElement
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
