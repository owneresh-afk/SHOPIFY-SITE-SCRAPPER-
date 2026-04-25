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
- Discovery module: `artifacts/api-server/src/lib/shopifyDiscovery.ts` (sources: Common Crawl public web index + DuckDuckGo HTML search)
- Bot commands: `/start`, `/help`, `/scr <count>` — scrapes that many `.myshopify.com` websites (max 100000). Results <=50 are sent inline; larger results are sent as a `.txt` file attachment. Sending a plain number is treated as `/scr <number>`.
- `grammy` is externalized in `build.mjs` because it does platform-specific dynamic requires.

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.
