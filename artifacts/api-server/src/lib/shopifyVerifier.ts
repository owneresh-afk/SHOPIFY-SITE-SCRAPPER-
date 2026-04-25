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
  shipsTo: string | null;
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

/**
 * Genre keywords. Single-word entries are matched as whole tokens
 * (so "tee" only matches "tee", not "teen" or "coffee"). Entries
 * containing "-" or " " are treated as substring phrases.
 */
const GENRE_KEYWORDS: Record<string, string[]> = {
  clothes: [
    "shirt", "t-shirt", "tshirt", "tee", "dress", "pants", "jeans",
    "jacket", "hoodie", "sweater", "sweatshirt", "skirt", "blouse",
    "coat", "apparel", "clothing", "leggings", "shorts", "trousers",
    "pullover", "cardigan", "outfit", "fashion", "garment", "polo",
    "denim", "menswear", "womenswear",
  ],
  jewelry: [
    "ring", "rings", "necklace", "necklaces", "bracelet", "bracelets",
    "earring", "earrings", "pendant", "pendants", "jewelry", "jewellery",
    "gemstone", "diamond", "charm", "anklet",
  ],
  beauty: [
    "skincare", "makeup", "lipstick", "mascara", "foundation", "serum",
    "moisturizer", "moisturiser", "cleanser", "cosmetic", "cosmetics",
    "perfume", "fragrance", "shampoo", "conditioner", "balm", "scrub",
    "toner", "highlighter", "eyeliner", "eyeshadow", "concealer",
  ],
  electronics: [
    "phone", "charger", "headphone", "headphones", "earbuds", "speaker",
    "cable", "adapter", "gadget", "electronic", "electronics", "usb",
    "camera", "drone", "smartwatch", "tablet", "laptop", "keyboard",
    "mouse", "monitor", "router",
  ],
  home: [
    "furniture", "decor", "lamp", "pillow", "rug", "curtain", "kitchen",
    "bedding", "candle", "vase", "blanket", "throw", "sheet", "towel",
    "cookware", "homeware", "tableware",
  ],
  food: [
    "snack", "snacks", "coffee", "tea", "chocolate", "candy", "sweets",
    "gourmet", "sauce", "spice", "honey", "syrup", "tonic", "supplement",
    "supplements", "vitamins", "protein",
  ],
  pets: [
    "dog", "cat", "pet", "pets", "puppy", "kitten", "leash", "collar",
    "aquarium", "treat", "treats", "kibble", "harness",
  ],
  sports: [
    "yoga", "gym", "fitness", "workout", "training", "athletic",
    "outdoor", "cycling", "running", "hiking", "climbing", "tennis",
    "golf", "swimwear", "activewear",
  ],
  toys: [
    "toy", "toys", "plush", "puzzle", "doll", "lego", "stuffed",
  ],
  baby: [
    "baby", "infant", "toddler", "newborn", "stroller", "diaper",
    "diapers", "bib", "pacifier", "onesie",
  ],
  books: ["book", "books", "novel", "magazine", "journal", "diary"],
  art: [
    "art", "print", "prints", "poster", "posters", "canvas", "painting",
    "sculpture", "drawing",
  ],
  shoes: [
    "shoe", "shoes", "boot", "boots", "sneaker", "sneakers", "sandal",
    "sandals", "footwear", "loafer", "loafers", "heels",
  ],
  bags: [
    "backpack", "backpacks", "purse", "purses", "tote", "totes",
    "handbag", "handbags", "wallet", "wallets", "duffle", "satchel",
    "clutch",
  ],
  watches: ["watch", "watches", "wristwatch", "wristwatches", "timepiece"],
  candles: ["candle", "candles", "wick", "wax", "incense"],
  tools: ["tool", "tools", "drill", "wrench", "saw", "hammer"],
  vape: ["vape", "vapes", "e-liquid", "ejuice", "pod", "pods", "coil", "coils"],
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

// ---------- Country / shipping ----------

export interface CountrySpec {
  key: string;          // canonical key (e.g. "india")
  code: string;         // ISO-3166-1 alpha-2 (e.g. "IN")
  display: string;      // pretty name (e.g. "India")
  aliases: string[];    // lowercased aliases for input parsing AND text matching
}

const COUNTRY_LIST: CountrySpec[] = [
  { key: "india",        code: "IN", display: "India",          aliases: ["india", "in", "ind", "bharat"] },
  { key: "usa",          code: "US", display: "United States",  aliases: ["us", "usa", "u.s.", "u.s.a", "united states", "united states of america", "america"] },
  { key: "uk",           code: "GB", display: "United Kingdom", aliases: ["uk", "u.k.", "gb", "great britain", "united kingdom", "britain", "england"] },
  { key: "canada",       code: "CA", display: "Canada",         aliases: ["canada", "ca", "can"] },
  { key: "australia",    code: "AU", display: "Australia",      aliases: ["australia", "au", "aus"] },
  { key: "germany",      code: "DE", display: "Germany",        aliases: ["germany", "de", "deutschland"] },
  { key: "france",       code: "FR", display: "France",         aliases: ["france", "fr"] },
  { key: "italy",        code: "IT", display: "Italy",          aliases: ["italy", "it", "italia"] },
  { key: "spain",        code: "ES", display: "Spain",          aliases: ["spain", "es", "espana", "españa"] },
  { key: "netherlands",  code: "NL", display: "Netherlands",    aliases: ["netherlands", "nl", "holland"] },
  { key: "ireland",      code: "IE", display: "Ireland",        aliases: ["ireland", "ie"] },
  { key: "newzealand",   code: "NZ", display: "New Zealand",    aliases: ["nz", "new zealand", "newzealand"] },
  { key: "japan",        code: "JP", display: "Japan",          aliases: ["japan", "jp"] },
  { key: "china",        code: "CN", display: "China",          aliases: ["china", "cn"] },
  { key: "singapore",    code: "SG", display: "Singapore",      aliases: ["singapore", "sg"] },
  { key: "uae",          code: "AE", display: "UAE",            aliases: ["uae", "ae", "u.a.e", "united arab emirates", "emirates", "dubai"] },
  { key: "saudi",        code: "SA", display: "Saudi Arabia",   aliases: ["saudi", "sa", "saudi arabia", "ksa"] },
  { key: "pakistan",     code: "PK", display: "Pakistan",       aliases: ["pakistan", "pk"] },
  { key: "bangladesh",   code: "BD", display: "Bangladesh",     aliases: ["bangladesh", "bd"] },
  { key: "brazil",       code: "BR", display: "Brazil",         aliases: ["brazil", "br", "brasil"] },
  { key: "mexico",       code: "MX", display: "Mexico",         aliases: ["mexico", "mx", "méxico"] },
  { key: "southafrica",  code: "ZA", display: "South Africa",   aliases: ["south africa", "za"] },
  { key: "philippines",  code: "PH", display: "Philippines",    aliases: ["philippines", "ph"] },
  { key: "indonesia",    code: "ID", display: "Indonesia",      aliases: ["indonesia", "id"] },
  { key: "malaysia",     code: "MY", display: "Malaysia",       aliases: ["malaysia", "my"] },
  { key: "thailand",     code: "TH", display: "Thailand",       aliases: ["thailand", "th"] },
  { key: "vietnam",      code: "VN", display: "Vietnam",        aliases: ["vietnam", "vn"] },
  { key: "turkey",       code: "TR", display: "Turkey",         aliases: ["turkey", "tr"] },
  { key: "russia",       code: "RU", display: "Russia",         aliases: ["russia", "ru"] },
  { key: "sweden",       code: "SE", display: "Sweden",         aliases: ["sweden", "se"] },
  { key: "norway",       code: "NO", display: "Norway",         aliases: ["norway", "no"] },
  { key: "denmark",      code: "DK", display: "Denmark",        aliases: ["denmark", "dk"] },
  { key: "finland",      code: "FI", display: "Finland",        aliases: ["finland", "fi"] },
  { key: "switzerland",  code: "CH", display: "Switzerland",    aliases: ["switzerland", "ch"] },
  { key: "austria",      code: "AT", display: "Austria",        aliases: ["austria", "at"] },
  { key: "belgium",      code: "BE", display: "Belgium",        aliases: ["belgium", "be"] },
  { key: "portugal",     code: "PT", display: "Portugal",       aliases: ["portugal", "pt"] },
  { key: "poland",       code: "PL", display: "Poland",         aliases: ["poland", "pl"] },
];

const COUNTRY_LOOKUP = new Map<string, CountrySpec>();
for (const c of COUNTRY_LIST) {
  for (const alias of c.aliases) COUNTRY_LOOKUP.set(alias.toLowerCase(), c);
  COUNTRY_LOOKUP.set(c.code.toLowerCase(), c);
  COUNTRY_LOOKUP.set(c.key.toLowerCase(), c);
}

export function resolveCountry(input: string): CountrySpec | null {
  return COUNTRY_LOOKUP.get(input.trim().toLowerCase()) ?? null;
}

export function listKnownCountries(): CountrySpec[] {
  return COUNTRY_LIST;
}

const WORLDWIDE_RE = /worldwide shipping|ships?\s+worldwide|international shipping|global shipping|ships?\s+globally|ships?\s+internationally|all countries|every country|anywhere in the world/i;

async function fetchTextWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Heuristically detect whether a Shopify store ships to the given country.
 * Strategy: scrape the public shipping policy page (which Shopify exposes
 * at a stable URL) and look for the country name (or "worldwide" mention).
 * Returns true/false. Returns null when we can't tell (no policy page,
 * unreachable, etc.).
 */
