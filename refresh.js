(function (globalScope) {
  "use strict";

  const API_BASE_URL = "https://saude-de-valor-refresh.yatosama924.workers.dev";
  const STATUS_ENDPOINT = `${API_BASE_URL}/api/status`;
  const REFRESH_ENDPOINT = `${API_BASE_URL}/api/refresh`;

  const DEFAULT_BUTTON_LABEL = "Solicitar atualização";
  const LOADING_BUTTON_LABEL = "Solicitando...";

  const STATUS_MESSAGES = {
    loading: "Enviando solicitação de atualização ao Power BI...",
    accepted:
      "Solicitação recebida! O Power BI iniciou o processamento da atualização. Os dados podem levar alguns minutos para atualizar no painel.",
    unauthorized:
      "Não foi possível solicitar a atualização: a autorização Microsoft do serviço não está configurada ou é inválida.",
    forbidden: "Solicitação não autorizada pelo serviço de atualização.",
    rateLimited:
      "Limite de solicitações atingido no momento. Aguarde alguns minutos e tente novamente.",
    serverError:
      "Erro interno no serviço de atualização. Tente novamente mais tarde.",
    serviceUnavailable:
      "Serviço de atualização temporariamente indisponível. Tente novamente em instantes.",
    networkError:
      "Falha de conexão ao contactar o serviço de atualização. Verifique sua internet e tente novamente.",
    authorizationPending:
      "O serviço de atualização está aguardando autorização do proprietário."
  };

  /**
   * Parses a response body as JSON without throwing on empty or non-JSON payloads.
   *
   * @param {Response} response
   * @returns {Promise<object | null>}
   */
  async function parseJsonSafely(response) {
    try {
      const rawText = await response.text();
      if (!rawText || !rawText.trim()) {
        return null;
      }

      const parsed = JSON.parse(rawText);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Maps an HTTP status code from POST /api/refresh to a UI state and message.
   * HTTP 202 means the request was accepted for processing, not that refresh finished.
   *
   * @param {number} statusCode
   * @returns {{ state: "success" | "error", message: string }}
   */
  function buildRefreshOutcome(statusCode) {
    if (statusCode === 202) {
      return {
        state: "success",
        message: STATUS_MESSAGES.accepted
      };
    }

    switch (statusCode) {
      case 401:
        return { state: "error", message: STATUS_MESSAGES.unauthorized };
      case 403:
        return { state: "error", message: STATUS_MESSAGES.forbidden };
      case 429:
        return { state: "error", message: STATUS_MESSAGES.rateLimited };
      case 500:
        return { state: "error", message: STATUS_MESSAGES.serverError };
      case 503:
        return { state: "error", message: STATUS_MESSAGES.serviceUnavailable };
      default:
        return {
          state: "error",
          message: `Não foi possível solicitar a atualização (HTTP ${statusCode}). Tente novamente mais tarde.`
        };
    }
  }

  /**
   * Performs a single, non-blocking check against GET /api/status on page load.
   * Only surfaces a warning when the backend explicitly reports authorized === false.
   *
   * @param {typeof fetch} fetchFn
   * @returns {Promise<{ authorized: boolean | null }>}
   */
  async function checkServiceStatus(fetchFn) {
    try {
      const response = await fetchFn(STATUS_ENDPOINT, {
        method: "GET"
      });

      if (!response.ok) {
        return { authorized: null };
      }

      const payload = await parseJsonSafely(response);
      if (payload && typeof payload.authorized === "boolean") {
        return { authorized: payload.authorized };
      }

      return { authorized: null };
    } catch {
      return { authorized: null };
    }
  }

  /**
   * Creates the UI controller that coordinates refresh requests and button states.
   *
   * @param {object} options
   * @param {HTMLButtonElement} options.button
   * @param {HTMLElement} options.statusElement
   * @param {HTMLElement | null} [options.labelElement]
   * @param {typeof fetch} [options.fetchFn]
   */
  function createRefreshController({ button, statusElement, labelElement, fetchFn }) {
    const httpFetch = fetchFn || globalScope.fetch.bind(globalScope);
    const buttonLabel = labelElement || button.querySelector(".refresh-button-label");
    let isRequestInFlight = false;

    function setButtonState(state, labelText) {
      button.dataset.state = state;
      if (buttonLabel) {
        buttonLabel.textContent = labelText;
      } else {
        button.textContent = labelText;
      }
    }

    function showStatus(state, message) {
      statusElement.dataset.state = state;
      statusElement.textContent = message;
      statusElement.hidden = false;
    }

    async function initialize() {
      const serviceStatus = await checkServiceStatus(httpFetch);
      if (!isRequestInFlight && serviceStatus.authorized === false) {
        showStatus("warning", STATUS_MESSAGES.authorizationPending);
      }
    }

    async function handleRefreshRequest() {
      if (isRequestInFlight) {
        return null;
      }

      isRequestInFlight = true;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      setButtonState("loading", LOADING_BUTTON_LABEL);
      showStatus("loading", STATUS_MESSAGES.loading);

      try {
        const response = await httpFetch(REFRESH_ENDPOINT, {
          method: "POST"
        });

        // Consume the body safely so non-JSON responses never cause unhandled errors.
        await parseJsonSafely(response);

        const outcome = buildRefreshOutcome(response.status);
        setButtonState(outcome.state, DEFAULT_BUTTON_LABEL);
        showStatus(outcome.state, outcome.message);
        return outcome;
      } catch {
        const outcome = {
          state: "error",
          message: STATUS_MESSAGES.networkError
        };
        setButtonState(outcome.state, DEFAULT_BUTTON_LABEL);
        showStatus(outcome.state, outcome.message);
        return outcome;
      } finally {
        isRequestInFlight = false;
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }

    button.addEventListener("click", handleRefreshRequest);

    return {
      initialize,
      handleRefreshRequest,
      isBusy: () => isRequestInFlight
    };
  }

  function bootstrap() {
    if (typeof document === "undefined") {
      return;
    }

    const button = document.getElementById("refresh-button");
    const statusElement = document.getElementById("refresh-status");

    if (!button || !statusElement) {
      return;
    }

    const controller = createRefreshController({
      button,
      statusElement
    });

    controller.initialize();
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootstrap);
    } else {
      bootstrap();
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      API_BASE_URL,
      STATUS_ENDPOINT,
      REFRESH_ENDPOINT,
      DEFAULT_BUTTON_LABEL,
      LOADING_BUTTON_LABEL,
      STATUS_MESSAGES,
      parseJsonSafely,
      buildRefreshOutcome,
      checkServiceStatus,
      createRefreshController
    };
  }
})(typeof window !== "undefined" ? window : globalThis);
