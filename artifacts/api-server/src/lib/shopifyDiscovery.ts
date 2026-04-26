import { logger } from "./logger";

const USER_AGENT =
  "Mozilla/5.0 (compatible; ShopifyScraperBot/1.0; +https://replit.com)";

const FETCH_TIMEOUT_MS = 30000;
const STREAM_TIMEOUT_MS = 90000; // total budget for streaming a single page
const CC_PAGE_SIZE = 2000; // smaller pages stream faster on slow networks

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

/**
 * Streams a URL's response body and yields one decoded line at a time.
 * Yields as bytes arrive — does NOT wait for the full download. This is
 * critical for Common Crawl pages, which can be 50+ MB and take 20+ seconds
 * to fully download on cloud hosts in distant regions.
 */
async function* streamLines(
  url: string,
  totalTimeoutMs = STREAM_TIMEOUT_MS,
): AsyncGenerator<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), totalTimeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) yield line;
      }
    }
    buf += decoder.decode();
    if (buf) yield buf;
  } finally {
    clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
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

  // ─── Source 1: Anubis (jldc.me) ───────────────────────────────────────
  // Aggregated cert-transparency / passive-DNS list of myshopify subdomains.
  // Returns thousands of hosts in ~2-3s and works even when Common Crawl is
  // unreachable (which happens periodically from cloud hosts like Render).
  try {
    if (!opts.shouldCancel?.()) {
      const res = await fetchWithTimeout(
        "https://jldc.me/anubis/subdomains/myshopify.com",
        {},
        15000,
      );
      if (res.ok) {
        const list = (await res.json()) as string[];
        if (Array.isArray(list)) {
          let announced = false;
          let added = 0;
          for (const raw of list) {
            if (typeof raw !== "string") continue;
            const host = raw.toLowerCase().trim();
            if (!isInteresting(host) || seen.has(host)) continue;
            seen.add(host);
            if (!announced) {
              announced = true;
              opts.onSource?.("anubis");
            }
            added++;
            yield host;
            if (opts.shouldCancel?.()) return;
          }
          logger.info({ added, totalSeen: seen.size }, "Anubis source done");
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "Anubis source failed");
  }

  // ─── Source 2: HackerTarget hostsearch ────────────────────────────────
  // Small but fast (~50 hosts in <2s). Useful as an additional probe.
  try {
    if (!opts.shouldCancel?.()) {
      const res = await fetchWithTimeout(
        "https://api.hackertarget.com/hostsearch/?q=myshopify.com",
        {},
        10000,
      );
      if (res.ok) {
        const text = await res.text();
        let announced = false;
        let added = 0;
        for (const line of text.split("\n")) {
          const host = line.split(",")[0]?.toLowerCase().trim();
          if (!host || !isInteresting(host) || seen.has(host)) continue;
          seen.add(host);
          if (!announced) {
            announced = true;
            opts.onSource?.("hackertarget");
          }
          added++;
          yield host;
          if (opts.shouldCancel?.()) return;
        }
        logger.info({ added, totalSeen: seen.size }, "HackerTarget source done");
      }
    }
  } catch (err) {
    logger.warn({ err }, "HackerTarget source failed");
  }

  // ─── Source 3: Common Crawl ───────────────────────────────────────────
  const crawls = await listCommonCrawlIds();
  for (const crawl of crawls) {
    if (opts.shouldCancel?.()) return;
    let page = 0;
    let consecutiveEmpty = 0;
    let sourceAnnounced = false;
    while (page < 1000) {
      if (opts.shouldCancel?.()) return;
      const url = `https://index.commoncrawl.org/${crawl}-index?url=*.myshopify.com&output=json&pageSize=${CC_PAGE_SIZE}&page=${page}`;
      let yieldedFromPage = 0;
      let sawAnyLine = false;
      try {
        for await (const line of streamLines(url)) {
          sawAnyLine = true;
          try {
            const obj = JSON.parse(line) as { url?: string };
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
            // malformed line — skip
          }
        }
      } catch (err) {
        logger.warn({ err, crawl, page }, "Common Crawl stream failed");
        break;
      }
      if (!sawAnyLine) {
        consecutiveEmpty++;
        if (consecutiveEmpty >= 2) break;
      } else {
        consecutiveEmpty = 0;
      }
      // Light log once per crawl to aid Render-side diagnostics.
      if (page === 0) {
        logger.info(
          { crawl, yielded: yieldedFromPage, totalSeen: seen.size },
          "Common Crawl page 0 done",
        );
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
