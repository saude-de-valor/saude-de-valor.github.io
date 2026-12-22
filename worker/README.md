# Cloudflare Worker — Saúde de Valor Power BI Refresh

Código-fonte versionado do Worker `saude-de-valor-refresh`, responsável pela comunicação autenticada com a API do Power BI e pelo controle diário de atualizações utilizando a tabela `refresh_control` já existente no Cloudflare D1 (`saude-de-valor-refresh-db`).

## Configurações existentes no Cloudflare

- **Binding D1:** `DB` → `saude-de-valor-refresh-db`
- **Secrets (preservados em deploys):** `CLIENT_ID`, `CLIENT_SECRET`
- **Variáveis de ambiente configuradas no painel Cloudflare:** `DATASET_ID`, `TENANT_ID`, `OWNER_SETUP_KEY`, `TOKEN_ENCRYPTION_KEY`
- **Preservação de variáveis no deploy:** `keep_vars = true` está habilitado em `worker/wrangler.toml` para impedir que o `wrangler deploy` remova variáveis configuradas diretamente no painel Cloudflare.
- **Constante de limite diário:** `DAILY_REFRESH_LIMIT = 8` (em `worker/worker.js`)
- **Fuso horário de referência:** `America/Recife` (`UTC-03:00`)

> **Recomendação de segurança no painel Cloudflare (sem alterar valores no código):**
> `OWNER_SETUP_KEY` e `TOKEN_ENCRYPTION_KEY` são chaves sensíveis e devem ser migradas no painel da Cloudflare (**Workers & Pages → `saude-de-valor-refresh` → Settings → Variables and Secrets**) de variáveis de ambiente em texto plano para **Secrets** (criptografadas), mantendo exatamente os valores já configurados para não invalidar o `refresh_token` criptografado em `oauth_tokens`.

## Verificação do D1 (somente leitura)

Nenhuma nova tabela ou migração é necessária em produção. Para inspecionar o registro atual no D1:

```bash
npx wrangler d1 execute saude-de-valor-refresh-db --remote --command "SELECT * FROM refresh_control;"
```

## Validação local sem publicar

```bash
cd worker
npx wrangler deploy --dry-run
```

## Publicação manual (somente após autorização)

### Opção 1 — Via Wrangler CLI

Com `keep_vars = true` já configurado em `worker/wrangler.toml` (e `--keep-vars` como salvaguarda adicional):

```bash
cd worker
npx wrangler login
npx wrangler deploy --keep-vars
```

### Opção 2 — Via painel Cloudflare

Acesse **Workers & Pages → `saude-de-valor-refresh` → Edit code**, substitua o conteúdo de `worker.js` pelo arquivo `worker/worker.js` e clique em **Deploy**. Esse fluxo também preserva integralmente bindings, secrets e variáveis já cadastradas.
