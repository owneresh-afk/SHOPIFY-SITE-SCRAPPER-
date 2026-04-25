import {
  Bot,
  InlineKeyboard,
  InputFile,
  type Context,
} from "grammy";
import { logger } from "./logger";
import { streamShopifyCandidates } from "./shopifyDiscovery";
import {
  resolveGenre,
  listKnownGenres,
  verifyBatch,
  type VerifiedStore,
} from "./shopifyVerifier";

const MAX_DISCOVER = 100000;
const INLINE_LIMIT = 30;
const VERIFY_CONCURRENCY = 12;
const VERIFY_BATCH_SIZE = 60;
const PROGRESS_EDIT_INTERVAL_MS = 3000;
const MAX_TELEGRAM_MSG = 3800;

interface ScanState {
  cancelled: boolean;
  startedAt: number;
}

const activeScans = new Map<string, ScanState>();

function scanKey(chatId: number | string): string {
  return String(chatId);
}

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
  for (const chunk of chunkMessage(text)) {
    await ctx.reply(chunk, {
      parse_mode: "MarkdownV2",
      link_preview_options: { is_disabled: true },
    });
  }
}

function progressBar(current: number, total: number, width = 16): string {
  const ratio = total > 0 ? Math.min(1, current / total) : 0;
  const filled = Math.round(ratio * width);
  const empty = width - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${Math.round(ratio * 100)}%`;
}

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s - m * 60);
  return `${m}m ${rem}s`;
}

function homeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🔎 Scrape 10", "preset:10")
    .text("🔎 Scrape 50", "preset:50")
    .text("🔎 Scrape 100", "preset:100")
    .row()
    .text("👕 Clothes", "genre:clothes")
    .text("💍 Jewelry", "genre:jewelry")
    .text("💄 Beauty", "genre:beauty")
    .row()
    .text("🏠 Home", "genre:home")
    .text("🐾 Pets", "genre:pets")
    .text("👟 Shoes", "genre:shoes")
    .row()
    .text("📖 How it works", "help:show");
}

function genrePickerKeyboard(count: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("👕 Clothes", `run:${count}:clothes:0`)
    .text("💍 Jewelry", `run:${count}:jewelry:0`)
    .text("💄 Beauty", `run:${count}:beauty:0`)
    .row()
    .text("🏠 Home", `run:${count}:home:0`)
    .text("🐾 Pets", `run:${count}:pets:0`)
    .text("👟 Shoes", `run:${count}:shoes:0`)
    .row()
    .text("📱 Electronics", `run:${count}:electronics:0`)
    .text("🍫 Food", `run:${count}:food:0`)
    .text("🎒 Bags", `run:${count}:bags:0`)
    .row()
    .text("🏅 Sports", `run:${count}:sports:0`)
    .text("🧸 Toys", `run:${count}:toys:0`)
    .text("⌚ Watches", `run:${count}:watches:0`)
    .row()
    .text("⏭ Skip — any genre", `run:${count}:_:0`);
}

function postRunKeyboard(
  count: number,
  genre: string | null,
  sureship: boolean,
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(
      "🔁 Run again",
      `run:${count}:${genre ?? "_"}:${sureship ? "1" : "0"}`,
    )
    .text("🎯 Pick a genre", `pick:${count}`);
  if (!sureship) {
    kb.row().text(
      "✅ Add SureShip filter",
      `run:${count}:${genre ?? "_"}:1`,
    );
  } else {
    kb.row().text(
      "🚫 Remove SureShip filter",
      `run:${count}:${genre ?? "_"}:0`,
    );
  }
  kb.row().text("📖 How it works", "help:show");
  return kb;
}

function cancelKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("⛔ Cancel", "cancel:scan");
}

interface ParsedArgs {
  count: number;
  genre: string | null;
  sureship: boolean;
  error?: string;
}

function parseScrArgs(raw: string): ParsedArgs {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { count: 0, genre: null, sureship: false, error: "missing-count" };
  }
  const countToken = tokens.shift()!;
  const n = Number(countToken);
  if (!Number.isFinite(n) || n < 1) {
    return { count: 0, genre: null, sureship: false, error: "bad-count" };
  }
  let sureship = false;
  const lastIdx = tokens.length - 1;
  if (lastIdx >= 0 && tokens[lastIdx]!.toLowerCase() === "sureship") {
    sureship = true;
    tokens.pop();
  }
  const genre = tokens.length > 0 ? tokens.join(" ").toLowerCase() : null;
  return {
    count: Math.min(MAX_DISCOVER, Math.floor(n)),
    genre,
    sureship,
  };
}

async function runScrape(
  ctx: Context,
  count: number,
  genreInput: string | null,
  sureship: boolean,
): Promise<void> {
  const rawChatId = ctx.chat?.id;
  if (rawChatId == null) return;
  const chatId: number = rawChatId;

  const key = scanKey(chatId);
  if (activeScans.has(key)) {
    await ctx.reply(
      "⚠️ A scrape is already running in this chat. Tap *Cancel* on the progress message first, or wait for it to finish.",
      { parse_mode: "Markdown" },
    );
    return;
  }

  const target = Math.min(MAX_DISCOVER, Math.max(1, Math.floor(count)));
  const genre = genreInput ? resolveGenre(genreInput) : null;
  if (genreInput && !genre) {
    await ctx.reply(
      `❌ Could not understand genre "${genreInput}". Try one of: ${listKnownGenres()
        .slice(0, 12)
        .join(", ")}.`,
    );
    return;
  }

  const state: ScanState = { cancelled: false, startedAt: Date.now() };
  activeScans.set(key, state);

  const filterLine =
    `Genre: *${genre ? escapeMd(genre.key) : "any"}*` +
    `   ·   Mode: *${sureship ? "SureShip ✅" : "Standard"}*`;

  const initialText =
    `🛍 *Shopify Website Scraper*\n` +
    `Target: *${target.toLocaleString()}*\n` +
    `${filterLine}\n\n` +
    `${escapeMd(progressBar(0, target))}\n` +
    `Found: 0   ·   Scanned: 0   ·   Sources: —\n` +
    `Elapsed: 0\\.0s`;

  const status = await ctx.reply(initialText, {
    parse_mode: "MarkdownV2",
    reply_markup: cancelKeyboard(),
  });

  const verified: VerifiedStore[] = [];
  let scanned = 0;
  const sources = new Set<string>();
  let lastEdit = 0;

  async function refreshProgress(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastEdit < PROGRESS_EDIT_INTERVAL_MS) return;
    lastEdit = now;
    const elapsed = (now - state.startedAt) / 1000;
    const text =
      `🛍 *Shopify Website Scraper*\n` +
      `Target: *${target.toLocaleString()}*\n` +
      `${filterLine}\n\n` +
      `${escapeMd(progressBar(verified.length, target))}\n` +
      `Found: *${verified.length.toLocaleString()}*   ·   Scanned: ${scanned.toLocaleString()}   ·   Sources: ${
        sources.size ? escapeMd([...sources].join(", ")) : "—"
      }\n` +
      `Elapsed: ${escapeMd(elapsed.toFixed(1))}s`;
    try {
      await ctx.api.editMessageText(chatId, status.message_id, text, {
        parse_mode: "MarkdownV2",
        reply_markup: cancelKeyboard(),
      });
    } catch {
      // ignore (Telegram rejects identical edits)
    }
  }

  try {
    let buffer: string[] = [];
    const candidateGen = streamShopifyCandidates({
      shouldCancel: () => state.cancelled,
      onSource: (src) => sources.add(src),
    });

    async function flushBatch(): Promise<boolean> {
      if (buffer.length === 0) return true;
      const batch = buffer;
      buffer = [];
      let stopRequested = false;
      await verifyBatch(
        batch,
        { genre, sureship },
        VERIFY_CONCURRENCY,
        (store) => {
          scanned += 1;
          if (state.cancelled) {
            stopRequested = true;
            return false;
          }
          if (store) {
            verified.push(store);
            if (verified.length >= target) {
              stopRequested = true;
              return false;
            }
          }
          return true;
        },
      );
      await refreshProgress();
      if (stopRequested) return false;
      return true;
    }

    for await (const candidate of candidateGen) {
      if (state.cancelled) break;
      buffer.push(candidate);
      if (buffer.length >= VERIFY_BATCH_SIZE) {
        const cont = await flushBatch();
        if (!cont) break;
      }
    }
    if (!state.cancelled && verified.length < target) {
      await flushBatch();
    }

    await refreshProgress(true);
    await ctx.api
      .editMessageReplyMarkup(chatId, status.message_id, {})
      .catch(() => {});

    if (verified.length === 0) {
      await ctx.reply(
        state.cancelled
          ? "🛑 Scrape cancelled. No verified stores returned."
          : "🟡 No verified Shopify stores matched your filters. Try a broader genre, drop the SureShip filter, or try again later.",
        { reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship) },
      );
      return;
    }

    const elapsed = Date.now() - state.startedAt;
    const summary =
      `✅ *Done in ${escapeMd(formatDuration(elapsed))}*\n` +
      `Verified *${verified.length.toLocaleString()}* real Shopify website${verified.length === 1 ? "" : "s"}\n` +
      `${filterLine}\n` +
      `Scanned ${scanned.toLocaleString()} candidates`;

    if (verified.length <= INLINE_LIMIT) {
      const lines = verified
        .map((s, i) => {
          const vendor = s.vendor ? ` — _${escapeMd(s.vendor)}_` : "";
          return (
            `${i + 1}\\. [${escapeMd(s.domain)}](${escapeMd(s.url)})${vendor}\n` +
            `   📦 ${s.productCount} products · ✅ ${s.inStockCount} in stock`
          );
        })
        .join("\n");
      await sendLong(ctx, `${summary}\n\n${lines}`);
    } else {
      const fileBody =
        verified
          .map(
            (s) =>
              `${s.domain}\t${s.productCount}\t${s.inStockCount}\t${s.vendor ?? ""}`,
          )
          .join("\n") + "\n";
      const header =
        "# domain\tproducts\tin_stock\tvendor\n" +
        `# generated_at=${new Date().toISOString()}\n` +
        `# filter_genre=${genre?.key ?? "any"}\tsureship=${sureship ? "1" : "0"}\n`;
      const fileName = `shopify_sites_${verified.length}${
        genre ? `_${genre.key}` : ""
      }${sureship ? "_sureship" : ""}.tsv`;
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(header + fileBody, "utf8"), fileName),
        {
          caption:
            `Verified ${verified.length.toLocaleString()} Shopify websites in ${formatDuration(elapsed)}.\n` +
            `Genre: ${genre?.key ?? "any"} · Mode: ${sureship ? "SureShip" : "Standard"}\n` +
            `Scanned ${scanned.toLocaleString()} candidates.`,
        },
      );
    }

    if (verified.length < target) {
      await ctx.reply(
        `ℹ️ Only ${verified.length.toLocaleString()} stores passed the filters (you asked for ${target.toLocaleString()}). The public indexes may not have more matching stores right now.`,
        {
          reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship),
        },
      );
    } else {
      await ctx.reply("What next?", {
        reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship),
      });
    }
  } catch (err) {
    logger.error({ err }, "Scrape failed");
    await ctx.reply(`❌ Scrape failed: ${(err as Error).message}`);
  } finally {
    activeScans.delete(key);
  }
}

