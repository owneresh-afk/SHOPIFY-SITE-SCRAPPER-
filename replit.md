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

## Telegram Shopify Scraper Bot

Lives inside the `@workspace/api-server` artifact and starts automatically when `TELEGRAM_BOT_TOKEN` is set.

- Bot module: `artifacts/api-server/src/lib/telegramBot.ts` (uses `grammy`, long polling)
- Scraper: `artifacts/api-server/src/lib/shopifyScraper.ts` (uses Shopify's public `/products.json` endpoint)
- HTTP endpoints (also wired through Express):
  - `GET /api/shopify/scrape?domain=<store.myshopify.com>&limit=<n>`
  - `GET /api/shopify/search?domain=<store.myshopify.com>&q=<query>`
- Bot commands: `/start`, `/help`, `/scrape <store> [limit]`, `/search <store> <query>`, `/scr <count>` (discover up to 100000 Shopify sites via Common Crawl + DuckDuckGo HTML; results <=50 inline, larger as `.txt` attachment). Plain messages containing a `*.myshopify.com` URL trigger a scrape.
- Discovery module: `artifacts/api-server/src/lib/shopifyDiscovery.ts`
- `grammy` is externalized in `build.mjs` because it does platform-specific dynamic requires.

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.
