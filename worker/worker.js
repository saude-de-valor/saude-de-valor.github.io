const REDIRECT_URI =
  "https://saude-de-valor-refresh.yatosama924.workers.dev/auth/callback";

const SITE_ORIGIN = "https://saude-de-valor.github.io";

const POWER_BI_SCOPE =
  "openid offline_access https://analysis.windows.net/powerbi/api/Dataset.ReadWrite.All";

const POWER_BI_API_SCOPE =
  "https://analysis.windows.net/powerbi/api/Dataset.ReadWrite.All";

const POWER_BI_REFRESH_URL =
  "https://api.powerbi.com/v1.0/myorg/datasets";

export const DAILY_REFRESH_LIMIT = 8;
export const REFERENCE_TIMEZONE = "America/Recife";
const RECIFE_UTC_OFFSET = "-03:00";

// Debounce mínimo (em segundos) entre tentativas de reconciliação de um lock
// in_progress=1. NÃO libera automaticamente por tempo: a liberação só ocorre
// após confirmação explícita do estado no Power BI, sob exclusão mútua no D1.
export const IN_PROGRESS_RECONCILE_DELAY_SECONDS = 30;

// Limites explícitos de duração para chamadas externas dentro da janela de 30s
// do lock/lease (8s + 10s + 6s = 24s < 30s), deixando margem operacional para
// I/O do D1 e overhead do Worker.
export const OAUTH_TOKEN_FETCH_TIMEOUT_MS = 8_000;
export const POWER_BI_POST_FETCH_TIMEOUT_MS = 10_000;
export const POWER_BI_HISTORY_FETCH_TIMEOUT_MS = 6_000;

async function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchFn(url, options);
  }

  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    const signal = AbortSignal.timeout(timeoutMs);
    return fetchFn(url, { ...options, signal });
  }

  const controller = new AbortController();
  const timerId = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, timeoutMs);

  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timerId);
  }
}

function jsonResponse(data, status = 200, origin = null) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };

  if (origin === SITE_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = SITE_ORIGIN;
    headers["Vary"] = "Origin";
  }

  return new Response(JSON.stringify(data), { status, headers });
}

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };

  if (origin === SITE_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = SITE_ORIGIN;
  }

  return headers;
}

