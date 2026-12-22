# Saúde de Valor

Página de apresentação hospedada no GitHub Pages para exibição do relatório **Saúde de Valor** incorporado via Power BI.

- **URL:** [https://saude-de-valor.github.io/](https://saude-de-valor.github.io/)

## Publicação do Frontend (GitHub Pages via GitHub Actions)

Para garantir que apenas os arquivos do frontend (`index.html`, `favicon.png`, `css/`, `js/` e `.nojekyll`) sejam publicados no GitHub Pages — sem expor `worker/`, `tests/` ou arquivos de configuração no site publicado — o repositório utiliza o workflow `.github/workflows/deploy-pages.yml`.

### Configuração obrigatória no GitHub (uma única vez)

No repositório `saude-de-valor/saude-de-valor.github.io`:

1. Acesse **Settings → Pages**.
2. Em **Build and deployment → Source**, altere de **Deploy from a branch** para **GitHub Actions**.
3. Após o merge autorizado para `main`, o workflow `Deploy GitHub Pages (Frontend Only)` publicará exclusivamente o conteúdo do diretório de artefato `_site/`.

> **Nota sobre visibilidade do repositório:** este workflow impede que `worker/` seja servido pelo GitHub Pages (`https://saude-de-valor.github.io/worker/...` retornará 404). Caso o repositório no GitHub continue público, o código em `worker/` ainda ficará visível na navegação do repositório (sem conter segredos ou credenciais). Se desejar privacidade também para o código-fonte do Worker, considere movê-lo futuramente para um repositório privado.
