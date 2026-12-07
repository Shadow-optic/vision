# Deploying the public platform

The public site is a Cloudflare Worker in [`worker/`](worker/). It renders every
page at the edge and reads the Rust `vi-api` service over HTTPS. The Worker holds
no database and no secrets beyond an optional read token.

```
browser ──▶ Cloudflare Worker (worker/) ──▶ vi-api (Rust) ──▶ Postgres
             public pages + /api mirror       counsel-facing backend
```

## 1. Publish the Worker

The repository is connected to Cloudflare **Workers Builds** for the Worker named
`vision`, so a push to `main` builds and deploys automatically. Two alternatives:

```bash
# from a workstation with an authenticated wrangler
npm ci --legacy-peer-deps
npm run check          # typecheck + build
npm test               # 65 tests in the Workers runtime
npx wrangler deploy
```

Or through GitHub Actions — [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)
runs on manual dispatch only (Workers Builds already deploys every push to
`main`). It needs two repository secrets:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | token created from the **Edit Cloudflare Workers** template |
| `CLOUDFLARE_ACCOUNT_ID` | the target account id |

The workflow also reads three optional repository *variables*: `VI_API_ORIGIN`
(passed to the deploy as a `--var`), `PUBLIC_SITE_URL` (used for the
post-deploy smoke test), and `environment` (a wrangler environment name, via
workflow dispatch input).

To publish a throwaway copy with no account at all — useful for reviewing a
branch — use a temporary preview account. Workflows and Durable Objects are not
available on those accounts, so deploy a config without them:

```bash
node -e "const f=require('fs');const c=JSON.parse(f.readFileSync('wrangler.jsonc','utf8').replace(/^\s*\/\/.*\$/gm,''));delete c.workflows;delete c.durable_objects;delete c.migrations;c.name='visioninjustice-preview';f.writeFileSync('wrangler.preview.json',JSON.stringify(c))"
npx wrangler deploy --temporary --config wrangler.preview.json
```

## 2. Point the Worker at the backend

Until `VI_API_ORIGIN` is set, the Worker serves the public-read API itself:
live CourtListener opinion search, the configured feed list, engine catalog,
and an empty Wall of Injustice. An empty register is honest — no official is
named until licensed counsel substantiates a finding on `vi-api`. Doctrine,
statute, immunity, and API-documentation pages have always been complete
without a backend, because that content ships inside the Worker.

Set `VI_API_ORIGIN` when the counsel-facing `vi-api` is published, so the
Wall, ledger, and stored ingest cursors come from the database rather than
the edge public-read path.

```bash
# permanent, in wrangler.jsonc
"vars": { "VI_API_ORIGIN": "https://api.example.org" }

# or per deploy
npx wrangler deploy --var VI_API_ORIGIN:https://api.example.org
```

Rules the Worker enforces on that value:

- HTTPS only, except `localhost` for `wrangler dev`.
- A trailing slash is stripped.
- A `3xx` from the backend is a failure, not a redirect to follow.
- Requests time out at 6 s for pages and 8 s for the `/api` mirror.

If the backend requires a bearer token for reads, store it as a secret — never
as a var:

```bash
npx wrangler secret put VI_API_TOKEN
```

## 3. Deploy the backend

### On Cloudflare Containers (`vision-api`)

[`api-gateway/`](api-gateway/) is a second Worker, `vision-api`. It runs the
repository's `Dockerfile` as a Cloudflare Container and puts a token gateway in
front of it, which is the authenticating layer `vi-api` itself lacks:

```
public Worker ──Bearer read token──▶ vision-api gateway ──▶ ViApi container ──▶ Postgres
operator      ──Bearer admin token─┘   (api-gateway/)        (./Dockerfile)      (external)
```

| Request | Needs |
|---|---|
| `GET` / `HEAD` | read token or admin token |
| any other method (holds, packages, rule runs, ingestion) | admin token |
| `/_gateway/health` | nothing; never wakes the container |
| anything, while no token is configured | refused (`503`) |

