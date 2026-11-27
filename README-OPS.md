# labinate-apps — operations runbook

This repo **is** the public website `https://labinate.github.io/labinate-apps/`. Every file on
`main` is published as-is. Anything committed here, including anything in git history, is public.

## How publishing works

- Workflow: `.github/workflows/pages.yml` ("Deploy static site to Pages"). It runs on every
  **push to `main`** (and on manual `workflow_dispatch`). It checks out the repo, uploads the
  **whole repo root** (`path: .`) as the Pages artifact, and deploys it with `actions/deploy-pages`.
  There is no build step: the repo holds already-built static output.
- The workflow implies the Pages source is set to "GitHub Actions" (not "deploy from branch"). This was not verified, because the brief allowed no API calls.
- `.nojekyll` turns off Jekyll, so `_nuxt/` and `_payload.json` (con/) are served.
- `.pages-rebuild` is a dummy file. Editing it and pushing forces a redeploy with no content change.
- URL layout: `https://labinate.github.io/labinate-apps/<dir>/` → `<dir>/index.html`.
  Every app must be built with the base path `/labinate-apps/<dir>/`. Root-absolute paths like
  `/assets/x.js` resolve to `labinate.github.io/assets/x.js` and 404.
- `index.html` at the root is the hand-written app directory. `sitemap.xml` and `robots.txt` are
  hand-maintained. `guides/` is authored directly in this repo (no source repo).
- Note: `robots.txt` here sits at `/labinate-apps/robots.txt`, not at the host root, so crawlers
  ignore it. Submit `sitemap.xml` in Search Console instead.
- After a bundle was built, the published `<dir>/index.html` files were **hand-edited** (SEO/OG
  meta, `og.png`, noscript hero; commits `d214ce3`, `3d5e91b`). A fresh build overwrites those.
  Re-apply them, or move them into the source repo's `index.html` first.

## Republish one app from its source repo

1. In the source repo (on the branch you want live, after its fixes are merged), build with the base path:
   - Vite: `npx vite build --base=/labinate-apps/<dir>/` (or set `base` in `vite.config.ts`).
   - Nuxt (con-landing): `NUXT_APP_BASE_URL=/labinate-apps/con/ npx nuxi generate` (check `app.baseURL` in `nuxt.config.ts`).
2. **Never build with `GEMINI_API_KEY` / `API_KEY` / any secret in the env.** Several of these apps
   inline it through Vite `define` into the public JS (M17, M19, M37, M42, M46 reports).
   Build with a clean env: `env -i PATH="$PATH" HOME="$HOME" npm run build`.
3. Scan the build output before copying it: copy `dist/` into a scratch checkout of this repo
   and run `node scripts/scan-bundles.mjs`. It must exit 0.
4. In this repo, on a branch: `git rm -r -q <dir>/assets` (keep `<dir>/og.png`), copy the new
   `dist/*` into `<dir>/`, then put the SEO/OG `<head>` block back into `<dir>/index.html`.
5. `node scripts/check-site.mjs`. It must pass.
6. Open a PR to `main` and merge it. The merge is the deploy.
7. Check `curl -sI https://labinate.github.io/labinate-apps/<dir>/` returns 200.

## Take one app down

1. On a branch: `git rm -r <dir>`. Remove its card/link from root `index.html` and its `<loc>`
   from `sitemap.xml`. Then run `node scripts/check-site.mjs` (dead links in the root index fail it).
   Optional: keep a tiny `<dir>/index.html` "retired" page instead, so old links do not 404.
2. Merge to `main`. The next Pages deploy no longer serves it.
3. **History stays public.** Old blobs can still be reached in this public repo's git history
   (and in forks and caches). If a bundle ever held a real secret, **rotate the secret**. Do not
   rely on deleting the file.

## Scripts (Node ≥ 18, no install)

```sh
node scripts/scan-bundles.mjs             # working tree: per-app size/entry + secret-shape hits
node scripts/scan-bundles.mjs --history   # + every blob ever committed on any ref (~10 s)
node scripts/scan-bundles.mjs --selftest  # synthetic positives: checks every HIGH pattern fires
node scripts/scan-bundles.mjs --all-info  # also list INFO hits (localhost etc.) one by one
node scripts/check-site.mjs [--verbose]   # links / sitemap / robots / root index
node scripts/check-site.mjs --update-baseline   # accept current broken links as the baseline
```

- `scan-bundles` prints only the pattern, file, byte offset and a redacted preview (first 4 chars +
  length). For JWTs it prints the decoded `role` and the first 4 chars of `ref`. It exits 1 on
  any HIGH hit: a Google/OpenAI/Anthropic/Stripe-secret/GitHub/AWS/Slack key, a non-anon JWT,
  `sb_secret_`, a PEM private key, a literal bearer token, or a basic-auth URL.
- `check-site` exits 1 on: a broken internal link that is not in `scripts/check-site.baseline.json`,
  a sitemap URL whose page does not exist, or a dead link in the root index. `bloom/` HTML is not parsed.
