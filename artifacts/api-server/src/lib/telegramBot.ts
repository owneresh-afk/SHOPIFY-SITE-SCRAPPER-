import {
  Bot,
  InlineKeyboard,
  InputFile,
  type Context,
} from "grammy";
import { logger } from "./logger";
import { streamShopifyCandidates } from "./shopifyDiscovery";
import {
  resolveCountry,
  resolveGenre,
  listKnownCountries,
  listKnownGenres,
  verifyBatch,
  type CountrySpec,
  type VerifiedStore,
} from "./shopifyVerifier";
import {
  getActiveScanCount,
  getAllUserIds,
  getStats,
  getUser,
  getUserCount,
  listActiveScans,
  listUsers,
  recordInteraction,
  recordScrapeFinish,
  recordScrapeStart,
  updateScrapeProgress,
} from "./botStats";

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

const activeScanStates = new Map<string, ScanState>();

function scanKey(chatId: number | string): string {
  return String(chatId);
}

function getAdminId(): number | null {
  const raw = process.env.TELEGRAM_ADMIN_ID;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function isAdmin(ctx: Context): boolean {
  const adminId = getAdminId();
  return adminId != null && ctx.from?.id === adminId;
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

function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  const s = Math.round(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function userLabel(
  username: string | null,
  firstName: string | null,
  userId: number,
): string {
  if (username) return `@${username}`;
  if (firstName) return `${firstName} (${userId})`;
  return String(userId);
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

function runCb(
  count: number,
  genre: string | null,
  sureship: boolean,
  country: string | null,
): string {
  return `run:${count}:${genre ?? "_"}:${sureship ? "1" : "0"}:${country ?? "_"}`;
}

function genrePickerKeyboard(count: number, country: string | null = null): InlineKeyboard {
  const c = country;
  return new InlineKeyboard()
    .text("👕 Clothes", runCb(count, "clothes", false, c))
    .text("💍 Jewelry", runCb(count, "jewelry", false, c))
    .text("💄 Beauty", runCb(count, "beauty", false, c))
    .row()
    .text("🏠 Home", runCb(count, "home", false, c))
    .text("🐾 Pets", runCb(count, "pets", false, c))
    .text("👟 Shoes", runCb(count, "shoes", false, c))
    .row()
    .text("📱 Electronics", runCb(count, "electronics", false, c))
    .text("🍫 Food", runCb(count, "food", false, c))
    .text("🎒 Bags", runCb(count, "bags", false, c))
    .row()
    .text("🏅 Sports", runCb(count, "sports", false, c))
    .text("🧸 Toys", runCb(count, "toys", false, c))
    .text("⌚ Watches", runCb(count, "watches", false, c))
    .row()
    .text("⏭ Skip — any genre", runCb(count, null, false, c));
}

function countryPickerKeyboard(
  count: number,
  genre: string | null,
  sureship: boolean,
): InlineKeyboard {
  return new InlineKeyboard()
    .text("🇮🇳 India", runCb(count, genre, sureship, "india"))
    .text("🇺🇸 USA", runCb(count, genre, sureship, "usa"))
    .text("🇬🇧 UK", runCb(count, genre, sureship, "uk"))
    .row()
    .text("🇨🇦 Canada", runCb(count, genre, sureship, "canada"))
    .text("🇦🇺 Australia", runCb(count, genre, sureship, "australia"))
    .text("🇩🇪 Germany", runCb(count, genre, sureship, "germany"))
    .row()
    .text("🇫🇷 France", runCb(count, genre, sureship, "france"))
    .text("🇦🇪 UAE", runCb(count, genre, sureship, "uae"))
    .text("🇸🇬 Singapore", runCb(count, genre, sureship, "singapore"))
    .row()
    .text("🇯🇵 Japan", runCb(count, genre, sureship, "japan"))
    .text("🇧🇷 Brazil", runCb(count, genre, sureship, "brazil"))
    .text("🇲🇽 Mexico", runCb(count, genre, sureship, "mexico"))
    .row()
    .text("🌍 Any country", runCb(count, genre, sureship, null));
}

function postRunKeyboard(
  count: number,
  genre: string | null,
  sureship: boolean,
  country: string | null,
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🔁 Run again", runCb(count, genre, sureship, country))
    .text("🎯 Pick a genre", `pick:${count}:${country ?? "_"}`);
  kb.row().text("🌍 Pick a country", `cpick:${count}:${genre ?? "_"}:${sureship ? "1" : "0"}`);
  if (!sureship) {
    kb.row().text("✅ Add SureShip filter", runCb(count, genre, true, country));
  } else {
    kb.row().text("🚫 Remove SureShip filter", runCb(count, genre, false, country));
  }
  kb.row().text("📖 How it works", "help:show");
  return kb;
}

function cancelKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("⛔ Cancel", "cancel:scan");
}

function adminKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("👥 Users", "admin:users")
    .text("🏃 Active scans", "admin:active")
    .row()
    .text("📊 Stats", "admin:stats")
    .text("🔄 Refresh", "admin:refresh");
}

interface ParsedArgs {
  count: number;
  genre: string | null;
  sureship: boolean;
  country: string | null;
  error?: string;
}

function parseScrArgs(raw: string): ParsedArgs {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { count: 0, genre: null, sureship: false, country: null, error: "missing-count" };
  }
  const countToken = tokens.shift()!;
  const n = Number(countToken);
  if (!Number.isFinite(n) || n < 1) {
    return { count: 0, genre: null, sureship: false, country: null, error: "bad-count" };
  }
  // Walk remaining tokens left to right, classifying each as
  // sureship-flag, country, or part of the genre phrase.
  let sureship = false;
  let country: string | null = null;
  const genreParts: string[] = [];
  // Greedy multi-word country match: try longest run first.
  const remaining = tokens.map((t) => t.toLowerCase());
  let i = 0;
  while (i < remaining.length) {
    const tok = remaining[i]!;
    if (tok === "sureship" || tok === "sure-ship" || tok === "sure_ship") {
      sureship = true;
      i += 1;
      continue;
    }
    // Try multi-word country matches up to 3 tokens
    let matched = false;
    for (let span = Math.min(3, remaining.length - i); span >= 1; span--) {
      const phrase = remaining.slice(i, i + span).join(" ");
      const c = resolveCountry(phrase);
      if (c && country == null) {
        country = c.key;
        i += span;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    genreParts.push(tok);
    i += 1;
  }
  const genre = genreParts.length > 0 ? genreParts.join(" ") : null;
  return {
    count: Math.min(MAX_DISCOVER, Math.floor(n)),
    genre,
    sureship,
    country,
  };
}

async function runScrape(
  ctx: Context,
  count: number,
  genreInput: string | null,
  sureship: boolean,
  countryInput: string | null = null,
): Promise<void> {
  const rawChatId = ctx.chat?.id;
  if (rawChatId == null) return;
  const chatId: number = rawChatId;
  const userId = ctx.from?.id ?? 0;

  const key = scanKey(chatId);
  if (activeScanStates.has(key)) {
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
  const country: CountrySpec | null = countryInput
    ? resolveCountry(countryInput)
    : null;
  if (countryInput && !country) {
    await ctx.reply(
      `❌ Could not understand country "${countryInput}". Try names like: india, usa, uk, canada, australia, germany, france, uae, singapore, japan, brazil.`,
    );
    return;
  }

  const state: ScanState = { cancelled: false, startedAt: Date.now() };
  activeScanStates.set(key, state);
  recordScrapeStart({
    chatId,
    userId,
    username: ctx.from?.username ?? null,
    firstName: ctx.from?.first_name ?? null,
    startedAt: state.startedAt,
    target,
    genre: genre?.key ?? null,
    sureship,
    scanned: 0,
    found: 0,
  });

  const filterLine =
    `Genre: *${genre ? escapeMd(genre.key) : "any"}*` +
    `   ·   Mode: *${sureship ? "SureShip ✅" : "Standard"}*` +
    (country ? `   ·   Ships to: *${escapeMd(country.display)} 🌍*` : "");

  const initialText =
    `🛍 *Shopify Website Scraper*\n` +
    `Target: *${target.toLocaleString()}*\n` +
    `${filterLine}\n\n` +
    `${escapeMd(progressBar(0, target))}\n` +
    `Found: 0   ·   Scanned: 0   ·   Sources: warming up\\.\\.\\.\n` +
    `Elapsed: 0\\.0s`;

  const status = await ctx.reply(initialText, {
    parse_mode: "MarkdownV2",
    reply_markup: cancelKeyboard(),
  });

  const verified: VerifiedStore[] = [];
  let scanned = 0;
  const sources = new Set<string>();
  let lastEdit = 0;
  let lastRenderedSig = "";

  async function refreshProgress(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastEdit < PROGRESS_EDIT_INTERVAL_MS) return;
    lastEdit = now;
    const elapsed = (now - state.startedAt) / 1000;
    const sourceLabel = sources.size
      ? [...sources].join(", ")
      : "warming up...";
    const sig = `${verified.length}|${scanned}|${sourceLabel}|${elapsed.toFixed(1)}`;
    if (sig === lastRenderedSig) return;
    lastRenderedSig = sig;
    const text =
      `🛍 *Shopify Website Scraper*\n` +
      `Target: *${target.toLocaleString()}*\n` +
      `${filterLine}\n\n` +
      `${escapeMd(progressBar(verified.length, target))}\n` +
      `Found: *${verified.length.toLocaleString()}*   ·   Scanned: ${scanned.toLocaleString()}   ·   Sources: ${escapeMd(sourceLabel)}\n` +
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

  // Periodic ticker so the elapsed time / "warming up" line updates even
  // before the first batch of candidates arrives from Common Crawl.
  const ticker = setInterval(() => {
    void refreshProgress();
  }, PROGRESS_EDIT_INTERVAL_MS);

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
        { genre, sureship, country },
        VERIFY_CONCURRENCY,
        (store) => {
          scanned += 1;
          updateScrapeProgress(chatId, scanned, verified.length);
          if (state.cancelled) {
            stopRequested = true;
            return false;
          }
          if (store) {
            verified.push(store);
            updateScrapeProgress(chatId, scanned, verified.length);
            if (verified.length >= target) {
              stopRequested = true;
              return false;
            }
          }
          // Fire-and-forget; throttled inside refreshProgress.
          void refreshProgress();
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
      if (state.cancelled) {
        await ctx.reply(
          `🛑 Scrape cancelled. Scanned ${scanned.toLocaleString()} candidates, no verified stores returned.`,
          { reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship, country?.key ?? null) },
        );
      } else {
        const activeFilters: string[] = [];
        if (genre) activeFilters.push(`genre=${genre.key}`);
        if (sureship) activeFilters.push("sureship");
        if (country) activeFilters.push(`ships_to=${country.display}`);
        const filterSummary = activeFilters.length
          ? activeFilters.join(" · ")
          : "no filters";
        const hints: string[] = [];
        if (country) hints.push("• Drop the country filter (most stores have no public shipping policy)");
        if (sureship) hints.push("• Drop the *sureship* flag (most candidates have <10 products)");
        if (genre) hints.push("• Try a broader genre or remove it");
        if (hints.length === 0) {
          hints.push("• Try again — public indexes are best-effort and rotate over time");
        }
        await ctx.reply(
          [
            `🟡 *0 verified stores* matched after scanning *${escapeMd(scanned.toLocaleString())}* candidates\\.`,
            `Active filters: ${escapeMd(filterSummary)}`,
            "",
            "*Things to try:*",
            ...hints.map(escapeMd),
          ].join("\n"),
          {
            parse_mode: "MarkdownV2",
            reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship, country?.key ?? null),
          },
        );
      }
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
        `# filter_genre=${genre?.key ?? "any"}\tsureship=${sureship ? "1" : "0"}\tships_to=${country?.code ?? "any"}\n`;
      const fileName = `shopify_sites_${verified.length}${
        genre ? `_${genre.key}` : ""
      }${sureship ? "_sureship" : ""}${country ? `_${country.code}` : ""}.tsv`;
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(header + fileBody, "utf8"), fileName),
        {
          caption:
            `Verified ${verified.length.toLocaleString()} Shopify websites in ${formatDuration(elapsed)}.\n` +
            `Genre: ${genre?.key ?? "any"} · Mode: ${sureship ? "SureShip" : "Standard"}${country ? ` · Ships to: ${country.display}` : ""}\n` +
            `Scanned ${scanned.toLocaleString()} candidates.`,
        },
      );
    }

    if (verified.length < target) {
      await ctx.reply(
        `ℹ️ Only ${verified.length.toLocaleString()} stores passed the filters (you asked for ${target.toLocaleString()}). The public indexes may not have more matching stores right now.`,
        {
          reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship, country?.key ?? null),
        },
      );
    } else {
      await ctx.reply("What next?", {
        reply_markup: postRunKeyboard(target, genre?.key ?? null, sureship, country?.key ?? null),
      });
    }
  } catch (err) {
    logger.error({ err }, "Scrape failed");
    await ctx.reply(`❌ Scrape failed: ${(err as Error).message}`);
  } finally {
    clearInterval(ticker);
    activeScanStates.delete(key);
    recordScrapeFinish(chatId, userId, verified.length, scanned);
  }
}

