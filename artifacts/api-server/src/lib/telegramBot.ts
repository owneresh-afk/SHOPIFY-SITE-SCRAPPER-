import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import { logger } from "./logger";
import {
  scrapeShopifyStore,
  searchShopifyProducts,
  normalizeShopifyDomain,
  ShopifyScrapeError,
  type ShopifyProduct,
} from "./shopifyScraper";
import { discoverShopifySites } from "./shopifyDiscovery";

const MAX_DISCOVER = 100000;
const INLINE_LIMIT = 50;

const MAX_TELEGRAM_MSG = 3800;

function escapeMd(text: string): string {
  return text.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

function formatPrice(price: string | null, compareAt: string | null): string {
  if (!price) return "—";
  if (compareAt && compareAt !== price) {
    return `~${escapeMd(compareAt)}~ *${escapeMd(price)}*`;
  }
  return `*${escapeMd(price)}*`;
}

function formatProductLine(p: ShopifyProduct, idx: number): string {
  const status = p.available ? "✅" : "❌";
  const title = escapeMd(p.title);
  const vendor = p.vendor ? ` _by ${escapeMd(p.vendor)}_` : "";
  const url = escapeMd(p.url);
  const price = formatPrice(p.price, p.compareAtPrice);
  return `${idx}\\. ${status} [${title}](${url})${vendor}\n   ${price}`;
}

function chunkMessage(text: string): string[] {
  const chunks: string[] = [];
  let buf = "";
  for (const line of text.split("\n")) {
    if ((buf + "\n" + line).length > MAX_TELEGRAM_MSG) {
      chunks.push(buf);
      buf = line;
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

async function sendLong(ctx: Context, text: string): Promise<void> {
  const chunks = chunkMessage(text);
  for (const chunk of chunks) {
    await ctx.reply(chunk, {
      parse_mode: "MarkdownV2",
      link_preview_options: { is_disabled: true },
    });
  }
}

function extractDomainFromText(text: string): string | null {
  const match = text.match(/([a-z0-9][a-z0-9-]*\.myshopify\.com)/i);
  if (match && match[1]) return match[1];
  const trimmed = text.trim();
  if (trimmed.includes(".myshopify.com") || /^[a-z0-9-]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

async function handleScrape(
  ctx: Context,
  domain: string,
  limit: number,
): Promise<void> {
  let normalized: string;
  try {
    normalized = normalizeShopifyDomain(domain);
  } catch (err) {
    await ctx.reply(
      `❌ ${(err as Error).message}\n\nExample: \`allbirds.myshopify.com\``,
      { parse_mode: "Markdown" },
    );
    return;
  }

  await ctx.replyWithChatAction("typing");
  const status = await ctx.reply(
    `🔎 Scraping *${normalized}* (up to ${limit} products)…`,
    { parse_mode: "Markdown" },
  );

  try {
    const info = await scrapeShopifyStore(normalized, limit);
    if (info.productCount === 0) {
      await ctx.api.editMessageText(
        ctx.chat!.id,
        status.message_id,
        `🟡 *${normalized}* returned no products. The store may be password protected, blocked, or empty.`,
        { parse_mode: "Markdown" },
      );
      return;
    }

    const header =
      `🛍️ *${escapeMd(info.domain)}*\n` +
      `Found *${info.productCount}* product${info.productCount === 1 ? "" : "s"}\n` +
      `[Open store](${escapeMd(info.storefront)})\n`;

    const lines = info.products
      .map((p, i) => formatProductLine(p, i + 1))
      .join("\n\n");

    await ctx.api.deleteMessage(ctx.chat!.id, status.message_id).catch(() => {});
    await sendLong(ctx, `${header}\n${lines}`);

    const keyboard = new InlineKeyboard()
      .url("Open storefront", info.storefront)
      .row()
      .text("📦 Show details for #1", `detail:${info.domain}:${info.products[0]!.handle}`);
    await ctx.reply("Tip: send another store, or use /search <store> <query>.", {
      reply_markup: keyboard,
    });
  } catch (err) {
    const msg =
      err instanceof ShopifyScrapeError
        ? err.message
        : `Unexpected error: ${(err as Error).message}`;
    await ctx.api.editMessageText(
      ctx.chat!.id,
      status.message_id,
      `❌ ${msg}`,
    ).catch(() => ctx.reply(`❌ ${msg}`));
    logger.warn({ err, domain: normalized }, "Shopify scrape failed");
  }
}

async function handleSearch(
  ctx: Context,
  domain: string,
  query: string,
): Promise<void> {
  let normalized: string;
  try {
    normalized = normalizeShopifyDomain(domain);
  } catch (err) {
    await ctx.reply(`❌ ${(err as Error).message}`);
    return;
  }

  await ctx.replyWithChatAction("typing");
  const status = await ctx.reply(
    `🔎 Searching *${normalized}* for "${query}"…`,
    { parse_mode: "Markdown" },
  );

  try {
    const matches = await searchShopifyProducts(normalized, query, 15);
    await ctx.api.deleteMessage(ctx.chat!.id, status.message_id).catch(() => {});
    if (matches.length === 0) {
      await ctx.reply(
        `🟡 No products matched "${query}" in *${normalized}*.`,
        { parse_mode: "Markdown" },
      );
      return;
    }
    const header =
      `🔍 *${escapeMd(normalized)}* — ${matches.length} match${matches.length === 1 ? "" : "es"} for "${escapeMd(query)}"`;
    const lines = matches
      .map((p, i) => formatProductLine(p, i + 1))
      .join("\n\n");
    await sendLong(ctx, `${header}\n\n${lines}`);
  } catch (err) {
    const msg =
      err instanceof ShopifyScrapeError
        ? err.message
        : `Unexpected error: ${(err as Error).message}`;
    await ctx.reply(`❌ ${msg}`);
    logger.warn({ err, domain: normalized }, "Shopify search failed");
  }
}

async function handleProductDetail(
  ctx: Context,
  domain: string,
  handle: string,
): Promise<void> {
  try {
    const normalized = normalizeShopifyDomain(domain);
    const info = await scrapeShopifyStore(normalized, 250);
    const product = info.products.find((p) => p.handle === handle);
    if (!product) {
      await ctx.reply(`❌ Product "${handle}" not found in ${normalized}.`);
      return;
    }
    const variantLines = product.variants
      .slice(0, 10)
      .map(
        (v) =>
          `  • ${escapeMd(v.title)} — ${escapeMd(v.price)} ${v.available ? "✅" : "❌"}`,
      )
      .join("\n");

    const description = product.bodyHtml
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 400);

    const text =
      `📦 *${escapeMd(product.title)}*\n` +
      `_${escapeMd(product.vendor || "—")} · ${escapeMd(product.product_type || "—")}_\n\n` +
      `Price: ${formatPrice(product.price, product.compareAtPrice)}\n` +
      `Status: ${product.available ? "In stock ✅" : "Out of stock ❌"}\n` +
      `Variants:\n${variantLines || "  • —"}\n\n` +
      `${escapeMd(description)}\n\n` +
      `[Open product](${escapeMd(product.url)})`;

    if (product.images[0]) {
      await ctx.replyWithPhoto(product.images[0].src, {
        caption: text.slice(0, 1024),
        parse_mode: "MarkdownV2",
      });
    } else {
      await sendLong(ctx, text);
    }
  } catch (err) {
    await ctx.reply(`❌ ${(err as Error).message}`);
  }
}

export function createShopifyBot(token: string): Bot {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      [
        "👋 *Shopify Scraper Bot*",
        "",
        "Send me any `*.myshopify.com` URL and I'll pull its products for you.",
        "",
        "*Commands:*",
        "/scrape `<store>` `[limit]` — list products (default 30, max 250)",
        "/search `<store>` `<query>` — search products by name or tag",
        "/help — show help",
        "",
        "*Examples:*",
        "`allbirds.myshopify.com`",
        "`/scrape allbirds.myshopify.com 50`",
        "`/search allbirds.myshopify.com runner`",
      ].join("\n"),
      { parse_mode: "Markdown" },
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      [
        "*How to use this bot*",
        "",
        "Send any `*.myshopify.com` URL and I'll scrape its public product catalog.",
        "",
        "/scrape `<store>` `[limit]` — fetch products (default 30)",
        "/search `<store>` `<query>` — find products matching a keyword",
        "",
        "Tip: you can paste full URLs like `https://allbirds.myshopify.com/products/wool-runners` — I'll figure out the store.",
      ].join("\n"),
      { parse_mode: "Markdown" },
    );
  });

  bot.command("scrape", async (ctx) => {
    const args = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    const [store, limitStr] = args;
    if (!store) {
      await ctx.reply(
        "Usage: `/scrape <store.myshopify.com> [limit]`\nExample: `/scrape allbirds.myshopify.com 50`",
        { parse_mode: "Markdown" },
      );
      return;
    }
    const limit = Math.min(250, Math.max(1, Number(limitStr) || 30));
    await handleScrape(ctx, store, limit);
  });

  bot.command("search", async (ctx) => {
    const args = (ctx.match ?? "").trim();
    const firstSpace = args.indexOf(" ");
    if (firstSpace === -1) {
      await ctx.reply(
        "Usage: `/search <store.myshopify.com> <query>`\nExample: `/search allbirds.myshopify.com runner`",
        { parse_mode: "Markdown" },
      );
      return;
    }
    const store = args.slice(0, firstSpace);
    const query = args.slice(firstSpace + 1).trim();
    if (!query) {
      await ctx.reply("Please provide a search query.");
      return;
    }
    await handleSearch(ctx, store, query);
  });

  bot.command("scr", async (ctx) => {
    const arg = (ctx.match ?? "").trim().split(/\s+/)[0];
    const requested = Number(arg);
    if (!arg || !Number.isFinite(requested) || requested < 1) {
      await ctx.reply(
        "Usage: `/scr <count>`\nExample: `/scr 50` returns 50 Shopify sites.\nMax: 100000.",
        { parse_mode: "Markdown" },
      );
      return;
    }
    const target = Math.min(MAX_DISCOVER, Math.floor(requested));

    await ctx.replyWithChatAction("typing");
    const status = await ctx.reply(
      `🌐 Discovering up to *${target.toLocaleString()}* Shopify sites…\nThis can take a while for large counts.`,
      { parse_mode: "Markdown" },
    );

    let lastEdit = Date.now();
    let lastShownCount = 0;
    try {
      const result = await discoverShopifySites(target, {
        onProgress: async (count) => {
          const now = Date.now();
          if (now - lastEdit < 4000 || count === lastShownCount) return;
          lastEdit = now;
          lastShownCount = count;
          try {
            await ctx.api.editMessageText(
              ctx.chat!.id,
              status.message_id,
              `🌐 Discovering Shopify sites… *${count.toLocaleString()}* / ${target.toLocaleString()}`,
              { parse_mode: "Markdown" },
            );
          } catch {
            // ignore edit failures (e.g. message identical)
          }
        },
      });

      await ctx.api
        .deleteMessage(ctx.chat!.id, status.message_id)
        .catch(() => {});

      if (result.sites.length === 0) {
        await ctx.reply(
          "🟡 Could not discover any Shopify sites right now. The discovery sources may be rate-limited — try again in a minute.",
        );
        return;
      }

      const summary =
        `✅ Found *${result.sites.length.toLocaleString()}* Shopify site${result.sites.length === 1 ? "" : "s"}` +
        ` in ${(result.durationMs / 1000).toFixed(1)}s\n` +
        `Sources: ${result.sources.length ? result.sources.join(", ") : "—"}`;

      if (result.sites.length <= INLINE_LIMIT) {
        const list = result.sites
          .map((host, i) => `${i + 1}\\. \`${escapeMd(host)}\``)
          .join("\n");
        await sendLong(ctx, `${escapeMd(summary)}\n\n${list}`);
        await ctx.reply(
          "Tip: send any of these domains back to me to scrape its products.",
        );
      } else {
        const fileBody = result.sites.join("\n") + "\n";
        const fileName = `shopify_sites_${result.sites.length}.txt`;
        await ctx.replyWithDocument(
          new InputFile(Buffer.from(fileBody, "utf8"), fileName),
          {
            caption:
              `Found ${result.sites.length.toLocaleString()} Shopify sites in ${(result.durationMs / 1000).toFixed(1)}s.\n` +
              `Sources: ${result.sources.length ? result.sources.join(", ") : "—"}\n` +
              `Send any domain from the list back to me to scrape its products.`,
          },
        );
      }

      if (result.sites.length < target) {
        await ctx.reply(
          `ℹ️ Only ${result.sites.length.toLocaleString()} unique sites were available from the public indexes (you asked for ${target.toLocaleString()}).`,
        );
      }
    } catch (err) {
      logger.error({ err }, "Shopify discovery failed");
      await ctx.api
        .editMessageText(
          ctx.chat!.id,
          status.message_id,
          `❌ Discovery failed: ${(err as Error).message}`,
        )
        .catch(() => ctx.reply(`❌ Discovery failed: ${(err as Error).message}`));
    }
  });

  bot.callbackQuery(/^detail:(.+):(.+)$/, async (ctx) => {
    const domain = ctx.match[1]!;
    const handle = ctx.match[2]!;
    await ctx.answerCallbackQuery();
    await handleProductDetail(ctx, domain, handle);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;
    const domain = extractDomainFromText(text);
    if (!domain) {
      await ctx.reply(
        "Send me a `*.myshopify.com` URL or use /scrape and /search.",
        { parse_mode: "Markdown" },
      );
      return;
    }
    await handleScrape(ctx, domain, 30);
  });

  bot.catch((err) => {
    logger.error({ err: err.error }, "Telegram bot error");
  });

  return bot;
}

let runningBot: Bot | null = null;

export async function startShopifyBot(token: string): Promise<void> {
  if (runningBot) {
    logger.warn("Telegram bot already running, skipping start");
    return;
  }
  const bot = createShopifyBot(token);
  runningBot = bot;
  await bot.api.setMyCommands([
    { command: "start", description: "Show welcome message" },
    { command: "help", description: "How to use the bot" },
    { command: "scrape", description: "Scrape products from a Shopify store" },
    { command: "search", description: "Search products in a Shopify store" },
    { command: "scr", description: "Discover N Shopify sites (max 100000)" },
  ]);
  bot.start({
    onStart: (info) => {
      logger.info(
        { username: info.username, id: info.id },
        "Telegram bot started (long polling)",
      );
    },
    drop_pending_updates: true,
  });
}

export async function stopShopifyBot(): Promise<void> {
  if (!runningBot) return;
  await runningBot.stop();
  runningBot = null;
}
