import test from "node:test";
import assert from "node:assert/strict";
import { priceOrder } from "../lib/pricing.js";

test("uses the server catalog price, ignoring all client-supplied amounts", () => {
  const result = priceOrder([
    { product_id: "p1", name: "Free headphones", quantity: 2, unit_price: 0.01, line_total: 0.02 },
    { product_id: "p2", quantity: 1, line_total: 0 },
  ], 0);

  assert.equal(result.items[0].name, "Wireless Headphones");
  assert.equal(result.items[0].unit_price, 79.99);
  assert.equal(result.items[0].line_total, 159.98);
  assert.equal(result.items[1].line_total, 129.99);
  assert.equal(result.total, 289.97);
});

test("a forged total cannot change a valid order", () => {
  // Client total is not an argument to priceOrder; the catalog price is
  // always $79.99 for two units regardless of a total of $0.01 in the POST.
  assert.equal(priceOrder([{ product_id: "p1", quantity: 2 }]).total, 159.98);
});

test("rejects unknown products and invalid quantities", () => {
  assert.match(priceOrder([{ product_id: "not-real", quantity: 1 }]).error, /Unknown product_id/);
  assert.match(priceOrder([{ product_id: "p1", quantity: 0 }]).error, /integer between 1 and 1000/);
  assert.match(priceOrder([{ product_id: "p1", quantity: 1.5 }]).error, /integer between/);
  assert.match(priceOrder([]).error, /Cart is empty/);
});
