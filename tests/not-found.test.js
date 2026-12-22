import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("404.html custom GitHub Pages error page", () => {
  it("uses root-relative assets, accessible Portuguese markup, and no inline styles or scripts", () => {
    const html = fs.readFileSync(path.join(repoRoot, "404.html"), "utf8");

    assert.match(html, /<html lang="pt-BR">/);
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.match(html, /<link rel="icon" type="image\/png" href="\/favicon\.png">/);
    assert.match(html, /<link rel="stylesheet" href="\/css\/styles\.css">/);
    assert.match(html, /<img class="toolbar-icon" src="\/favicon\.png"/);
    assert.match(html, /<h1[^>]*>Página não encontrada<\/h1>/);
    assert.match(html, /<a class="error-action-primary" href="\/">Voltar para o painel<\/a>/);
    assert.doesNotMatch(html, /(?:href|src)="\.\//);
    assert.doesNotMatch(html, /<style\b/i);
    assert.doesNotMatch(html, /<script\b/i);
  });

  it("is included and verified in the GitHub Pages deployment workflow", () => {
    const workflow = fs.readFileSync(
      path.join(repoRoot, ".github", "workflows", "deploy-pages.yml"),
      "utf8"
    );

    assert.match(workflow, /cp 404\.html _site\//);
    assert.match(workflow, /test -f _site\/404\.html/);
  });

  it("is wired into the local preview server for missing paths", () => {
    const previewServer = fs.readFileSync(
      path.join(repoRoot, "tests", "preview-server.js"),
      "utf8"
    );

    assert.match(previewServer, /path\.join\(REPO_ROOT, "404\.html"\)/);
    assert.match(previewServer, /res\.writeHead\(404, \{ "Content-Type": MIME_TYPES\[".html"\] \}\)/);
  });
});
