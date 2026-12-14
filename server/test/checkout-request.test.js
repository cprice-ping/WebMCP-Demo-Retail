import test from "node:test";
import assert from "node:assert/strict";
import { normalizeCheckoutRequest } from "../routes/checkout.js";

test("checkout normalization drops forged prices and totals before policy evaluation", () => {
  const result = normalizeCheckoutRequest({
    items: [{ product_id: "p1", quantity: 2, name: "Free", unit_price: 0, line_total: 0 }],
    total: 0.01,
  });

  assert.equal(result.total, 159.98);
  assert.equal(result.items[0].name, "Wireless Headphones");
  assert.equal(result.items[0].unit_price, 79.99);
  assert.equal(result.items[0].line_total, 159.98);
});