The token is stripped before the request reaches `vi-api`. One named instance
serves traffic and sleeps after 30 minutes idle; the next request starts it
again (migrations run first, so allow a few seconds).

**Requirements:** the Workers Paid plan (Containers are not on the free plan),
and a Postgres database reachable from the internet: Neon, Supabase, or any
managed Postgres. A container's disk does not survive a restart, so the
database cannot live in the container. Use a URL with `sslmode=require`.

**Deploy.** `wrangler deploy` builds the image with Docker on the machine that
runs it. Either:

- GitHub Actions → **deploy-api** → *Run workflow* (needs the
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets), or
- from a workstation with Docker running: `npm run api:deploy`.

**Secrets.** Set these once on the `vision-api` Worker, in the dashboard
(Workers & Pages → vision-api → Settings → Variables and Secrets) or with
`npx wrangler secret put <NAME> -c api-gateway/wrangler.jsonc`:

| Secret | Value |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `VI_API_READ_TOKEN` | random, at least 32 characters (`openssl rand -hex 32`) |
| `VI_API_ADMIN_TOKEN` | a different random value, at least 32 characters; keep it with counsel/operators |
| `CL_API_TOKEN` | optional CourtListener token |

Tokens shorter than 32 characters are ignored, which leaves the gateway closed.

**Connect the public Worker.** Give it the read token as a secret, and the
gateway's origin as `VI_API_ORIGIN` in `wrangler.jsonc` (a dashboard var would be
overwritten by the next Workers Builds deploy):

```bash
npx wrangler secret put VI_API_TOKEN        # paste the same value as VI_API_READ_TOKEN
# wrangler.jsonc → "VI_API_ORIGIN": "https://vision-api.<subdomain>.workers.dev"
```

Check it: `/_gateway/health` on the gateway reports which secrets are present,
and `/healthz` on the public site reports `backend.reachable: true`.

Run it locally with `npm run api:dev` (Docker running, secrets in
`api-gateway/.dev.vars`).

### Anywhere else

`vi-api` runs anywhere that runs a container and can reach Postgres:

```bash
docker compose up -d db api
# DATABASE_URL, BIND_ADDR, DATABASE_MAX_CONNECTIONS are read from the environment
# migrations run automatically at startup via sqlx::migrate!
```

Put `vi-api` behind an authenticating gateway. The public Worker only ever
issues `GET`s against an allowlist of public paths, but the backend itself
exposes counsel operations — publication holds, package generation, rule runs,
ingestion — and those must never be reachable from the internet.

## 4. Start live ingestion

`vi-ingest` is a scheduler. Each cycle it polls the configured public feeds,
places any court it could not resolve, then walks new records through every
engine. Nothing it produces is published: screens, evidence leads, flags, and
identity links are all pending until licensed counsel reviews them.

```bash
docker compose up -d ingest
# or directly
INGEST_SOURCES=courtlistener-courts,courtlistener-search,courtlistener-feed \
INGEST_INTERVAL_SECS=900 ./vi-ingest
```

The same cycle is also the backend HTTP API, so an operator can start live
ingestion without a second process. `POST /ingest/cycle` polls the configured
feeds, places any court the poll could not resolve, then walks new records
through the engines. `POST /ingest/run` with `cycle: true` is the same path.

```bash
# through the vision-api gateway: writes need the admin token
curl -s -X POST https://<api>/ingest/cycle \
  -H "authorization: Bearer $VI_API_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"source":"configured"}'
curl -s -H "authorization: Bearer $VI_API_ADMIN_TOKEN" https://<api>/ingest/sources | jq '.sources | length'
curl -s -H "authorization: Bearer $VI_API_ADMIN_TOKEN" https://<api>/pipeline/status | jq '.cases'
```

These write routes stay on the counsel-facing backend. The public Worker
answers `405` to every `POST` and does not allowlist `/ingest/cycle`.

