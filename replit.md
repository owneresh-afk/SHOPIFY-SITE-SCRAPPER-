# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server locally

## Telegram Shopify Website Scraper Bot

Lives inside the `@workspace/api-server` artifact and starts automatically when `TELEGRAM_BOT_TOKEN` is set.

- Bot module: `artifacts/api-server/src/lib/telegramBot.ts` (uses `grammy`, long polling)
- Discovery module: `artifacts/api-server/src/lib/shopifyDiscovery.ts` — async generator that streams candidate `.myshopify.com` hostnames from Common Crawl's public web index and DuckDuckGo HTML search.
- Verifier module: `artifacts/api-server/src/lib/shopifyVerifier.ts` — confirms each candidate is a real, live store via `/products.json`, with optional genre filter and SureShip strict mode. Uses bounded-concurrency worker pool.
- Stats module: `artifacts/api-server/src/lib/botStats.ts` — in-memory tracking of users, active scans, and lifetime counters used by the admin panel.
- Public commands: `/start`, `/help`, `/genres`, `/cancel`, `/whoami`, `/scr <count> [genre] [sureship] [country]` — scrapes verified `.myshopify.com` websites (max 100000), optionally filtered by genre keyword (clothes, jewelry, beauty, …), SureShip strict mode (>=10 products, >=3 in stock, >=5 priced), and ship-to country (e.g. `india`, `usa`, `uk`, `uae`). The country filter scrapes each store's public shipping/refund policy page and only returns stores that explicitly mention the country (or worldwide shipping). Genre matching uses tokenized whole-word match on title/product_type/tags (vendor excluded) and requires at least 2 matching products. Results <=30 are sent inline with vendor and stock info; larger results are sent as a TSV file attachment. Inline keyboards provide quick-pick buttons, genre picker, country picker, run-again, toggle SureShip, and cancel-while-running. A periodic ticker keeps the progress message live even before the first batch arrives. Plain text is parsed as `/scr <args>`.
- Admin commands (gated by `TELEGRAM_ADMIN_ID` secret = admin's Telegram user ID): `/admin` (panel with refresh, users, active scans, stats buttons), `/users` (top users by activity), `/active` (currently running scans with live progress), `/stats` (lifetime totals), `/user <id>` (per-user detail), `/broadcast <msg>` (send to every known user). Non-admins running `/admin` are shown their own user ID so they can configure the secret.
- `grammy` is externalized in `build.mjs` because it does platform-specific dynamic requires.

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.
