export const API_BASE_URL = "https://saude-de-valor-refresh.yatosama924.workers.dev";
export const STATUS_ENDPOINT = `${API_BASE_URL}/api/status`;
export const REFRESH_ENDPOINT = `${API_BASE_URL}/api/refresh`;

export const API_MESSAGES = {
  accepted:
    'Solicitação aceita pelo Power BI. Aguarde alguns minutos para o processamento concluir e depois clique em "Recarregar relatório".',
  invalidResponse:
    "Resposta inesperada do serviço de atualização. Não foi possível confirmar se a solicitação foi aceita.",
  unauthorized:
    "Não foi possível solicitar a atualização: a autorização Microsoft do serviço não está configurada ou é inválida.",
  forbidden: "Solicitação não autorizada pelo serviço de atualização.",
  conflict:
    "Já existe uma atualização em andamento. Aguarde alguns instantes e tente novamente.",
  rateLimited:
    "Limite diário de solicitações atingido. Você poderá solicitar novamente após a renovação diária.",
  uncertain:
    "Não foi possível confirmar se o Power BI aceitou a solicitação. A cota foi reservada por segurança até a próxima verificação.",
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
 * Extracts and validates daily refresh usage metrics from a Worker JSON payload.
 * Returns null when the payload does not include valid usage fields.
 *
 * @param {object | null} payload
 * @returns {{
 *   dailyLimit: number,
 *   used: number,
 *   available: number,
 *   usageDate: string | null,
 *   nextResetAt: string | null,
 *   inProgress: boolean
 * } | null}
 */
export function parseUsageFromPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const { dailyLimit, used, available } = payload;
  if (
    typeof dailyLimit !== "number" ||
    !Number.isFinite(dailyLimit) ||
    dailyLimit <= 0 ||
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof available !== "number" ||
    !Number.isFinite(available) ||
    available < 0
  ) {
    return null;
  }

  return {
    dailyLimit,
    used,
    available,
    usageDate: typeof payload.usageDate === "string" ? payload.usageDate : null,
    nextResetAt: typeof payload.nextResetAt === "string" ? payload.nextResetAt : null,
    inProgress: Boolean(payload.inProgress)
  };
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
 *   dismissible: boolean,
 *   usage: ReturnType<typeof parseUsageFromPayload>
 * }}
 */
export function buildRefreshOutcome(statusCode, payload) {
  const usage = parseUsageFromPayload(payload);

  if (statusCode === 202) {
    if (payload && payload.success === true) {
      return {
        state: "success",
        message: API_MESSAGES.accepted,
        accepted: true,
        persistent: false,
        dismissible: true,
        assertive: false,
        usage
      };
    }

    return {
      state: "error",
      message: API_MESSAGES.invalidResponse,
      accepted: false,
      persistent: false,
      dismissible: true,
      assertive: false,
      usage
    };
  }

  switch (statusCode) {
    case 401:
      return {
        state: "error",
        message: API_MESSAGES.unauthorized,
        accepted: false,
        persistent: true,
        dismissible: true,
        assertive: true,
        usage
      };
    case 403:
      return {
        state: "error",
        message: API_MESSAGES.forbidden,
        accepted: false,
        persistent: true,
        dismissible: true,
        assertive: true,
        usage
      };
    case 409:
      return {
        state: "error",
        message: API_MESSAGES.conflict,
        accepted: false,
        persistent: false,
        dismissible: true,
        assertive: false,
        usage
      };
    case 429:
      return {
        state: "error",
        message: API_MESSAGES.rateLimited,
        accepted: false,
        persistent: true,
        dismissible: true,
        assertive: true,
        usage
      };
    case 500:
      return {
        state: "error",
        message: API_MESSAGES.serverError,
        accepted: false,
        persistent: false,
        dismissible: true,
        assertive: false,
        usage
      };
    case 503:
      if (payload && payload.uncertain === true) {
        return {
          state: "error",
          message: API_MESSAGES.uncertain,
          accepted: false,
          persistent: true,
          dismissible: true,
          assertive: true,
          usage
        };
      }

      return {
        state: "error",
        message: API_MESSAGES.serviceUnavailable,
        accepted: false,
        persistent: false,
        dismissible: true,
        assertive: false,
        usage
      };
    default:
      return {
        state: "error",
        message: `Não foi possível solicitar a atualização (HTTP ${statusCode}). Tente novamente mais tarde.`,
        accepted: false,
        persistent: false,
        dismissible: true,
        assertive: false,
        usage
      };
  }
}

/**
 * Performs a single, non-blocking check against GET /api/status.
 * Returns { ok: false, authorized: null, usage: null } when the service is unreachable
 * or the payload is invalid.
 *
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{
 *   ok: boolean,
 *   authorized: boolean | null,
 *   usage: ReturnType<typeof parseUsageFromPayload>
 * }>}
 */
export async function checkServiceStatus(fetchFn = globalThis.fetch.bind(globalThis)) {
  try {
    const response = await fetchFn(STATUS_ENDPOINT, {
      method: "GET"
    });

    if (!response.ok) {
      return { ok: false, authorized: null, usage: null };
    }

    const payload = await parseJsonSafely(response);
    if (!payload) {
      return { ok: false, authorized: null, usage: null };
    }

    return {
      ok: true,
      authorized: typeof payload.authorized === "boolean" ? payload.authorized : null,
      usage: parseUsageFromPayload(payload)
    };
  } catch {
    return { ok: false, authorized: null, usage: null };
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
 *   dismissible: boolean,
 *   assertive: boolean,
 *   usage: ReturnType<typeof parseUsageFromPayload>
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
      dismissible: true,
      assertive: false,
      usage: null
    };
  }
}