function buildAdminPanelText(): string {
  const stats = getStats();
  const uptimeMs = Date.now() - stats.startedAt;
  const active = listActiveScans();
  const recent = listUsers(8, "lastSeen");
  const lines: string[] = [];
  lines.push(`🛠 *Admin Panel*`);
  lines.push("");
  lines.push(`*Bot uptime:* ${escapeMd(formatDuration(uptimeMs))}`);
  lines.push(`*Total users:* ${getUserCount()}`);
  lines.push(`*Total commands:* ${stats.totalCommands.toLocaleString()}`);
  lines.push(`*Total scrapes:* ${stats.totalScrapes.toLocaleString()}`);
  lines.push(
    `*Total verified sites:* ${stats.totalSitesFound.toLocaleString()}`,
  );
  lines.push(
    `*Total candidates scanned:* ${stats.totalCandidatesScanned.toLocaleString()}`,
  );
  lines.push("");
  lines.push(`*Active scans \\(${active.length}\\):*`);
  if (active.length === 0) {
    lines.push("_none_");
  } else {
    for (const s of active.slice(0, 10)) {
      const who = userLabel(s.username, s.firstName, s.userId);
      const filter =
        (s.genre ? s.genre : "any") + (s.sureship ? " · sureship" : "");
      const elapsed = formatDuration(Date.now() - s.startedAt);
      lines.push(
        `• ${escapeMd(who)} \\(id:${s.userId}\\) → ${s.found}/${s.target} · ${escapeMd(filter)} · ${escapeMd(elapsed)}`,
      );
    }
  }
  lines.push("");
  lines.push(`*Recent users \\(${Math.min(recent.length, 8)}\\):*`);
  if (recent.length === 0) {
    lines.push("_none yet_");
  } else {
    for (const u of recent) {
      const who = userLabel(u.username, u.firstName, u.userId);
      lines.push(
        `• ${escapeMd(who)} \\(id:${u.userId}\\) — ${u.totalCommands} cmds · ${u.totalScrapes} scrapes · last ${escapeMd(formatRelative(u.lastSeen))}`,
      );
    }
  }
  return lines.join("\n");
}

