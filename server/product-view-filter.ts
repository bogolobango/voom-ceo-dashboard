const PAGE_SIZE = 1000;
const LOOKBACK_MS = 15 * 60 * 1000;
const DISTINCT_PRODUCT_LIMIT = 10;

export type ProductViewRow = {
  id: number;
  visitorId: string | null;
  productId: number | null;
  createdAt: string;
  metadata: Record<string, unknown> | null;
};

type ProductViewClient = {
  from: (table: string) => any;
};

export function lookbackStartIso(periodStartIso: string): string {
  return new Date(Date.parse(periodStartIso) - LOOKBACK_MS).toISOString();
}

export function parseProductViewTime(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Unparseable product view createdAt");
  }
  let normalized = value.trim().replace(" ", "T");
  const zone = normalized.match(/(Z|[+-]\d{2}(?::?\d{2}|\d{2})?)$/i);
  if (!zone) normalized += "Z";
  else if (/^[+-]\d{2}$/.test(zone[1])) normalized += ":00";
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) throw new Error("Unparseable product view createdAt");
  return ms;
}

function visitorKey(visitorId: string | null | undefined): string {
  return visitorId == null ? "" : visitorId;
}

function osValue(metadata: unknown): string {
  if (!metadata || typeof metadata !== "object") return "";
  const os = (metadata as Record<string, unknown>).os;
  return typeof os === "string" ? os : "";
}

function unnamedOs(os: string): boolean {
  return os === "" || os === "Other";
}

function addProduct(counts: Map<number, number>, productId: number | null, delta: number): void {
  if (productId == null) return;
  const next = (counts.get(productId) ?? 0) + delta;
  if (next <= 0) counts.delete(productId);
  else counts.set(productId, next);
}

export function countFilteredProductViews(
  rows: ProductViewRow[],
  periodStartIso: string,
  periodEndIso?: string,
): number {
  const start = Date.parse(periodStartIso);
  const end = periodEndIso ? Date.parse(periodEndIso) : Number.POSITIVE_INFINITY;
  const byVisitor = new Map<string, ProductViewRow[]>();
  for (const row of rows) {
    const key = visitorKey(row.visitorId);
    const list = byVisitor.get(key);
    if (list) list.push(row);
    else byVisitor.set(key, [row]);
  }
  let count = 0;
  for (const visitorRows of byVisitor.values()) {
    const timed = visitorRows
      .map((row) => ({ row, t: parseProductViewTime(row.createdAt) }))
      .sort((a, b) => a.t - b.t || a.row.id - b.row.id);
    let left = 0;
    let right = 0;
    let unnamed = 0;
    const products = new Map<number, number>();
    for (let i = 0; i < timed.length; i++) {
      const t = timed[i].t;
      while (right < timed.length && timed[right].t <= t) {
        if (unnamedOs(osValue(timed[right].row.metadata))) unnamed++;
        addProduct(products, timed[right].row.productId, 1);
        right++;
      }
      while (left < right && timed[left].t <= t - LOOKBACK_MS) {
        if (unnamedOs(osValue(timed[left].row.metadata))) unnamed--;
        addProduct(products, timed[left].row.productId, -1);
        left++;
      }
      if (!(t >= start && t < end)) continue;
      const windowSize = right - left;
      const bot = windowSize > 0 && (unnamed === windowSize || products.size >= DISTINCT_PRODUCT_LIMIT);
      if (!bot) count++;
    }
  }
  return count;
}

export async function fetchAllProductViews(
  client: ProductViewClient,
  fromIso: string,
  untilIso?: string,
): Promise<ProductViewRow[]> {
  const rows: ProductViewRow[] = [];
  let lastId: number | undefined;
  for (;;) {
    let query = client
      .from("analytics_events")
      .select("id, visitorId, productId, createdAt, metadata")
      .eq("eventType", "product_view")
      .gte("createdAt", fromIso)
      .order("id", { ascending: true })
      .limit(PAGE_SIZE);
    if (untilIso) query = query.lt("createdAt", untilIso);
    if (lastId !== undefined) query = query.gt("id", lastId);
    const { data, error } = await query;
    if (error) throw error;
    if (data == null) throw new Error("Product view page returned no data");
    if (data.length === 0) break;
    rows.push(...(data as ProductViewRow[]));
    lastId = data[data.length - 1].id;
  }
  return rows;
}

export async function countPeriodProductViews(
  client: ProductViewClient,
  periodStartIso: string,
  periodEndIso?: string,
): Promise<number> {
  const rows = await fetchAllProductViews(client, lookbackStartIso(periodStartIso), periodEndIso);
  return countFilteredProductViews(rows, periodStartIso, periodEndIso);
}
