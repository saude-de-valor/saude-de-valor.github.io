-- Schema de referência já existente no Cloudflare D1 (saude-de-valor-refresh-db).
-- NÃO altera nem cria novas tabelas em produção; mantido apenas para documentação e testes locais.

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  code_verifier TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  encrypted_refresh_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  day_key TEXT NOT NULL,
  daily_count INTEGER NOT NULL DEFAULT 0,
  in_progress INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