function buildUsersListText(): string {
  const all = listUsers(50, "totalCommands");
  const lines: string[] = [];
  lines.push(`👥 *All users \\(${getUserCount()} total, top ${Math.min(all.length, 50)} by activity\\)*`);
  lines.push("");
  if (all.length === 0) {
    lines.push("_none yet_");
    return lines.join("\n");
  }
  all.forEach((u, i) => {
    const who = userLabel(u.username, u.firstName, u.userId);
    lines.push(
      `${i + 1}\\. ${escapeMd(who)} \\(id:${u.userId}\\)\n` +
        `   ${u.totalCommands} cmds · ${u.totalScrapes} scrapes · ${u.totalSitesFound} sites · last ${escapeMd(formatRelative(u.lastSeen))}`,
    );
  });
  return lines.join("\n");
}

function buildActiveScansText(): string {
  const active = listActiveScans();
  const lines: string[] = [];
  lines.push(`🏃 *Active scans \\(${active.length}\\)*`);
  lines.push("");
  if (active.length === 0) {
    lines.push("_no scrapes running right now_");
    return lines.join("\n");
  }
  active.forEach((s, i) => {
    const who = userLabel(s.username, s.firstName, s.userId);
    const filter =
      (s.genre ? s.genre : "any") + (s.sureship ? " · sureship" : "");
    const elapsed = formatDuration(Date.now() - s.startedAt);
    const pct =
      s.target > 0
        ? Math.round(Math.min(1, s.found / s.target) * 100)
        : 0;
    lines.push(
      `${i + 1}\\. ${escapeMd(who)} \\(id:${s.userId}\\)\n` +
        `   ${escapeMd(progressBar(s.found, s.target, 12))}\n` +
        `   Found ${s.found}/${s.target} \\(${pct}%\\) · Scanned ${s.scanned} · Filter ${escapeMd(filter)} · ${escapeMd(elapsed)}`,
    );
  });
  return lines.join("\n");
}

