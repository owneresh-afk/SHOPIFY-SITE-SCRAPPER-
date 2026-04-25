import { Router, type IRouter } from "express";
import {
  scrapeShopifyStore,
  searchShopifyProducts,
  ShopifyScrapeError,
} from "../lib/shopifyScraper";

const shopifyRouter: IRouter = Router();

shopifyRouter.get("/shopify/scrape", async (req, res) => {
  const domain = String(req.query["domain"] ?? "");
  const limit = Math.min(250, Math.max(1, Number(req.query["limit"]) || 30));
  if (!domain) {
    res.status(400).json({ error: "Missing required query param: domain" });
    return;
  }
  try {
    const info = await scrapeShopifyStore(domain, limit);
    res.json(info);
  } catch (err) {
    const status = err instanceof ShopifyScrapeError && err.status ? err.status : 500;
    res.status(status).json({ error: (err as Error).message });
  }
});

shopifyRouter.get("/shopify/search", async (req, res) => {
  const domain = String(req.query["domain"] ?? "");
  const query = String(req.query["q"] ?? "");
  if (!domain || !query) {
    res.status(400).json({ error: "Missing required query params: domain, q" });
    return;
  }
  try {
    const products = await searchShopifyProducts(domain, query, 25);
    res.json({ domain, query, count: products.length, products });
  } catch (err) {
    const status = err instanceof ShopifyScrapeError && err.status ? err.status : 500;
    res.status(status).json({ error: (err as Error).message });
  }
});

export default shopifyRouter;
