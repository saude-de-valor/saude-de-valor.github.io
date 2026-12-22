# Cloudflare Worker — Saúde de Valor Power BI Refresh

Código-fonte versionado do Worker `saude-de-valor-refresh`, responsável pela comunicação autenticada com a API do Power BI e pelo controle diário de atualizações utilizando a tabela `refresh_control` já existente no Cloudflare D1 (`saude-de-valor-refresh-db`).

## Configurações já presentes no Cloudflare

- **Binding D1:** `DB` → `saude-de-valor-refresh-db` (`8ed713d7-afcf-4ea1-9554-20cdfca40383`)
- **Secrets:** `CLIENT_ID`, `CLIENT_SECRET`
- **Variáveis de ambiente:** `DATASET_ID`, `OWNER_SETUP_KEY`, `TENANT_ID`, `TOKEN_ENCRYPTION_KEY`
- **Constante de limite diário:** `DAILY_REFRESH_LIMIT = 8` (em `worker/worker.js`)
- **Fuso horário de referência:** `America/Recife` (`UTC-03:00`)

## Verificação do D1 (somente leitura)

Nenhuma nova tabela ou migração é necessária em produção. Para inspecionar o registro atual no D1:

```bash
npx wrangler d1 execute saude-de-valor-refresh-db --remote --command "SELECT * FROM refresh_control;"
```

## Publicação manual (somente após autorização)

Pelo CLI Wrangler (dentro da pasta `worker/`):

```bash
cd worker
npx wrangler login
npx wrangler deploy
```

Ou diretamente no painel da Cloudflare (**Workers & Pages → `saude-de-valor-refresh` → Edit code**), substituindo o conteúdo de `worker.js` pelo arquivo `worker/worker.js` e clicando em **Deploy**.
