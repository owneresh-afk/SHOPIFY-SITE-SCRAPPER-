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

interface DiscoverOptions {
  onProgress?: (count: number, source: string) => void;
  shouldCancel?: () => boolean;
}

async function discoverFromCommonCrawl(
  target: number,
  sink: Set<string>,
  opts: DiscoverOptions,
): Promise<void> {
  const crawls = await listCommonCrawlIds();
  if (crawls.length === 0) {
    logger.warn("No Common Crawl collections available");
    return;
  }

  for (const crawl of crawls) {
    if (sink.size >= target || opts.shouldCancel?.()) break;
    let page = 0;
    let consecutiveEmpty = 0;
    while (sink.size < target && page < 1000) {
      if (opts.shouldCancel?.()) return;
      const url = `https://index.commoncrawl.org/${crawl}-index?url=*.myshopify.com&output=json&pageSize=10000&page=${page}`;
      try {
        const res = await fetchWithTimeout(url);
        if (!res.ok) {
          if (res.status === 404 && page === 0) break;
          if (res.status === 429) {
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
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
        const before = sink.size;
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as { url?: string };
            if (!obj.url) continue;
            const host = extractHostname(obj.url);
            if (
              host &&
              host.endsWith(".myshopify.com") &&
              host !== "myshopify.com" &&
              !host.startsWith("www.")
            ) {
              sink.add(host);
              if (sink.size >= target) break;
            }
          } catch {
            // ignore malformed lines
          }
        }
        const added = sink.size - before;
        if (added > 0) {
          opts.onProgress?.(sink.size, `commoncrawl:${crawl}`);
        }
        page++;
      } catch (err) {
        logger.warn({ err, crawl, page }, "Common Crawl page fetch failed");
        break;
      }
    }
  }
}

async function discoverFromDuckDuckGo(
  target: number,
  sink: Set<string>,
  opts: DiscoverOptions,
): Promise<void> {
  for (let s = 0; s < 500 && sink.size < target; s += 30) {
    if (opts.shouldCancel?.()) return;
    try {
      const res = await fetchWithTimeout(
        `https://html.duckduckgo.com/html/?q=site%3Amyshopify.com&s=${s}`,
      );
      if (!res.ok) break;
      const html = await res.text();
      let added = 0;
      for (const m of html.matchAll(/([a-z0-9][a-z0-9-]*\.myshopify\.com)/gi)) {
        const host = m[1]!.toLowerCase();
        if (host !== "myshopify.com" && !sink.has(host)) {
          sink.add(host);
          added++;
          if (sink.size >= target) break;
        }
      }
      if (added > 0) opts.onProgress?.(sink.size, "duckduckgo");
      if (added === 0) break;
      await new Promise((r) => setTimeout(r, 800));
    } catch (err) {
      logger.warn({ err }, "DuckDuckGo search failed");
      break;
    }
  }
}

export interface DiscoverResult {
  sites: string[];
  sources: string[];
  durationMs: number;
}

/**
 * Discover unique .myshopify.com hostnames from public web indexes.
 * Tries Common Crawl first (large dataset), then DuckDuckGo HTML search.
 */
export async function discoverShopifySites(
  count: number,
  opts: DiscoverOptions = {},
): Promise<DiscoverResult> {
  const start = Date.now();
  const sink = new Set<string>();
  const sources: string[] = [];

  await discoverFromCommonCrawl(count, sink, {
    ...opts,
    onProgress: (n, src) => {
      if (!sources.includes(src)) sources.push(src);
      opts.onProgress?.(n, src);
    },
  });

  if (sink.size < count && !opts.shouldCancel?.()) {
    await discoverFromDuckDuckGo(count, sink, {
      ...opts,
      onProgress: (n, src) => {
        if (!sources.includes(src)) sources.push(src);
        opts.onProgress?.(n, src);
      },
    });
  }

  return {
    sites: Array.from(sink).slice(0, count),
    sources,
    durationMs: Date.now() - start,
  };
}
