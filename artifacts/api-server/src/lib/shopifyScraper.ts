import { logger } from "./logger";

export interface ShopifyVariant {
  id: number;
  title: string;
  price: string;
  available: boolean;
  sku: string | null;
}

export interface ShopifyImage {
  src: string;
  alt: string | null;
}

export interface ShopifyProduct {
  id: number;
  title: string;
  handle: string;
  vendor: string;
  product_type: string;
  tags: string[];
  url: string;
  price: string | null;
  compareAtPrice: string | null;
  available: boolean;
  variants: ShopifyVariant[];
  images: ShopifyImage[];
  bodyHtml: string;
  createdAt: string;
  updatedAt: string;
}

export interface ShopifyShopInfo {
  domain: string;
  storefront: string;
  productCount: number;
  products: ShopifyProduct[];
}

export class ShopifyScrapeError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ShopifyScrapeError";
    this.status = status;
  }
}

/**
 * Normalize any user input into a fully-qualified .myshopify.com URL.
 * Accepts:
 *   - "shop.myshopify.com"
 *   - "https://shop.myshopify.com"
 *   - "https://shop.myshopify.com/products/foo"
 *   - "shop" (treated as shop.myshopify.com)
 */
export function normalizeShopifyDomain(input: string): string {
  let raw = input.trim().toLowerCase();
  raw = raw.replace(/^https?:\/\//, "");
  raw = raw.replace(/\/.*$/, "");

  if (!raw) {
    throw new ShopifyScrapeError("Empty domain provided.");
  }

  if (!raw.includes(".")) {
    raw = `${raw}.myshopify.com`;
  }

  if (!raw.endsWith(".myshopify.com")) {
    throw new ShopifyScrapeError(
      `"${input}" is not a .myshopify.com domain. Send a URL like store.myshopify.com.`,
    );
  }

  const labelMatch = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(raw);
  if (!labelMatch) {
    throw new ShopifyScrapeError(`"${input}" is not a valid Shopify domain.`);
  }

  return raw;
}

interface RawShopifyProductsResponse {
  products: Array<{
    id: number;
    title: string;
    handle: string;
    vendor: string;
    product_type: string;
    tags: string[] | string;
    body_html: string;
    created_at: string;
    updated_at: string;
    variants: Array<{
      id: number;
      title: string;
      price: string;
      compare_at_price: string | null;
      available: boolean;
      sku: string | null;
    }>;
    images: Array<{
      src: string;
      alt: string | null;
    }>;
  }>;
}

const USER_AGENT =
  "Mozilla/5.0 (compatible; ShopifyScraperBot/1.0; +https://replit.com)";

async function fetchJson<T>(url: string, timeoutMs = 15000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new ShopifyScrapeError(
        `Request to ${url} failed with status ${res.status}`,
        res.status,
      );
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ShopifyScrapeError) throw err;
    if ((err as Error).name === "AbortError") {
      throw new ShopifyScrapeError(`Request to ${url} timed out.`);
    }
    throw new ShopifyScrapeError(
      `Failed to fetch ${url}: ${(err as Error).message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function mapProduct(
  domain: string,
  raw: RawShopifyProductsResponse["products"][number],
): ShopifyProduct {
  const tags = Array.isArray(raw.tags)
    ? raw.tags
    : typeof raw.tags === "string"
      ? raw.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  const variants: ShopifyVariant[] = raw.variants.map((v) => ({
    id: v.id,
    title: v.title,
    price: v.price,
    available: v.available,
    sku: v.sku,
  }));

  const firstVariant = raw.variants[0];

  return {
    id: raw.id,
    title: raw.title,
    handle: raw.handle,
    vendor: raw.vendor,
    product_type: raw.product_type,
    tags,
    url: `https://${domain}/products/${raw.handle}`,
    price: firstVariant?.price ?? null,
    compareAtPrice: firstVariant?.compare_at_price ?? null,
    available: variants.some((v) => v.available),
    variants,
    images: raw.images.map((img) => ({ src: img.src, alt: img.alt })),
    bodyHtml: raw.body_html,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/**
 * Fetch a single page of products from a Shopify store using its public
 * /products.json endpoint.
 */
export async function fetchShopifyProductsPage(
  domain: string,
  page = 1,
  limit = 250,
): Promise<ShopifyProduct[]> {
  const normalized = normalizeShopifyDomain(domain);
  const url = `https://${normalized}/products.json?limit=${limit}&page=${page}`;
  logger.info({ url, page }, "Fetching Shopify products page");
  const data = await fetchJson<RawShopifyProductsResponse>(url);
  return data.products.map((p) => mapProduct(normalized, p));
}

/**
 * Scrape a Shopify store and return up to `maxProducts` products by paging
 * through the public products endpoint.
 */
export async function scrapeShopifyStore(
  domain: string,
  maxProducts = 50,
): Promise<ShopifyShopInfo> {
  const normalized = normalizeShopifyDomain(domain);
  const pageSize = Math.min(250, Math.max(1, maxProducts));
  const allProducts: ShopifyProduct[] = [];
  let page = 1;

  while (allProducts.length < maxProducts) {
    const remaining = maxProducts - allProducts.length;
    const limit = Math.min(pageSize, remaining);
    const batch = await fetchShopifyProductsPage(normalized, page, limit);
    if (batch.length === 0) break;
    allProducts.push(...batch);
    if (batch.length < limit) break;
    page += 1;
    if (page > 20) break;
  }

  return {
    domain: normalized,
    storefront: `https://${normalized}`,
    productCount: allProducts.length,
    products: allProducts.slice(0, maxProducts),
  };
}

/**
 * Search for products in a Shopify store whose title or tags match a query.
 */
export async function searchShopifyProducts(
  domain: string,
  query: string,
  maxResults = 10,
): Promise<ShopifyProduct[]> {
  const info = await scrapeShopifyStore(domain, 250);
  const q = query.trim().toLowerCase();
  if (!q) return info.products.slice(0, maxResults);
  const matches = info.products.filter((p) => {
    const haystack = [p.title, p.vendor, p.product_type, ...p.tags]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
  return matches.slice(0, maxResults);
}
