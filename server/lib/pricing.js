// Authoritative server-side pricing.
//
// The browser and any agent driving its tools are untrusted clients: they can
// modify page JavaScript or POST arbitrary JSON. Only product IDs and
// quantities are accepted from checkout requests; names, unit prices, and
// line totals are always derived from the server catalog. Amounts are
// calculated in integer cents to avoid floating-point drift.

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join, dirname } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(__dirname, "../products.json"), "utf8"));
const productsById = new Map(catalog.products.map((p) => [p.id, p]));

export function priceOrder(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return { error: "Cart is empty or items is invalid (1-100 items required)." };
  }

  const pricedItems = [];
  let totalCents = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") {
      return { error: "Each item must be an object." };
    }

    const productId = typeof item.product_id === "string" ? item.product_id.trim() : "";
    const product = productsById.get(productId);
    if (!product) {
      return { error: `Unknown product_id: ${productId || "(missing)"}. Use an ID from GET /api/products.` };
    }

    const quantity = Number(item.quantity ?? 0);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000) {
      return { error: `Quantity for ${productId} must be an integer between 1 and 1000.` };
    }

    const unitPriceCents = Math.round(Number(product.price) * 100);
    if (!Number.isFinite(unitPriceCents) || unitPriceCents < 0) {
      console.error(`[pricing] Invalid catalog price for ${productId}`);
      return { error: `The catalog price for ${productId} is unavailable.` };
    }

    const lineTotalCents = unitPriceCents * quantity;
    totalCents += lineTotalCents;
    pricedItems.push({
      product_id: productId,
      name: product.name,
      quantity,
      unit_price: unitPriceCents / 100,
      line_total: lineTotalCents / 100,
    });
  }

  if (totalCents <= 0 || totalCents > 100_000_000) {
    return { error: "Total must be a positive number less than 1,000,000." };
  }

  return { items: pricedItems, total: totalCents / 100 };
}
