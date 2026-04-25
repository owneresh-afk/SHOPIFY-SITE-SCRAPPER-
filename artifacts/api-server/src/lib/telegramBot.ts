import { Bot, InputFile, type Context } from "grammy";
import { logger } from "./logger";
import { discoverShopifySites } from "./shopifyDiscovery";

const MAX_DISCOVER = 100000;
const INLINE_LIMIT = 50;
const MAX_TELEGRAM_MSG = 3800;

function escapeMd(text: string): string {
  return text.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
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

async function handleDiscover(ctx: Context, requested: number): Promise<void> {
  const target = Math.min(MAX_DISCOVER, Math.max(1, Math.floor(requested)));

  await ctx.replyWithChatAction("typing");
  const status = await ctx.reply(
    `🌐 Scraping up to *${target.toLocaleString()}* Shopify websites…\nThis can take a while for large counts.`,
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
            `🌐 Scraping Shopify websites… *${count.toLocaleString()}* / ${target.toLocaleString()}`,
            { parse_mode: "Markdown" },
          );
        } catch {
          // ignore edit failures
        }
      },
    });

    await ctx.api
      .deleteMessage(ctx.chat!.id, status.message_id)
      .catch(() => {});

    if (result.sites.length === 0) {
      await ctx.reply(
        "🟡 Could not find any Shopify websites right now. The public indexes may be rate-limited — try again in a minute.",
      );
      return;
    }

    const summary =
      `✅ Found *${result.sites.length.toLocaleString()}* Shopify website${result.sites.length === 1 ? "" : "s"}` +
      ` in ${(result.durationMs / 1000).toFixed(1)}s\n` +
      `Sources: ${result.sources.length ? result.sources.join(", ") : "—"}`;

    if (result.sites.length <= INLINE_LIMIT) {
      const list = result.sites
        .map((host, i) => `${i + 1}\\. \`${escapeMd(host)}\``)
        .join("\n");
      await sendLong(ctx, `${escapeMd(summary)}\n\n${list}`);
    } else {
      const fileBody = result.sites.join("\n") + "\n";
      const fileName = `shopify_sites_${result.sites.length}.txt`;
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(fileBody, "utf8"), fileName),
        {
          caption:
            `Found ${result.sites.length.toLocaleString()} Shopify websites in ${(result.durationMs / 1000).toFixed(1)}s.\n` +
            `Sources: ${result.sources.length ? result.sources.join(", ") : "—"}`,
        },
      );
    }

    if (result.sites.length < target) {
      await ctx.reply(
        `ℹ️ Only ${result.sites.length.toLocaleString()} unique websites were available from the public indexes (you asked for ${target.toLocaleString()}).`,
      );
    }
  } catch (err) {
    logger.error({ err }, "Shopify discovery failed");
    await ctx.api
      .editMessageText(
        ctx.chat!.id,
        status.message_id,
        `❌ Scraping failed: ${(err as Error).message}`,
      )
      .catch(() =>
        ctx.reply(`❌ Scraping failed: ${(err as Error).message}`),
      );
  }
}

export function createShopifyBot(token: string): Bot {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      [
        "👋 *Shopify Website Scraper Bot*",
        "",
        "I find websites that have `.myshopify.com` in their domain.",
        "",
        "*Usage:*",
        "/scr `<count>` — scrape that many Shopify websites (max 100000)",
        "/help — show help",
        "",
        "*Examples:*",
        "`/scr 50` — get 50 Shopify websites",
        "`/scr 1000` — get 1000 Shopify websites as a file",
        "",
        "You can also just send me a number and I'll treat it as `/scr <number>`.",
      ].join("\n"),
      { parse_mode: "Markdown" },
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      [
        "*How to use this bot*",
        "",
        "/scr `<count>` — scrape that many `.myshopify.com` websites.",
        "  • Up to 50 results are sent inline in the chat.",
        "  • More than 50 are delivered as a `.txt` file (one domain per line).",
        "  • Maximum is 100000.",
        "",
        "Sources: Common Crawl public web index, DuckDuckGo HTML search.",
      ].join("\n"),
      { parse_mode: "Markdown" },
    );
  });

  bot.command("scr", async (ctx) => {
    const arg = (ctx.match ?? "").trim().split(/\s+/)[0];
    const requested = Number(arg);
    if (!arg || !Number.isFinite(requested) || requested < 1) {
      await ctx.reply(
        "Usage: `/scr <count>`\nExample: `/scr 50` returns 50 Shopify websites.\nMax: 100000.",
        { parse_mode: "Markdown" },
      );
      return;
    }
    await handleDiscover(ctx, requested);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;
    const asNumber = Number(text);
    if (Number.isFinite(asNumber) && asNumber >= 1) {
      await handleDiscover(ctx, asNumber);
      return;
    }
    await ctx.reply(
      "Send a number, or use `/scr <count>`. Example: `/scr 50`.",
      { parse_mode: "Markdown" },
    );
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
    {
      command: "scr",
      description: "Scrape N Shopify websites (max 100000)",
    },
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
