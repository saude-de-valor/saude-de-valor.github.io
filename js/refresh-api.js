export const API_BASE_URL = "https://saude-de-valor-refresh.yatosama924.workers.dev";
export const STATUS_ENDPOINT = `${API_BASE_URL}/api/status`;
export const REFRESH_ENDPOINT = `${API_BASE_URL}/api/refresh`;

export const API_MESSAGES = {
  accepted:
    "Solicitação enviada com sucesso. A atualização pode levar alguns minutos.",
  invalidResponse:
    "Resposta inesperada do serviço de atualização. Não foi possível confirmar se a solicitação foi aceita.",
  unauthorized:
    "Não foi possível solicitar a atualização: a autorização Microsoft do serviço não está configurada ou é inválida.",
  forbidden: "Solicitação não autorizada pelo serviço de atualização.",
  rateLimited:
    "Limite diário atingido. Você poderá solicitar uma nova atualização amanhã.",
  serverError:
    "Erro interno no serviço de atualização. Tente novamente mais tarde.",
  serviceUnavailable:
    "Serviço de atualização temporariamente indisponível. Tente novamente em instantes.",
  networkError:
    "Falha de conexão ao contactar o serviço de atualização. Verifique sua internet e tente novamente."
};

/**
 * Parses a response body as JSON without throwing on empty or non-JSON payloads.
 *
 * @param {Response} response
 * @returns {Promise<object | null>}
 */
export async function parseJsonSafely(response) {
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
 * Maps an HTTP status code and parsed JSON payload from POST /api/refresh to a predictable result.
 * Only HTTP 202 with payload.success === true is treated as an accepted refresh request.
 * HTTP 202 confirms acceptance for processing, not completion of the dataset refresh.
 *
 * @param {number} statusCode
 * @param {object | null} payload
 * @returns {{
 *   state: "success" | "error",
 *   message: string,
 *   accepted: boolean,
 *   persistent: boolean,
 *   dismissible: boolean
 * }}
 */
export function buildRefreshOutcome(statusCode, payload) {
  if (statusCode === 202) {
    if (payload && payload.success === true) {
      return {
        state: "success",
        message: API_MESSAGES.accepted,
        accepted: true,
        persistent: false,
        dismissible: false
      };
    }

    return {
      state: "error",
      message: API_MESSAGES.invalidResponse,
      accepted: false,
      persistent: false,
      dismissible: true
    };
  }

  switch (statusCode) {
    case 401:
      return {
        state: "error",
        message: API_MESSAGES.unauthorized,
        accepted: false,
        persistent: true,
        dismissible: true
      };
    case 403:
      return {
        state: "error",
        message: API_MESSAGES.forbidden,
        accepted: false,
        persistent: true,
        dismissible: true
      };
    case 429:
      return {
        state: "error",
        message: API_MESSAGES.rateLimited,
        accepted: false,
        persistent: true,
        dismissible: true
      };
    case 500:
      return {
        state: "error",
        message: API_MESSAGES.serverError,
        accepted: false,
        persistent: false,
        dismissible: true
      };
    case 503:
      return {
        state: "error",
        message: API_MESSAGES.serviceUnavailable,
        accepted: false,
        persistent: false,
        dismissible: true
      };
    default:
      return {
        state: "error",
        message: `Não foi possível solicitar a atualização (HTTP ${statusCode}). Tente novamente mais tarde.`,
        accepted: false,
        persistent: false,
        dismissible: true
      };
  }
}

/**
 * Performs a single, non-blocking check against GET /api/status.
 * Returns { authorized: null } when the service is unreachable or the payload is invalid.
 *
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ authorized: boolean | null }>}
 */
export async function checkServiceStatus(fetchFn = globalThis.fetch.bind(globalThis)) {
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
 * Sends a single POST /api/refresh request to the Cloudflare Worker.
 * Never throws on HTTP or network errors; always returns a structured outcome.
 *
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{
 *   state: "success" | "error",
 *   message: string,
 *   accepted: boolean,
 *   persistent: boolean,
 *   dismissible: boolean
 * }>}
 */
export async function requestPowerBiRefresh(fetchFn = globalThis.fetch.bind(globalThis)) {
  try {
    const response = await fetchFn(REFRESH_ENDPOINT, {
      method: "POST"
    });

    const payload = await parseJsonSafely(response);
    return buildRefreshOutcome(response.status, payload);
  } catch {
    return {
      state: "error",
      message: API_MESSAGES.networkError,
      accepted: false,
      persistent: false,
      dismissible: false
    };
  }
}
