import type { SnapshotResult } from "./index.ts";
import type { AggregationResult, ValidatedRow } from "./types.ts";

function codePointOrder(left: string, right: string): number {
  const a = [...left], b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = a[index].codePointAt(0)! - b[index].codePointAt(0)!;
    if (difference) return difference;
  }
  return a.length - b.length;
}

export function aggregateRows(rows: readonly ValidatedRow[]): AggregationResult {
  const products = new Map<string, { quantity: number; revenue_pence: number }>();
  const orders = new Set<string>();
  let total_quantity = 0, total_revenue_pence = 0;
  for (const row of rows) {
    const lineRevenue = row.quantity * row.unit_price_pence;
    const product = products.get(row.product_id) ?? { quantity: 0, revenue_pence: 0 };
    total_quantity += row.quantity;
    total_revenue_pence += lineRevenue;
    product.quantity += row.quantity;
    product.revenue_pence += lineRevenue;
    if (![lineRevenue, total_quantity, total_revenue_pence, product.quantity, product.revenue_pence].every(Number.isSafeInteger)) {
      return { ok: false, errors: [{ record_number: row.record_number, field: null, code: "ARITHMETIC_OVERFLOW", message: "Revenue/quantity exceeds the safe integer range." }] };
    }
    products.set(row.product_id, product);
    orders.add(row.order_id);
  }
  const result: SnapshotResult = { currency: "GBP", row_count: rows.length, distinct_order_count: orders.size,
    total_quantity, total_revenue_pence,
    products: [...products.keys()].sort(codePointOrder).map(product_id => ({ product_id, ...products.get(product_id)! })),
  };
  return { ok: true, result };
}