export function createShopifyBot(token: string): Bot {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      [
        "🛍 *Shopify Website Scraper*",
        "",
        "Find *real, live* `.myshopify.com` websites — verified live, optionally filtered by genre.",
        "",
        "*Commands*",
        "`/scr <count>` — scrape that many verified stores",
        "`/scr <count> <genre>` — filter by genre (clothes, jewelry, beauty…)",
        "`/scr <count> <genre> sureship` — strict mode: well-stocked active stores only",
        "",
        "*Examples*",
        "• `/scr 50`",
        "• `/scr 50 clothes`",
        "• `/scr 50 clothes sureship`",
        "",
        "Tap a button below or send any number to start.",
      ].join("\n"),
      { parse_mode: "Markdown", reply_markup: homeKeyboard() },
    );
  });

  bot.command("help", async (ctx) => {
    await sendHelp(ctx);
  });

  bot.command("genres", async (ctx) => {
    const list = listKnownGenres().join(", ");
    await ctx.reply(
      `*Recognized genres*\n${list}\n\nYou can also type any other word — it will be matched against product titles, types, and tags.`,
      { parse_mode: "Markdown" },
    );
  });

  bot.command("cancel", async (ctx) => {
    const key = scanKey(ctx.chat!.id);
    const scan = activeScans.get(key);
    if (!scan) {
      await ctx.reply("Nothing to cancel — no scrape is running.");
      return;
    }
    scan.cancelled = true;
    await ctx.reply("⛔ Cancelling current scrape…");
  });

  bot.command("scr", async (ctx) => {
    const parsed = parseScrArgs(ctx.match ?? "");
    if (parsed.error === "missing-count") {
      await ctx.reply(
        [
          "*Usage*",
          "`/scr <count>` — scrape that many stores",
          "`/scr <count> <genre>` — filter by genre",
          "`/scr <count> <genre> sureship` — strict mode",
          "",
          "*Examples*",
          "`/scr 50`",
          "`/scr 50 clothes`",
          "`/scr 50 clothes sureship`",
          "",
          `Max: ${MAX_DISCOVER.toLocaleString()}`,
        ].join("\n"),
        { parse_mode: "Markdown", reply_markup: homeKeyboard() },
      );
      return;
    }
    if (parsed.error === "bad-count") {
      await ctx.reply("❌ The count must be a positive number, e.g. `/scr 50`.", {
        parse_mode: "Markdown",
      });
      return;
    }
    await runScrape(ctx, parsed.count, parsed.genre, parsed.sureship);
  });

  bot.callbackQuery(/^preset:(\d+)$/, async (ctx) => {
    const n = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await runScrape(ctx, n, null, false);
  });

  bot.callbackQuery(/^genre:(.+)$/, async (ctx) => {
    const genre = ctx.match[1]!;
    await ctx.answerCallbackQuery();
    await runScrape(ctx, 30, genre, false);
  });

  bot.callbackQuery(/^pick:(\d+)$/, async (ctx) => {
    const count = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await ctx.reply(`🎯 Pick a genre for *${count}* stores:`, {
      parse_mode: "Markdown",
      reply_markup: genrePickerKeyboard(count),
    });
  });

  bot.callbackQuery(/^run:(\d+):([^:]+):(0|1)$/, async (ctx) => {
    const count = Number(ctx.match[1]);
    const genreRaw = ctx.match[2]!;
    const genre = genreRaw === "_" ? null : genreRaw;
    const sureship = ctx.match[3] === "1";
    await ctx.answerCallbackQuery();
    await runScrape(ctx, count, genre, sureship);
  });

  bot.callbackQuery("cancel:scan", async (ctx) => {
    const key = scanKey(ctx.chat!.id);
    const scan = activeScans.get(key);
    if (!scan) {
      await ctx.answerCallbackQuery({ text: "No active scrape." });
      return;
    }
    scan.cancelled = true;
    await ctx.answerCallbackQuery({ text: "Cancelling…" });
  });

  bot.callbackQuery("help:show", async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendHelp(ctx);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;
    const parsed = parseScrArgs(text);
    if (!parsed.error) {
      await runScrape(ctx, parsed.count, parsed.genre, parsed.sureship);
      return;
    }
    await ctx.reply(
      "Send a number, or use `/scr <count> [genre] [sureship]`. Example: `/scr 50 clothes sureship`.",
      { parse_mode: "Markdown", reply_markup: homeKeyboard() },
    );
  });

  bot.catch((err) => {
    logger.error({ err: err.error }, "Telegram bot error");
  });

  return bot;
}

async function sendHelp(ctx: Context): Promise<void> {
  await ctx.reply(
    [
      "*How it works*",
      "",
      "1\\. I pull `.myshopify.com` candidates from public web indexes \\(Common Crawl, DuckDuckGo\\)\\.",
      "2\\. I verify each one by hitting its public `/products\\.json` endpoint — only *real, live* stores with at least one product are returned\\.",
      "3\\. If you specify a genre, I check that the store actually sells that kind of product\\.",
      "4\\. *SureShip* mode is strict: store must have at least 10 products, at least 3 in stock, and at least 5 with real prices — i\\.e\\. operational and ready to ship\\.",
      "",
      "*Tips*",
      "• Larger counts take longer because every store is verified live\\.",
      "• Tap *Cancel* anytime\\.",
      "• Type `/genres` for the recognized genre list \\(any other word also works as a keyword\\)\\.",
    ].join("\n"),
    { parse_mode: "MarkdownV2", reply_markup: homeKeyboard() },
  );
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
    { command: "start", description: "Welcome screen" },
    { command: "scr", description: "Scrape Shopify websites (with filters)" },
    { command: "genres", description: "List recognized genres" },
    { command: "cancel", description: "Cancel current scrape" },
    { command: "help", description: "How the bot works" },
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
