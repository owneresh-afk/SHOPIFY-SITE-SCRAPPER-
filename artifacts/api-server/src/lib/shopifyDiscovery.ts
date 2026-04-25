import { logger } from "./logger";

const USER_AGENT =
  "Mozilla/5.0 (compatible; ShopifyScraperBot/1.0; +https://replit.com)";

const FETCH_TIMEOUT_MS = 30000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      headers: {
        "User-Agent": USER_AGENT,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function extractHostname(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function listCommonCrawlIds(maxCrawls = 6): Promise<string[]> {
  try {
    const res = await fetchWithTimeout(
      "https://index.commoncrawl.org/collinfo.json",
    );
    if (!res.ok) return [];
    const list = (await res.json()) as Array<{ id: string }>;
    return list.slice(0, maxCrawls).map((c) => c.id);
  } catch (err) {
    logger.warn({ err }, "Failed to list Common Crawl collections");
    return [];
  }
}

export interface CandidateStreamOptions {
  shouldCancel?: () => boolean;
  onSource?: (source: string) => void;
}

/**
 * Async generator that yields unique candidate .myshopify.com hostnames.
 * Pulls from Common Crawl (paginated), then DuckDuckGo HTML search as a
 * fallback. Yields hostnames as they are discovered, deduplicated.
 */
export async function* streamShopifyCandidates(
  opts: CandidateStreamOptions = {},
): AsyncGenerator<string> {
  const seen = new Set<string>();

  function isInteresting(host: string): boolean {
    if (!host.endsWith(".myshopify.com")) return false;
    if (host === "myshopify.com") return false;
    if (host.startsWith("www.")) return false;
    // Filter very obvious dev/staging artifact subdomains. We keep loose
    // filters here since the verifier will catch dead ones; we just skip
    // patterns that almost never resolve to real shops.
    const sub = host.slice(0, host.length - ".myshopify.com".length);
    if (sub.length < 3) return false;
    return true;
  }

  const crawls = await listCommonCrawlIds();
  for (const crawl of crawls) {
    if (opts.shouldCancel?.()) return;
    let page = 0;
    let consecutiveEmpty = 0;
    let sourceAnnounced = false;
    while (page < 1000) {
      if (opts.shouldCancel?.()) return;
      const url = `https://index.commoncrawl.org/${crawl}-index?url=*.myshopify.com&output=json&pageSize=10000&page=${page}`;
      let res: Response;
      try {
        res = await fetchWithTimeout(url);
      } catch (err) {
        logger.warn({ err, crawl, page }, "Common Crawl fetch failed");
        break;
      }
      if (!res.ok) {
        if (res.status === 429) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        if (res.status === 404 && page === 0) break;
        break;
      }
      const text = await res.text();
      if (!text.trim()) {
        consecutiveEmpty++;
        if (consecutiveEmpty >= 2) break;
        page++;
        continue;
      }
      consecutiveEmpty = 0;
      let yieldedFromPage = 0;
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as { url?: string };
          if (!obj.url) continue;
          const host = extractHostname(obj.url);
          if (!host || !isInteresting(host)) continue;
          if (seen.has(host)) continue;
          seen.add(host);
          if (!sourceAnnounced) {
            sourceAnnounced = true;
            opts.onSource?.(`commoncrawl:${crawl}`);
          }
          yieldedFromPage++;
          yield host;
          if (opts.shouldCancel?.()) return;
        } catch {
          // skip malformed line
        }
      }
      if (yieldedFromPage === 0) {
        // page returned only domains we'd already seen
      }
      page++;
    }
  }

  // DuckDuckGo fallback
  let ddgAnnounced = false;
  for (let s = 0; s < 1000; s += 30) {
    if (opts.shouldCancel?.()) return;
    let html: string;
    try {
      const res = await fetchWithTimeout(
        `https://html.duckduckgo.com/html/?q=site%3Amyshopify.com&s=${s}`,
      );
      if (!res.ok) break;
      html = await res.text();
    } catch (err) {
      logger.warn({ err }, "DuckDuckGo fetch failed");
      break;
    }
    let added = 0;
    for (const m of html.matchAll(/([a-z0-9][a-z0-9-]*\.myshopify\.com)/gi)) {
      const host = m[1]!.toLowerCase();
      if (!isInteresting(host) || seen.has(host)) continue;
      seen.add(host);
      if (!ddgAnnounced) {
        ddgAnnounced = true;
        opts.onSource?.("duckduckgo");
      }
      added++;
      yield host;
      if (opts.shouldCancel?.()) return;
    }
    if (added === 0) break;
    await new Promise((r) => setTimeout(r, 700));
  }
}