function base64UrlEncode(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64Encode(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function base64Decode(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function randomString(length = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return base64UrlEncode(bytes);
}

async function sha256(value) {
  const data = new TextEncoder().encode(value);
  return crypto.subtle.digest("SHA-256", data);
}

async function getEncryptionKey(env) {
  const rawKey = base64Decode(env.TOKEN_ENCRYPTION_KEY);

  if (rawKey.length !== 32) {
    throw new Error("Invalid encryption key. Expected 32 bytes.");
  }

  return crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptToken(token, env) {
  const key = await getEncryptionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(token);

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    data
  );

  return `${base64Encode(iv)}.${base64Encode(new Uint8Array(encrypted))}`;
}

async function decryptToken(value, env) {
  const [encodedIv, encodedData] = value.split(".");

  if (!encodedIv || !encodedData) {
    throw new Error("Invalid encrypted token format.");
  }

  const key = await getEncryptionKey(env);
  const iv = base64Decode(encodedIv);
  const encrypted = base64Decode(encodedData);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    encrypted
  );

  return new TextDecoder().decode(decrypted);
}

function getMicrosoftEndpoints(env) {
  const tenant = encodeURIComponent(env.TENANT_ID);

  return {
    authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
  };
}

export function getRecifeDateInfo(nowMs = Date.now()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: REFERENCE_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(new Date(nowMs));
  const year = Number(parts.find((part) => part.type === "year").value);
  const month = Number(parts.find((part) => part.type === "month").value);
  const day = Number(parts.find((part) => part.type === "day").value);

  const pad = (value) => String(value).padStart(2, "0");
  const dayKey = `${year}-${pad(month)}-${pad(day)}`;

  const nextDayUtc = new Date(Date.UTC(year, month - 1, day + 1));
  const nextDayKey = `${nextDayUtc.getUTCFullYear()}-${pad(
    nextDayUtc.getUTCMonth() + 1
  )}-${pad(nextDayUtc.getUTCDate())}`;

  return {
    dayKey,
    nextResetAt: `${nextDayKey}T00:00:00${RECIFE_UTC_OFFSET}`,
  };
}

export function buildUsagePayload(controlRow, dateInfo, dailyLimit = DAILY_REFRESH_LIMIT) {
  const isSameDay = Boolean(controlRow && controlRow.day_key === dateInfo.dayKey);
  const used = isSameDay ? Math.max(0, Number(controlRow.daily_count) || 0) : 0;
  const available = Math.max(0, dailyLimit - used);
  const inProgress = Boolean(controlRow && Number(controlRow.in_progress) === 1);

  return {
    dailyLimit,
    used,
    available,
    usageDate: dateInfo.dayKey,
    nextResetAt: dateInfo.nextResetAt,
    inProgress,
  };
}

function isPowerBiRefreshActive(entry) {
  if (!entry || typeof entry !== "object") {
    return false;
  }

  const normalizedStatus =
    typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";

  if (normalizedStatus === "unknown" || normalizedStatus === "inprogress") {
    return true;
  }

  if (
    normalizedStatus === "completed" ||
    normalizedStatus === "failed" ||
    normalizedStatus === "disabled" ||
    normalizedStatus === "cancelled"
  ) {
    return false;
  }

  return !entry.endTime;
}

export function extractPowerBiRequestId(response) {
  if (!response || !response.headers || typeof response.headers.get !== "function") {
    return null;
  }

  const directId =
    response.headers.get("requestid") ||
    response.headers.get("x-ms-request-id");
  if (typeof directId === "string" && directId.trim()) {
    return directId.trim().toLowerCase();
  }

  const location = response.headers.get("location");
  if (typeof location === "string" && location.trim()) {
    const match = location.trim().match(/\/refreshes\/([^/?#]+)$/i);
    if (match && match[1]) {
      return match[1].trim().toLowerCase();
    }
  }

  return null;
}

export function isRefreshMatchingAttempt(
  entry,
  { attemptStartedAtMs, requestId = null }
) {
  if (!entry || typeof entry !== "object") {
    return false;
  }

  // Nunca considerar uma atualização iniciada antes da tentativa atual
  // como confirmação desta tentativa (sem janela retroativa de tolerância).
  if (typeof entry.startTime !== "string") {
    return false;
  }

  const parsedStart = Date.parse(entry.startTime);
  if (Number.isNaN(parsedStart) || parsedStart < attemptStartedAtMs) {
    return false;
  }

  // Sem requestId retornado pela API nesta tentativa e correspondente ao histórico,
  // não há correlação inequívoca: manter comportamento conservador.
  if (typeof requestId !== "string" || !requestId.trim()) {
    return false;
  }

  if (typeof entry.requestId !== "string" || !entry.requestId.trim()) {
    return false;
  }

  return entry.requestId.trim().toLowerCase() === requestId.trim().toLowerCase();
}

async function readRefreshControl(env) {
  return env.DB.prepare(`
    SELECT day_key, daily_count, in_progress, updated_at
    FROM refresh_control
    WHERE id = 1
  `).first();
}

async function safeReadRefreshControl(env) {
  try {
    return await readRefreshControl(env);
  } catch {
    return null;
  }
}

async function ensureRefreshControlRow(env, dayKey, nowSec) {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO refresh_control (
      id,
      day_key,
      daily_count,
      in_progress,
      updated_at
    )
    VALUES (1, ?, 0, 0, ?)
  `).bind(dayKey, nowSec).run();
}

async function acquireRefreshSlot(env, dayKey, nowSec, dailyLimit) {
  return env.DB.prepare(`
    UPDATE refresh_control
    SET
      daily_count = CASE WHEN day_key = ? THEN daily_count + 1 ELSE 1 END,
      day_key = ?,
      in_progress = 1,
      updated_at = ?
    WHERE id = 1
      AND in_progress = 0
      AND (day_key != ? OR daily_count < ?)
    RETURNING day_key, daily_count, in_progress, updated_at
  `)
    .bind(dayKey, dayKey, nowSec, dayKey, dailyLimit)
    .first();
}

async function claimReconciliationLease(
  env,
  expectedUpdatedAt,
  nowSec,
  reconcileDelaySeconds
) {
  return env.DB.prepare(`
    UPDATE refresh_control
    SET updated_at = ?
    WHERE id = 1
      AND in_progress = 1
      AND updated_at = ?
      AND (? - updated_at) >= ?
    RETURNING day_key, daily_count, in_progress, updated_at
  `)
    .bind(nowSec, expectedUpdatedAt, nowSec, reconcileDelaySeconds)
    .first();
}

async function releaseInProgressKeepingCount(env, expectedUpdatedAt, nowSec) {
  return env.DB.prepare(`
    UPDATE refresh_control
    SET
      in_progress = 0,
      updated_at = ?
    WHERE id = 1
      AND in_progress = 1
      AND updated_at = ?
    RETURNING day_key, daily_count, in_progress, updated_at
  `)
    .bind(nowSec, expectedUpdatedAt)
    .first();
}

async function rollbackReservedSlot(env, reservedDayKey, expectedUpdatedAt, nowSec) {
  return env.DB.prepare(`
    UPDATE refresh_control
    SET
      daily_count = CASE
        WHEN day_key = ? AND daily_count > 0 THEN daily_count - 1
        ELSE daily_count
      END,
      in_progress = 0,
      updated_at = ?
    WHERE id = 1
      AND in_progress = 1
      AND updated_at = ?
    RETURNING day_key, daily_count, in_progress, updated_at
  `)
    .bind(reservedDayKey, nowSec, expectedUpdatedAt)
    .first();
}

async function exchangeCode(code, verifier, env, fetchFn) {
  const endpoints = getMicrosoftEndpoints(env);

  const body = new URLSearchParams({
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    scope: POWER_BI_SCOPE,
  });

  const response = await fetchFn(endpoints.token, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.error_description || data.error || "Microsoft authorization failed."
    );
  }

  return data;
}

async function refreshMicrosoftToken(refreshToken, env, fetchFn, timeoutMs) {
  const endpoints = getMicrosoftEndpoints(env);

  const body = new URLSearchParams({
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: POWER_BI_API_SCOPE,
  });

  const response = await fetchWithTimeout(
    fetchFn,
    endpoints.token,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
    timeoutMs
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.error_description || data.error || "Microsoft token renewal failed."
    );
  }

  return data;
}

async function saveRefreshToken(tokenData, env, nowFn) {
  if (!tokenData.refresh_token) {
    throw new Error("Microsoft did not return a refresh token.");
  }

  const encryptedToken = await encryptToken(
    tokenData.refresh_token,
    env
  );

  const nowSec = Math.floor(nowFn() / 1000);
  const expiresAt = nowSec + (tokenData.expires_in || 3600);

  await env.DB.prepare(`
    INSERT INTO oauth_tokens (
      id,
      encrypted_refresh_token,
      expires_at,
      updated_at
    )
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      encrypted_refresh_token = excluded.encrypted_refresh_token,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `).bind(
    encryptedToken,
    expiresAt,
    nowSec
  ).run();
}

async function obtainAccessToken(tokenRecord, env, fetchFn, nowFn, timeoutMs) {
  const currentRefreshToken = await decryptToken(
    tokenRecord.encrypted_refresh_token,
    env
  );

  const tokenData = await refreshMicrosoftToken(
    currentRefreshToken,
    env,
    fetchFn,
    timeoutMs
  );

  await saveRefreshToken(tokenData, env, nowFn);
  return tokenData.access_token;
}

async function inspectLatestPowerBiRefresh(accessToken, env, fetchFn, timeoutMs) {
  try {
    const response = await fetchWithTimeout(
      fetchFn,
      `${POWER_BI_REFRESH_URL}/${encodeURIComponent(env.DATASET_ID)}/refreshes?$top=1`,
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
        },
      },
      timeoutMs
    );

    if (!response.ok) {
      return { verified: false, status: response.status, latest: null };
    }

    const payload = await response.json();
    if (!payload || !Array.isArray(payload.value)) {
      return { verified: false, status: response.status, latest: null };
    }

    return {
      verified: true,
      status: response.status,
      latest: payload.value[0] || null,
    };
  } catch {
    return { verified: false, status: null, latest: null };
  }
}

async function handleAuthStart(request, env, nowFn) {
  if (request.method === "GET") {
    return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Microsoft authorization</title>
</head>
<body>
  <h1>Owner authorization</h1>
  <p>Enter your setup key to begin Microsoft authorization.</p>
  <form method="POST" action="/auth/start">
    <label for="setupKey">Setup key</label>
    <input id="setupKey" name="setupKey" type="password" required>
    <button type="submit">Continue</button>
  </form>
</body>
</html>`, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const formData = await request.formData();
  const setupKey = formData.get("setupKey");

  if (
    typeof setupKey !== "string" ||
    setupKey !== env.OWNER_SETUP_KEY
  ) {
    return new Response("Invalid setup key.", { status: 403 });
  }

  const state = randomString();
  const verifier = randomString(48);
  const challenge = base64UrlEncode(
    new Uint8Array(await sha256(verifier))
  );

  await env.DB.prepare(`
    INSERT INTO oauth_states (state, created_at, code_verifier)
    VALUES (?, ?, ?)
  `).bind(
    state,
    Math.floor(nowFn() / 1000),
    verifier
  ).run();

  const endpoints = getMicrosoftEndpoints(env);
  const authorizationUrl = new URL(endpoints.authorize);

  authorizationUrl.search = new URLSearchParams({
    client_id: env.CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    response_mode: "query",
    scope: POWER_BI_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
  }).toString();

  return Response.redirect(authorizationUrl.toString(), 302);
}

async function handleAuthCallback(request, env, fetchFn, nowFn) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oauthError = url.searchParams.get("error");

  if (oauthError) {
    return new Response(
      `Microsoft authorization error: ${oauthError}`,
      { status: 400 }
    );
  }

  if (!code || !state) {
    return new Response("Missing authorization code or state.", {
      status: 400,
    });
  }

  const stateRecord = await env.DB.prepare(`
    SELECT code_verifier, created_at
    FROM oauth_states
    WHERE state = ?
  `).bind(state).first();

  await env.DB.prepare(`
    DELETE FROM oauth_states WHERE state = ?
  `).bind(state).run();

  if (!stateRecord) {
    return new Response("Invalid or already used authorization state.", {
      status: 400,
    });
  }

  const now = Math.floor(nowFn() / 1000);

  if (now - stateRecord.created_at > 600) {
    return new Response("Authorization session expired. Try again.", {
      status: 400,
    });
  }

  try {
    const tokenData = await exchangeCode(
      code,
      stateRecord.code_verifier,
      env,
      fetchFn
    );

    await saveRefreshToken(tokenData, env, nowFn);

    return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Authorization successful</title>
</head>
<body>
  <h1>Authorization successful</h1>
  <p>Your Microsoft authorization has been saved securely.</p>
  <p>You can close this page.</p>
</body>
</html>`, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return new Response(
      `Authorization failed: ${error.message}`,
      { status: 500 }
    );
  }
}

async function handleUncertainPowerBiOutcome({
  accessToken,
  acquired,
  attemptStartedAtMs,
  dateInfo,
  dailyLimit,
  env,
  fetchFn,
  nowFn,
  origin,
  powerBiStatus,
  requestId,
  historyTimeoutMs,
}) {
  // Somente tenta correlacionar com o histórico se a resposta HTTP trouxe um
  // requestId explícito desta tentativa. Na ausência de requestId (ex.: erro de
  // rede/timeout ou 5xx sem identificador), não há correlação segura e o
  // histórico não pode ser presumido imediatamente consistente.
  if (requestId) {
    const inspection = await inspectLatestPowerBiRefresh(
      accessToken,
      env,
      fetchFn,
      historyTimeoutMs
    );

    if (
      inspection.verified &&
      isRefreshMatchingAttempt(inspection.latest, {
        attemptStartedAtMs,
        requestId,
      })
    ) {
      const active = isPowerBiRefreshActive(inspection.latest);

      if (active) {
        // Ainda em processamento no Power BI: mantém daily_count e in_progress=1.
        const usage = buildUsagePayload(acquired, dateInfo, dailyLimit);
        return jsonResponse(
          {
            success: true,
            confirmedViaHistory: true,
            requestId,
            message: "Power BI accepted the refresh request.",
            ...(powerBiStatus ? { powerBiStatus } : {}),
            ...usage,
          },
          202,
          origin
        );
      }

      // Já terminou (Completed/Failed/Disabled/Cancelled): mantém daily_count e tenta liberar in_progress=0.
      let released = null;
      let releaseFailed = false;
      try {
        released = await releaseInProgressKeepingCount(
          env,
          acquired.updated_at,
          Math.floor(nowFn() / 1000)
        );
      } catch {
        releaseFailed = true;
      }

      const fallbackRow =
        released || (await safeReadRefreshControl(env)) || acquired;
      const usage = buildUsagePayload(fallbackRow, dateInfo, dailyLimit);
      const lockReleasePending = releaseFailed || !released;

      return jsonResponse(
        {
          success: true,
          confirmedViaHistory: true,
          requestId,
          ...(lockReleasePending ? { lockReleasePending: true } : {}),
          message: "Power BI accepted the refresh request.",
          ...(powerBiStatus ? { powerBiStatus } : {}),
          ...usage,
        },
        202,
        origin
      );
    }
  }

  // Sem confirmação inequívoca por requestId (ou histórico indisponível/não
  // atualizado ainda): mantém a vaga reservada e in_progress=1 conservadoramente.
  const usage = buildUsagePayload(acquired, dateInfo, dailyLimit);
  return jsonResponse(
    {
      success: false,
      uncertain: true,
      message:
        "Could not confirm whether Power BI accepted the refresh request. The slot remains reserved until status is verified.",
      ...(powerBiStatus ? { powerBiStatus } : {}),
      ...usage,
    },
    503,
    origin
  );
}

async function handleRefresh(
  request,
  env,
  origin,
  { fetchFn, nowFn, dailyLimit, reconcileDelaySeconds, timeouts }
) {
  if (request.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed." },
      405,
      origin
    );
  }

  const tokenRecord = await env.DB.prepare(`
    SELECT encrypted_refresh_token
    FROM oauth_tokens
    WHERE id = 1
  `).first();

  if (!tokenRecord) {
    return jsonResponse(
      { error: "Microsoft authorization has not been configured." },
      401,
      origin
    );
  }

  const nowMs = nowFn();
  const nowSec = Math.floor(nowMs / 1000);
  const dateInfo = getRecifeDateInfo(nowMs);

  await ensureRefreshControlRow(env, dateInfo.dayKey, nowSec);

  let acquired = await acquireRefreshSlot(
    env,
    dateInfo.dayKey,
    nowSec,
    dailyLimit
  );

  let prefetchedAccessToken = null;

  if (!acquired) {
    const currentControl = await readRefreshControl(env);
    const currentUsage = buildUsagePayload(currentControl, dateInfo, dailyLimit);

    if (currentControl && Number(currentControl.in_progress) === 1) {
      // Exclusão mútua atômica no D1: apenas UMA requisição pode assumir a
      // reconciliação por vez (atualizando updated_at atomicamente), impedindo
      // renovações concorrentes do refresh token OAuth.
      const claimed = await claimReconciliationLease(
        env,
        currentControl.updated_at,
        nowSec,
        reconcileDelaySeconds
      );

      if (!claimed) {
        const latestControl = await safeReadRefreshControl(env);
        const latestUsage = buildUsagePayload(
          latestControl || currentControl,
          dateInfo,
          dailyLimit
        );

        return jsonResponse(
          {
            success: false,
            message: "A refresh request is already in progress.",
            ...latestUsage,
          },
          409,
          origin
        );
      }

      const claimedUsage = buildUsagePayload(claimed, dateInfo, dailyLimit);

      // Verificação ativa do estado real no Power BI antes de qualquer liberação.
      // Nunca libera in_progress apenas por tempo decorrido.
      try {
        prefetchedAccessToken = await obtainAccessToken(
          tokenRecord,
          env,
          fetchFn,
          nowFn,
          timeouts.oauthTokenMs
        );
      } catch (error) {
        return jsonResponse(
          {
            success: false,
            message:
              "Could not verify the current Power BI refresh status.",
            error: error.message,
            ...claimedUsage,
          },
          503,
          origin
        );
      }

      const inspection = await inspectLatestPowerBiRefresh(
        prefetchedAccessToken,
        env,
        fetchFn,
        timeouts.powerBiHistoryMs
      );

      if (!inspection.verified) {
        return jsonResponse(
          {
            success: false,
            message:
              "Could not verify whether the previous Power BI refresh has finished.",
            ...claimedUsage,
          },
          503,
          origin
        );
      }

      if (isPowerBiRefreshActive(inspection.latest)) {
        return jsonResponse(
          {
            success: false,
            message: "A Power BI refresh is still in progress.",
            ...claimedUsage,
          },
          409,
          origin
        );
      }

      // Power BI confirmou que nenhuma atualização está em processamento:
      // libera in_progress preservando daily_count usando o fencing token do lease.
      let released = null;
      try {
        released = await releaseInProgressKeepingCount(
          env,
          claimed.updated_at,
          Math.floor(nowFn() / 1000)
        );
      } catch {
        const fallbackControl = (await safeReadRefreshControl(env)) || claimed;
        const fallbackUsage = buildUsagePayload(
          fallbackControl,
          dateInfo,
          dailyLimit
        );
        return jsonResponse(
          {
            success: false,
            uncertain: true,
            lockReleasePending: true,
            message:
              "Power BI confirmed no active refresh, but the database could not release the lock safely.",
            ...fallbackUsage,
          },
          503,
          origin
        );
      }

      if (!released) {
        const latestControl = await safeReadRefreshControl(env);
        const latestUsage = buildUsagePayload(
          latestControl || claimed,
          dateInfo,
          dailyLimit
        );
        return jsonResponse(
          {
            success: false,
            message: "A refresh request is already in progress.",
            ...latestUsage,
          },
          409,
          origin
        );
      }

      const retryNowMs = nowFn();
      const retryNowSec = Math.floor(retryNowMs / 1000);
      const retryDateInfo = getRecifeDateInfo(retryNowMs);

      try {
        acquired = await acquireRefreshSlot(
          env,
          retryDateInfo.dayKey,
          retryNowSec,
          dailyLimit
        );
      } catch {
        const fallbackControl = (await safeReadRefreshControl(env)) || released;
        const fallbackUsage = buildUsagePayload(
          fallbackControl,
          retryDateInfo,
          dailyLimit
        );
        return jsonResponse(
          {
            success: false,
            message: "Could not acquire refresh slot in the database.",
            ...fallbackUsage,
          },
          503,
          origin
        );
      }

      if (!acquired) {
        const refreshedControl =
          (await safeReadRefreshControl(env)) || released;
        const refreshedUsage = buildUsagePayload(
          refreshedControl,
          retryDateInfo,
          dailyLimit
        );

        if (refreshedControl && Number(refreshedControl.in_progress) === 1) {
          return jsonResponse(
            {
              success: false,
              message: "A refresh request is already in progress.",
              ...refreshedUsage,
            },
            409,
            origin
          );
        }

        return jsonResponse(
          {
            success: false,
            message: "Daily refresh limit reached.",
            ...refreshedUsage,
          },
          429,
          origin
        );
      }
    } else {
      return jsonResponse(
        {
          success: false,
          message: "Daily refresh limit reached.",
          ...currentUsage,
        },
        429,
        origin
      );
    }
  }

  const activeDateInfo = getRecifeDateInfo(nowFn());

  let accessToken = prefetchedAccessToken;

  // Etapa 1 (pré-envio ao Power BI): qualquer erro aqui tem certeza de não envio -> estorno seguro.
  if (!accessToken) {
    try {
      accessToken = await obtainAccessToken(
        tokenRecord,
        env,
        fetchFn,
        nowFn,
        timeouts.oauthTokenMs
      );
    } catch (error) {
      let rolledBack = null;
      let rollbackFailed = false;
      try {
        rolledBack = await rollbackReservedSlot(
          env,
          acquired.day_key,
          acquired.updated_at,
          Math.floor(nowFn() / 1000)
        );
      } catch {
        rollbackFailed = true;
      }

      if (rollbackFailed || !rolledBack) {
        const fallbackRow = (await safeReadRefreshControl(env)) || acquired;
        const usage = buildUsagePayload(fallbackRow, activeDateInfo, dailyLimit);
        return jsonResponse(
          {
            success: false,
            uncertain: true,
            rollbackFailed: true,
            message:
              "Microsoft token renewal failed and the database could not confirm rollback of the reserved slot.",
            error: error.message,
            ...usage,
          },
          503,
          origin
        );
      }

      const usage = buildUsagePayload(rolledBack, activeDateInfo, dailyLimit);

      return jsonResponse(
        {
          success: false,
          error: error.message,
          ...usage,
        },
        500,
        origin
      );
    }
  }

  // Etapa 2: Disparo da atualização no Power BI (com timeout inferior ao intervalo de reconciliação).
  const attemptStartedAtMs = nowFn();
  let powerBiResponse;

  try {
    powerBiResponse = await fetchWithTimeout(
      fetchFn,
      `${POWER_BI_REFRESH_URL}/${encodeURIComponent(env.DATASET_ID)}/refreshes`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          notifyOption: "NoNotification",
        }),
      },
      timeouts.powerBiPostMs
    );
  } catch {
    // Falha de rede/timeout durante o POST: sem resposta HTTP nem requestId.
    // Interromper o fetch NÃO garante que o Power BI não recebeu o POST.
    return handleUncertainPowerBiOutcome({
      accessToken,
      acquired,
      attemptStartedAtMs,
      dateInfo: activeDateInfo,
      dailyLimit,
      env,
      fetchFn,
      nowFn,
      origin,
      powerBiStatus: null,
      requestId: null,
      historyTimeoutMs: timeouts.powerBiHistoryMs,
    });
  }

  let responseText = "";
  try {
    responseText = await powerBiResponse.text();
  } catch {
    responseText = "";
  }

  const powerBiRequestId = extractPowerBiRequestId(powerBiResponse);

  // Aceito pelo Power BI (HTTP 202 / 2xx): mantém daily_count e tenta liberar in_progress=0.
  if (powerBiResponse.ok) {
    let released = null;
    let releaseFailed = false;
    try {
      released = await releaseInProgressKeepingCount(
        env,
        acquired.updated_at,
        Math.floor(nowFn() / 1000)
      );
    } catch {
      releaseFailed = true;
    }

    const fallbackRow =
      released || (await safeReadRefreshControl(env)) || acquired;
    const usage = buildUsagePayload(fallbackRow, activeDateInfo, dailyLimit);
    const lockReleasePending = releaseFailed || !released;

    return jsonResponse(
      {
        success: true,
        message: "Power BI accepted the refresh request.",
        powerBiStatus: powerBiResponse.status,
        ...(powerBiRequestId ? { requestId: powerBiRequestId } : {}),
        ...(lockReleasePending ? { lockReleasePending: true } : {}),
        ...usage,
      },
      202,
      origin
    );
  }

  // Rejeição explícita 4xx do Power BI: certeza de não aceitação -> estorno seguro.
  if (powerBiResponse.status >= 400 && powerBiResponse.status < 500) {
    let rolledBack = null;
    let rollbackFailed = false;
    try {
      rolledBack = await rollbackReservedSlot(
        env,
        acquired.day_key,
        acquired.updated_at,
        Math.floor(nowFn() / 1000)
      );
    } catch {
      rollbackFailed = true;
    }

    if (rollbackFailed || !rolledBack) {
      const fallbackRow = (await safeReadRefreshControl(env)) || acquired;
      const usage = buildUsagePayload(fallbackRow, activeDateInfo, dailyLimit);

      return jsonResponse(
        {
          success: false,
          uncertain: true,
          rollbackFailed: true,
          message:
            "Power BI rejected the refresh request, but the database could not confirm rollback of the reserved slot.",
          powerBiStatus: powerBiResponse.status,
          details: responseText || null,
          ...usage,
        },
        503,
        origin
      );
    }

    const usage = buildUsagePayload(rolledBack, activeDateInfo, dailyLimit);

    return jsonResponse(
      {
        success: false,
        message: "Power BI rejected the refresh request.",
        powerBiStatus: powerBiResponse.status,
        details: responseText || null,
        ...usage,
      },
      powerBiResponse.status,
      origin
    );
  }

  // HTTP 5xx do Power BI: resultado incerto -> só confirma aceitação com requestId
  // correspondente; caso contrário, mantém comportamento conservador.
  return handleUncertainPowerBiOutcome({
    accessToken,
    acquired,
    attemptStartedAtMs,
    dateInfo: activeDateInfo,
    dailyLimit,
    env,
    fetchFn,
    nowFn,
    origin,
    powerBiStatus: powerBiResponse.status,
    requestId: powerBiRequestId,
    historyTimeoutMs: timeouts.powerBiHistoryMs,
  });
}

async function handleStatus(env, origin, { nowFn, dailyLimit }) {
  const tokenRecord = await env.DB.prepare(`
    SELECT id FROM oauth_tokens WHERE id = 1
  `).first();

  const controlRecord = await readRefreshControl(env);
  const dateInfo = getRecifeDateInfo(nowFn());
  const usage = buildUsagePayload(controlRecord, dateInfo, dailyLimit);

  return jsonResponse(
    {
      service: "Saude de Valor Power BI Refresh",
      authorized: Boolean(tokenRecord),
      ...usage,
    },
    200,
    origin
  );
}

export function createWorker({
  fetchFn = (...args) => globalThis.fetch(...args),
  nowFn = () => Date.now(),
  dailyLimit = DAILY_REFRESH_LIMIT,
  reconcileDelaySeconds = IN_PROGRESS_RECONCILE_DELAY_SECONDS,
  timeouts = {},
} = {}) {
  const resolvedTimeouts = {
    oauthTokenMs: timeouts.oauthTokenMs ?? OAUTH_TOKEN_FETCH_TIMEOUT_MS,
    powerBiPostMs: timeouts.powerBiPostMs ?? POWER_BI_POST_FETCH_TIMEOUT_MS,
    powerBiHistoryMs: timeouts.powerBiHistoryMs ?? POWER_BI_HISTORY_FETCH_TIMEOUT_MS,
  };

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const origin = request.headers.get("Origin");

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(origin),
        });
      }

      try {
        if (url.pathname === "/auth/start") {
          return await handleAuthStart(request, env, nowFn);
        }

        if (url.pathname === "/auth/callback") {
          return await handleAuthCallback(request, env, fetchFn, nowFn);
        }

        if (url.pathname === "/api/refresh") {
          return await handleRefresh(request, env, origin, {
            fetchFn,
            nowFn,
            dailyLimit,
            reconcileDelaySeconds,
            timeouts: resolvedTimeouts,
          });
        }

        if (url.pathname === "/api/status" && request.method === "GET") {
          return await handleStatus(env, origin, {
            nowFn,
            dailyLimit,
          });
        }

        return jsonResponse(
          { error: "Route not found." },
          404,
          origin
        );
      } catch {
        return jsonResponse(
          { error: "Internal server error." },
          500,
          origin
        );
      }
    },
  };
}

export default createWorker();
