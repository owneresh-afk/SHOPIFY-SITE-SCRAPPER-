import { logger } from "./logger";

const USER_AGENT =
  "Mozilla/5.0 (compatible; ShopifyScraperBot/1.0; +https://replit.com)";

const FETCH_TIMEOUT_MS = 8000;

export interface VerifiedProduct {
  title: string;
  product_type: string;
  vendor: string;
  tags: string[];
  price: number | null;
  available: boolean;
}

export interface VerifiedStore {
  domain: string;
  url: string;
  vendor: string | null;
  productCount: number;
  inStockCount: number;
  sample: VerifiedProduct[];
}

interface RawShopifyProductsResponse {
  products: Array<{
    title: string;
    product_type: string;
    vendor: string;
    tags: string[] | string;
    variants: Array<{
      price: string;
      available: boolean;
    }>;
  }>;
}

const GENRE_ALIASES: Record<string, string> = {
  clothing: "clothes",
  apparel: "clothes",
  fashion: "clothes",
  jewellery: "jewelry",
  cosmetics: "beauty",
  skincare: "beauty",
  tech: "electronics",
  electronic: "electronics",
  furniture: "home",
  decor: "home",
  drinks: "food",
  beverage: "food",
  pet: "pets",
  fitness: "sports",
  sport: "sports",
  toy: "toys",
  kids: "toys",
  shoe: "shoes",
  footwear: "shoes",
  bag: "bags",
  watch: "watches",
};

const GENRE_KEYWORDS: Record<string, string[]> = {
  clothes: [
    "shirt", "t-shirt", "tee", "dress", "pants", "jeans", "jacket", "hoodie",
    "sweater", "sweatshirt", "skirt", "blouse", "coat", "apparel", "clothing",
    "leggings", "shorts", "trousers", "pullover", "cardigan", "outfit",
    "fashion", "garment", "tank", "polo", "denim",
  ],
  jewelry: [
    "ring", "necklace", "bracelet", "earring", "pendant", "jewelry", "jewellery",
    "chain", "gemstone", "diamond", "gold", "silver", "charm", "stud",
  ],
  beauty: [
    "skincare", "makeup", "lipstick", "mascara", "foundation", "serum", "cream",
    "lotion", "moisturizer", "moisturiser", "cleanser", "cosmetic", "perfume",
    "fragrance", "shampoo", "conditioner", "balm", "scrub", "mask",
  ],
  electronics: [
    "phone", "charger", "headphone", "earbuds", "speaker", "cable", "adapter",
    "gadget", "electronic", "usb", "led", "camera", "drone", "smartwatch",
    "tablet", "laptop", "keyboard", "mouse",
  ],
  home: [
    "furniture", "decor", "lamp", "pillow", "rug", "curtain", "kitchen",
    "bedroom", "living", "home", "candle", "vase", "blanket", "throw",
    "bedding", "sheet", "towel",
  ],
  food: [
    "snack", "coffee", "tea", "chocolate", "candy", "sweets", "gourmet",
    "sauce", "spice", "organic", "protein", "honey", "syrup", "oil", "drink",
    "beverage", "tonic", "supplement",
  ],
  pets: [
    "dog", "cat", "pet", "puppy", "kitten", "leash", "collar", "aquarium",
    "fish", "treat", "kibble", "harness",
  ],
  sports: [
    "yoga", "gym", "fitness", "sport", "workout", "training", "athletic",
    "outdoor", "cycling", "running", "hiking", "climbing", "tennis", "golf",
    "swim",
  ],
  toys: [
    "toy", "plush", "puzzle", "doll", "game", "lego", "kids", "children",
    "play", "stuffed",
  ],
  baby: [
    "baby", "infant", "toddler", "newborn", "stroller", "diaper", "bib",
    "pacifier", "onesie",
  ],
  books: ["book", "novel", "magazine", "journal", "diary"],
  art: ["art", "print", "poster", "canvas", "painting", "sculpture", "drawing"],
  shoes: ["shoe", "boot", "sneaker", "sandal", "footwear", "loafer", "heel"],
  bags: ["bag", "backpack", "purse", "tote", "handbag", "wallet", "duffle"],
  watches: ["watch", "wristwatch", "timepiece"],
  candles: ["candle", "wick", "wax", "incense"],
  tools: ["tool", "drill", "wrench", "saw", "hammer"],
  vape: ["vape", "vaper", "e-liquid", "ejuice", "pod", "coil"],
};

