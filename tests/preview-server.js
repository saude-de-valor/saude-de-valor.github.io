import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4173;
const REPO_ROOT = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".css": "text/css; charset=utf-8"
};

/**
 * Local-only overlay injected exclusively by this dev server.
 * Production files (index.html, 404.html, css/styles.css, and js/*.js) remain untouched.
 */
const LOCAL_MOCK_SNIPPET = `
<script>
(function () {
  "use strict";

  const DAILY_LIMIT = 8;
  const params = new URLSearchParams(window.location.search);
  let mockUsed = Number.isFinite(Number(params.get("used"))) && params.has("used")
    ? Math.max(0, Math.min(DAILY_LIMIT, Number(params.get("used"))))
    : 2;
  let mockStatusUnavailable = params.get("status") === "unavailable";
  const hideMockPanel = params.get("panel") === "hidden";

  function buildMockUsage() {
    return {
      dailyLimit: DAILY_LIMIT,
      used: mockUsed,
      available: Math.max(0, DAILY_LIMIT - mockUsed),
      usageDate: "2026-12-22",
      nextResetAt: "2026-12-23T00:00:00-03:00",
      inProgress: false
    };
  }

  const SCENARIOS = {
    accepted: {
      label: "202 Aceito",
      run: () => {
        if (mockUsed >= DAILY_LIMIT) {
          return new Response(
            JSON.stringify({
              success: false,
              message: "Daily refresh limit reached.",
              ...buildMockUsage()
            }),
            { status: 429, headers: { "Content-Type": "application/json" } }
          );
        }
        mockUsed += 1;
        return new Response(
          JSON.stringify({
            success: true,
            message: "Power BI accepted the refresh request.",
            ...buildMockUsage()
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
    },
    serverError: {
      label: "500 Erro",
      run: () =>
        new Response(
          JSON.stringify({
            success: false,
            message: "Internal server error.",
            ...buildMockUsage()
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        )
    },
    rateLimited: {
      label: "429 Limite",
      run: () => {
        mockUsed = DAILY_LIMIT;
        return new Response(
          JSON.stringify({
            success: false,
            message: "Daily refresh limit reached.",
            ...buildMockUsage()
          }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      }
    },
    networkError: {
      label: "Falha de rede",
      run: () => Promise.reject(new TypeError("Failed to fetch"))
    }
  };

  let activeScenario = "accepted";

  window.fetch = async function mockedFetch(url) {
    const target = String(url);

    if (target.endsWith("/api/status")) {
      if (mockStatusUnavailable) {
        return Promise.reject(new TypeError("Mocked Worker unavailable"));
      }
      return new Response(
        JSON.stringify({
          service: "Saude de Valor Power BI Refresh",
          authorized: true,
          ...buildMockUsage()
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (target.endsWith("/api/refresh")) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      return SCENARIOS[activeScenario].run();
    }

    throw new TypeError("Blocked non-mocked fetch in local preview: " + target);
  };

  if (hideMockPanel) {
    return;
  }

  window.addEventListener("DOMContentLoaded", () => {
    const panel = document.createElement("aside");
    panel.id = "local-mock-panel";
    panel.style.cssText = [
      "position:fixed",
      "left:12px",
      "bottom:12px",
      "z-index:9999",
      "display:flex",
      "align-items:center",
      "gap:6px",
      "flex-wrap:wrap",
      "max-width:calc(100vw - 24px)",
      "padding:8px 10px",
      "border-radius:8px",
      "background:rgba(17,24,39,0.92)",
      "color:#f9fafb",
      "font:12px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
      "box-shadow:0 4px 14px rgba(0,0,0,0.28)"
    ].join(";");

    const title = document.createElement("span");
    title.textContent = "Mock local:";
    title.style.fontWeight = "600";
    panel.appendChild(title);

    const buttons = new Map();

    function updateSelection() {
      for (const [key, btn] of buttons.entries()) {
        const isActive = key === activeScenario;
        btn.style.background = isActive ? "#10b981" : "rgba(255,255,255,0.14)";
        btn.style.color = isActive ? "#052e16" : "#f9fafb";
      }
    }

    for (const [key, scenario] of Object.entries(SCENARIOS)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = scenario.label;
      btn.style.cssText = [
        "border:0",
        "border-radius:5px",
        "padding:4px 8px",
        "cursor:pointer",
        "font:600 12px/1.2 inherit"
      ].join(";");
      btn.addEventListener("click", () => {
        activeScenario = key;
        updateSelection();
      });
      buttons.set(key, btn);
      panel.appendChild(btn);
    }

    const presets = [
      { label: "Normal (6/8)", href: "/?used=2" },
      { label: "Aviso (2/8)", href: "/?used=6" },
      { label: "Esgotado (0/8)", href: "/?used=8" },
      { label: "Worker fora", href: "/?status=unavailable" }
    ];

    for (const preset of presets) {
      const link = document.createElement("a");
      link.href = preset.href;
      link.textContent = preset.label;
      link.style.cssText = [
        "border-radius:5px",
        "padding:4px 7px",
        "background:rgba(255,255,255,0.1)",
        "color:#e5e7eb",
        "text-decoration:none",
        "font:500 11px/1.2 inherit"
      ].join(";");
      panel.appendChild(link);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "Ocultar";
    closeBtn.style.cssText = [
      "border:0",
      "border-radius:5px",
      "padding:4px 7px",
      "cursor:pointer",
      "background:rgba(255,255,255,0.18)",
      "color:#f9fafb",
      "font:600 11px/1.2 inherit"
    ].join(";");
    closeBtn.addEventListener("click", () => {
      panel.remove();
    });
    panel.appendChild(closeBtn);

    updateSelection();
    document.body.appendChild(panel);
  });
})();
</script>
`;

const NOT_FOUND_PATH = path.join(REPO_ROOT, "404.html");

function sendNotFound(res) {
  if (fs.existsSync(NOT_FOUND_PATH)) {
    res.writeHead(404, { "Content-Type": MIME_TYPES[".html"] });
    fs.createReadStream(NOT_FOUND_PATH).pipe(res);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const relativePath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = path.resolve(REPO_ROOT, relativePath);

  if (
    (filePath !== REPO_ROOT && !filePath.startsWith(REPO_ROOT + path.sep)) ||
    !fs.existsSync(filePath) ||
    fs.statSync(filePath).isDirectory()
  ) {
    sendNotFound(res);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";

  if (relativePath === "index.html") {
    const html = fs.readFileSync(filePath, "utf8");
    const injected = html.replace(
      '<script type="module" src="./js/main.js"></script>',
      `${LOCAL_MOCK_SNIPPET}\n  <script type="module" src="./js/main.js"></script>`
    );
    res.writeHead(200, { "Content-Type": contentType });
    res.end(injected);
    return;
  }

  res.writeHead(200, { "Content-Type": contentType });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Local visual preview running at http://127.0.0.1:${PORT}`);
  console.log("All /api/refresh calls are mocked locally. Press Ctrl+C to stop.");
});