export async function checkShipsTo(
  domain: string,
  country: CountrySpec,
): Promise<boolean | null> {
  const candidates = [
    `https://${domain}/policies/shipping-policy`,
    `https://${domain}/policies/refund-policy`, // some sites put shipping info here
    `https://${domain}/pages/shipping`,
    `https://${domain}/pages/shipping-policy`,
    `https://${domain}/pages/shipping-and-returns`,
  ];
  for (const url of candidates) {
    const html = await fetchTextWithTimeout(url, 6000);
    if (!html) continue;
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const lower = text.toLowerCase();
    if (WORLDWIDE_RE.test(lower)) return true;
    for (const alias of country.aliases) {
      if (alias.length < 2) continue;
      if (alias.includes(" ") || alias.includes(".")) {
        if (lower.includes(alias)) return true;
      } else {
        const re = new RegExp(`\\b${alias.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\b`, "i");
        if (re.test(lower)) return true;
      }
    }
    // Found a policy page but no country mention → assume not shipping there.
    return false;
  }
  return null; // no policy page found at all
}

// ---------- Genre matching ----------

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (tok) out.add(tok);
  }
  return out;
}

function productMatchesGenre(p: VerifiedProduct, keywords: string[]): boolean {
  // Title and product_type are the strongest signals. Tags are useful but
  // sometimes generic. We deliberately exclude vendor (often a brand name).
  const tokens = new Set<string>([
    ...tokenize(p.title),
    ...tokenize(p.product_type),
  ]);
  // Add tags as tokens too
  for (const tag of p.tags) {
    for (const t of tokenize(tag)) tokens.add(t);
  }
  const phraseHaystack = (
    p.title +
    " " +
    p.product_type +
    " " +
    p.tags.join(" ")
  ).toLowerCase();
  for (const kw of keywords) {
    if (kw.includes("-") || kw.includes(" ")) {
      if (phraseHaystack.includes(kw)) return true;
    } else if (tokens.has(kw)) {
      return true;
    }
  }
  return false;
}

// ---------- Misc helpers ----------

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
  country?: CountrySpec | null;
}

/**
 * Verify a domain is a real, live Shopify store by hitting /products.json.
 * Applies genre, sureship, and country-shipping filters if requested.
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
    const matches = products.filter((p) =>
      productMatchesGenre(p, opts.genre!.keywords),
    ).length;
    // Require at least 2 matching products, OR if the store is tiny
    // (≤2 products) require all of them to match. This kills false
    // positives where one tag accidentally matches.
    const minRequired = productCount <= 2 ? productCount : 2;
    if (matches < minRequired) return null;
  }

  if (opts.sureship) {
    if (productCount < 10) return null;
    if (inStock < 3) return null;
    const pricedCount = products.filter((p) => p.price !== null).length;
    if (pricedCount < 5) return null;
  }

  let shipsTo: string | null = null;
  if (opts.country) {
    const ships = await checkShipsTo(domain, opts.country);
    if (ships !== true) return null;
    shipsTo = opts.country.display;
  }

  return {
    domain,
    url: `https://${domain}`,
    vendor,
    productCount,
    inStockCount: inStock,
    sample: products.slice(0, 5),
    shipsTo,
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