export function resolveGenre(input: string): {
  key: string;
  keywords: string[];
} | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  const canonical = GENRE_ALIASES[raw] ?? raw;
  const keywords = GENRE_KEYWORDS[canonical] ?? [raw];
  return { key: canonical, keywords };
}

export function listKnownGenres(): string[] {
  return Object.keys(GENRE_KEYWORDS).sort();
}

async function fetchWithTimeout(
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function parsePrice(p: string | null | undefined): number | null {
  if (!p) return null;
  const n = Number(p);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeTags(raw: string[] | string | undefined): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

export interface VerifyOptions {
  genre?: { key: string; keywords: string[] } | null;
  sureship?: boolean;
}

/**
 * Verify a domain is a real, live Shopify store by hitting /products.json.
 * Applies genre filter and sureship strictness if requested.
 * Returns null if the store fails any required check.
 */
export async function verifyShopifyStore(
  domain: string,
  opts: VerifyOptions = {},
): Promise<VerifiedStore | null> {
  if (!domain.endsWith(".myshopify.com")) return null;
  const url = `https://${domain}/products.json?limit=50`;

  let res: Response;
  try {
    res = await fetchWithTimeout(url);
  } catch {
    return null;
  }
  if (!res.ok) return null;

  let data: RawShopifyProductsResponse;
  try {
    data = (await res.json()) as RawShopifyProductsResponse;
  } catch {
    return null;
  }

  if (!data || !Array.isArray(data.products) || data.products.length === 0) {
    return null;
  }

  const products: VerifiedProduct[] = data.products.map((p) => {
    const tags = normalizeTags(p.tags);
    const variants = Array.isArray(p.variants) ? p.variants : [];
    const firstPrice = parsePrice(variants[0]?.price);
    const available = variants.some((v) => v.available);
    return {
      title: p.title ?? "",
      product_type: p.product_type ?? "",
      vendor: p.vendor ?? "",
      tags,
      price: firstPrice,
      available,
    };
  });

  const inStock = products.filter((p) => p.available).length;
  const productCount = products.length;
  const vendor = products[0]?.vendor || null;

  if (opts.genre) {
    const matched = products.some((p) => {
      const haystack = [p.title, p.product_type, p.vendor, ...p.tags]
        .join(" ")
        .toLowerCase();
      return opts.genre!.keywords.some((kw) => haystack.includes(kw));
    });
    if (!matched) return null;
  }

  if (opts.sureship) {
    if (productCount < 10) return null;
    if (inStock < 3) return null;
    const pricedCount = products.filter((p) => p.price !== null).length;
    if (pricedCount < 5) return null;
  }

  return {
    domain,
    url: `https://${domain}`,
    vendor,
    productCount,
    inStockCount: inStock,
    sample: products.slice(0, 5),
  };
}

/**
 * Verify a batch of domains in parallel with bounded concurrency.
 * Yields verified stores in the order they finish.
 */
export async function verifyBatch(
  domains: string[],
  opts: VerifyOptions,
  concurrency: number,
  onResult: (store: VerifiedStore | null, domain: string) => boolean | void,
): Promise<void> {
  let cursor = 0;
  let stop = false;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, domains.length)) },
    async () => {
      while (!stop) {
        const idx = cursor++;
        if (idx >= domains.length) break;
        const domain = domains[idx]!;
        let store: VerifiedStore | null = null;
        try {
          store = await verifyShopifyStore(domain, opts);
        } catch (err) {
          logger.debug({ err, domain }, "Verifier error");
        }
        const cont = onResult(store, domain);
        if (cont === false) {
          stop = true;
          break;
        }
      }
    },
  );
  await Promise.all(workers);
}