function buildStatsText(): string {
  const stats = getStats();
  const uptimeMs = Date.now() - stats.startedAt;
  const lines: string[] = [];
  lines.push(`📊 *Bot Stats*`);
  lines.push("");
  lines.push(`*Uptime:* ${escapeMd(formatDuration(uptimeMs))}`);
  lines.push(`*Users:* ${getUserCount()}`);
  lines.push(`*Active scans:* ${getActiveScanCount()}`);
  lines.push(`*Total commands:* ${stats.totalCommands.toLocaleString()}`);
  lines.push(`*Total scrapes:* ${stats.totalScrapes.toLocaleString()}`);
  lines.push(
    `*Total verified sites:* ${stats.totalSitesFound.toLocaleString()}`,
  );
  lines.push(
    `*Total candidates scanned:* ${stats.totalCandidatesScanned.toLocaleString()}`,
  );
  return lines.join("\n");
}

export function createShopifyBot(token: string): Bot {
  const bot = new Bot(token);

  // Track every interaction (commands, callbacks, plain messages).
  bot.use(async (ctx, next) => {
    if (ctx.from?.id) {
      const command =
        ctx.message?.text?.startsWith("/")
          ? ctx.message.text.split(/\s+/)[0]
          : ctx.callbackQuery
            ? `cb:${ctx.callbackQuery.data ?? ""}`
            : null;
      recordInteraction({
        userId: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
        lastName: ctx.from.last_name ?? null,
        command,
      });
    }
    await next();
  });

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
        "`/scr <count> <genre> sureship <country>` — also verify the store ships to that country",
        "`/whoami` — show your Telegram ID",
        "",
        "*Examples*",
        "• `/scr 50`",
        "• `/scr 50 clothes`",
        "• `/scr 50 clothes sureship`",
        "• `/scr 50 clothes sureship india`",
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

  bot.command("whoami", async (ctx) => {
    const u = ctx.from;
    if (!u) {
      await ctx.reply("Could not read your user info.");
      return;
    }
    await ctx.reply(
      [
        "*Your Telegram identity*",
        `User ID: \`${u.id}\``,
        u.username ? `Username: @${u.username}` : null,
        u.first_name ? `Name: ${u.first_name}${u.last_name ? " " + u.last_name : ""}` : null,
        `Chat ID: \`${ctx.chat?.id ?? "?"}\``,
      ]
        .filter(Boolean)
        .join("\n"),
      { parse_mode: "Markdown" },
    );
  });

  bot.command("cancel", async (ctx) => {
    const key = scanKey(ctx.chat!.id);
    const scan = activeScanStates.get(key);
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
          "`/scr <count> <genre> sureship <country>` — verify ships-to country",
          "",
          "*Examples*",
          "`/scr 50`",
          "`/scr 50 clothes`",
          "`/scr 50 clothes sureship`",
          "`/scr 50 clothes sureship india`",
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
    await runScrape(ctx, parsed.count, parsed.genre, parsed.sureship, parsed.country);
  });

  // ----- Admin commands -----
  bot.command("admin", async (ctx) => {
    if (!isAdmin(ctx)) {
      const adminId = getAdminId();
      await ctx.reply(
        adminId
          ? `🔒 Admin only. Your ID: \`${ctx.from?.id ?? "?"}\``
          : `🔒 Admin not configured yet. Set the *TELEGRAM_ADMIN_ID* secret to your Telegram user ID. Yours is: \`${ctx.from?.id ?? "?"}\``,
        { parse_mode: "Markdown" },
      );
      return;
    }
    await ctx.reply(buildAdminPanelText(), {
      parse_mode: "MarkdownV2",
      reply_markup: adminKeyboard(),
    });
  });

  bot.command("users", async (ctx) => {
    if (!isAdmin(ctx)) return;
    await sendLong(ctx, buildUsersListText());
  });

  bot.command("active", async (ctx) => {
    if (!isAdmin(ctx)) return;
    await sendLong(ctx, buildActiveScansText());
  });

  bot.command("stats", async (ctx) => {
    if (!isAdmin(ctx)) return;
    await ctx.reply(buildStatsText(), { parse_mode: "MarkdownV2" });
  });

  bot.command("user", async (ctx) => {
    if (!isAdmin(ctx)) return;
    const arg = (ctx.match ?? "").trim();
    const id = Number(arg);
    if (!Number.isFinite(id)) {
      await ctx.reply("Usage: `/user <userId>`", { parse_mode: "Markdown" });
      return;
    }
    const u = getUser(id);
    if (!u) {
      await ctx.reply(`No user with ID ${id} has interacted with the bot.`);
      return;
    }
    const who = userLabel(u.username, u.firstName, u.userId);
    await ctx.reply(
      [
        `*User ${escapeMd(who)}*`,
        `ID: \`${u.userId}\``,
        u.username ? `Username: @${escapeMd(u.username)}` : null,
        u.firstName ? `Name: ${escapeMd(u.firstName)}${u.lastName ? " " + escapeMd(u.lastName) : ""}` : null,
        `First seen: ${escapeMd(formatRelative(u.firstSeen))}`,
        `Last seen: ${escapeMd(formatRelative(u.lastSeen))}`,
        `Total commands: ${u.totalCommands}`,
        `Last command: ${u.lastCommand ? `\`${escapeMd(u.lastCommand)}\`` : "_none_"}`,
        `Total scrapes: ${u.totalScrapes}`,
        `Total verified sites: ${u.totalSitesFound}`,
      ]
        .filter(Boolean)
        .join("\n"),
      { parse_mode: "MarkdownV2" },
    );
  });

  bot.command("broadcast", async (ctx) => {
    if (!isAdmin(ctx)) return;
    const message = (ctx.match ?? "").trim();
    if (!message) {
      await ctx.reply("Usage: `/broadcast <message>`", { parse_mode: "Markdown" });
      return;
    }
    const ids = getAllUserIds();
    let sent = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        await ctx.api.sendMessage(id, `📢 ${message}`);
        sent += 1;
      } catch {
        failed += 1;
      }
    }
    await ctx.reply(`Broadcast complete. Sent: ${sent}, failed: ${failed}.`);
  });

  // ----- Callbacks -----
  bot.callbackQuery(/^preset:(\d+)$/, async (ctx) => {
    const n = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await runScrape(ctx, n, null, false, null);
  });

  bot.callbackQuery(/^genre:(.+)$/, async (ctx) => {
    const genre = ctx.match[1]!;
    await ctx.answerCallbackQuery();
    await runScrape(ctx, 30, genre, false, null);
  });

  bot.callbackQuery(/^pick:(\d+):([^:]+)$/, async (ctx) => {
    const count = Number(ctx.match[1]);
    const countryRaw = ctx.match[2]!;
    const country = countryRaw === "_" ? null : countryRaw;
    await ctx.answerCallbackQuery();
    await ctx.reply(`🎯 Pick a genre for *${count}* stores:`, {
      parse_mode: "Markdown",
      reply_markup: genrePickerKeyboard(count, country),
    });
  });

  bot.callbackQuery(/^cpick:(\d+):([^:]+):(0|1)$/, async (ctx) => {
    const count = Number(ctx.match[1]);
    const genreRaw = ctx.match[2]!;
    const genre = genreRaw === "_" ? null : genreRaw;
    const sureship = ctx.match[3] === "1";
    await ctx.answerCallbackQuery();
    await ctx.reply(`🌍 Pick a country to verify shipping for *${count}* stores:`, {
      parse_mode: "Markdown",
      reply_markup: countryPickerKeyboard(count, genre, sureship),
    });
  });

  bot.callbackQuery(/^run:(\d+):([^:]+):(0|1):([^:]+)$/, async (ctx) => {
    const count = Number(ctx.match[1]);
    const genreRaw = ctx.match[2]!;
    const genre = genreRaw === "_" ? null : genreRaw;
    const sureship = ctx.match[3] === "1";
    const countryRaw = ctx.match[4]!;
    const country = countryRaw === "_" ? null : countryRaw;
    await ctx.answerCallbackQuery();
    await runScrape(ctx, count, genre, sureship, country);
  });

  bot.callbackQuery("cancel:scan", async (ctx) => {
    const key = scanKey(ctx.chat!.id);
    const scan = activeScanStates.get(key);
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

  // Admin callbacks
  bot.callbackQuery(/^admin:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: "🔒 Admin only" });
      return;
    }
    const action = ctx.match[1]!;
    await ctx.answerCallbackQuery();
    if (action === "users") {
      await sendLong(ctx, buildUsersListText());
    } else if (action === "active") {
      await sendLong(ctx, buildActiveScansText());
    } else if (action === "stats") {
      await ctx.reply(buildStatsText(), { parse_mode: "MarkdownV2" });
    } else if (action === "refresh") {
      try {
        await ctx.editMessageText(buildAdminPanelText(), {
          parse_mode: "MarkdownV2",
          reply_markup: adminKeyboard(),
        });
      } catch {
        await ctx.reply(buildAdminPanelText(), {
          parse_mode: "MarkdownV2",
          reply_markup: adminKeyboard(),
        });
      }
    }
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;
    const parsed = parseScrArgs(text);
    if (!parsed.error) {
      await runScrape(ctx, parsed.count, parsed.genre, parsed.sureship, parsed.country);
      return;
    }
    await ctx.reply(
      "Send a number, or use `/scr <count> [genre] [sureship] [country]`. Example: `/scr 50 clothes sureship india`.",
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
      "5\\. If you specify a country \\(e\\.g\\. `/scr 50 clothes sureship india`\\), I scrape the store's public shipping policy page and only return stores that explicitly ship to that country \\(or worldwide\\)\\.",
      "",
      "*Tips*",
      "• Larger counts take longer because every store is verified live\\.",
      "• Tap *Cancel* anytime\\.",
      "• Type `/genres` for the recognized genre list \\(any other word also works as a keyword\\)\\.",
      "• Country names: india, usa, uk, canada, australia, germany, france, uae, singapore, japan, brazil and more\\.",
      "• `/whoami` shows your own Telegram ID\\.",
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
    { command: "whoami", description: "Show your Telegram user ID" },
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