| Variable | Effect |
|---|---|
| `INGEST_SOURCES` | feeds to poll, or `all`. See [`.env.example`](.env.example) |
| `CL_SEARCH_QUERIES` | semicolon-separated search queries |
| `CL_FEED_COURTS` | court ids for the per-court Atom feeds |
| `CL_API_TOKEN` | optional; the only way to get complete opinion text |
| `CL_COURTS_PAGES` | registry pages per cycle; a crawl resumes where it stopped |
| `INGEST_INTERVAL_SECS` | unset runs one cycle; set to loop |
| `INGEST_PIPELINE` | `0` ingests without running the engines |
| `INGEST_COURT_LOOKUP` | `0` never fetches a court the registry lacks |

**Without `CL_API_TOKEN` the feeds return extracts, not opinions.** A few
hundred characters, usually the caption page. Those rows are stored with
`text_completeness = 'snippet'` and the site labels them as such, because a
caption page presented as an opinion would let a reader treat the absence of a
term as proof the court never discussed it. Set a token if you need the corpus
to be searchable prose.

Feeds are idempotent: re-polling the same head stores nothing new. Every feed's
last success, last error, and new-record counts are published at `/sources`,
and a failing feed is shown rather than hidden — a gap in coverage the public
cannot see looks like an absence of misconduct.

A feed reading a long list — the court registry is the one that does — may run
out of its per-cycle page budget before the end. It keeps the records it read
and the page to resume on, so the next cycle continues rather than starting
over, and `/sources` shows it as mid-list rather than as healthy or failing.
Once the list is read to the end it is left alone for 24 hours; a court missing
from it is fetched by name when a record needs placing.

## 5. Custom domain

Add a route in `wrangler.jsonc` once DNS is on Cloudflare:

```jsonc
"routes": [
  { "pattern": "visioninjustice.org", "custom_domain": true },
  { "pattern": "www.visioninjustice.org", "custom_domain": true }
]
```

Set `SITE_NAME` and `CONTACT_EMAIL` vars at the same time — `CONTACT_EMAIL` is
published as the corrections and victim-privacy-hold channel, so it must reach
counsel.

## 6. Verify a deployment

```bash
curl -s https://<host>/healthz | jq          # edge + backend status
curl -sI https://<host>/ | grep -i content-security-policy
curl -s https://<host>/api/reckoning/wall | jq '.entries | length'
curl -s https://<host>/api/ingest/sources | jq '.sources | length'
curl -s -o /dev/null -w '%{http_code}\n' https://<host>/api/flags   # must be 404
curl -s -o /dev/null -w '%{http_code}\n' https://<host>/api/pipeline/status  # must be 404
```

`/healthz` returns `200` when the edge is healthy and the backend is either
reachable or deliberately unconfigured, and `503` when a configured backend is
unreachable. It is the right target for an uptime check.

## What is deliberately absent

- **No writes at the edge.** Publication, holds, package generation, entity
  resolution, and ingestion exist only on the backend. The Worker answers `405`
  to any non-`GET`.
- **No unreviewed data.** `/flags`, `/reckoning/actors`, bare abuse scores,
  attorney work product, and case-level investigative leads are not in the
  `/api` allowlist. See [`worker/proxy.ts`](worker/proxy.ts) for the list and
  the reason attached to each exclusion.
- **No fabricated fallbacks.** When the backend is down, panels say so. An
  accountability register must not display a number it cannot source.

## Local development

```bash
npm ci --legacy-peer-deps
npm run dev:fixtures     # stub backend on :8788 with fictional records
npx wrangler dev --var VI_API_ORIGIN:http://localhost:8788
```

Regenerate the statute catalog after editing `crates/vi-reckoning/src/statutes.rs`:

```bash
npm run catalog          # writes worker/data/catalog.json
```

CI fails if that file drifts from the Rust source.
