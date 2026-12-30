import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import http from "node:http";

type View = { id: number; visitorId: string | null; productId: number | null; createdAt: string; metadata: Record<string, unknown> | null; eventType?: string };
const NOW = "2026-12-30T05:42:00.000Z";
const OTHER = { todaySearches: 11, todayWhatsappTaps: 4, yesterdaySearches: 7, yesterdayWhatsappTaps: 2, todayNewVendors: 1, todayPartRequests: 3, yesterdayNewVendors: 5, yesterdayPartRequests: 6, todayNewUsers: 8, totalUsers: 100, yesterdayNewUsers: 9 };
const fx = vi.hoisted(() => ({ views: [] as View[], pageCap: 1000, failOnPage: 0, pages: 0 }));

vi.mock("./supabase.js", () => {
  const ts = (v: string) => {
    let n = String(v).trim().replace(" ", "T");
    const z = n.match(/(Z|[+-]\d{2}(?::?\d{2}|\d{2})?)$/i);
    if (!z) n += "Z";
    else if (/^[+-]\d{2}$/.test(z[1])) n += ":00";
    return Date.parse(n);
  };
  const match = (row: View, s: any) =>
    (!s.eq.eventType || (row.eventType ?? "product_view") === s.eq.eventType) &&
    (!s.gte.createdAt || Number.isNaN(ts(row.createdAt)) || ts(row.createdAt) >= ts(s.gte.createdAt)) &&
    (!s.lt.createdAt || Number.isNaN(ts(row.createdAt)) || ts(row.createdAt) < ts(s.lt.createdAt)) &&
    (s.gt.id == null || row.id > s.gt.id);
  const countFor = (s: any) => {
    const lt = !!s.lt.createdAt;
    if (s.table === "analytics_events" && s.eq.eventType === "search") return lt ? OTHER.yesterdaySearches : OTHER.todaySearches;
    if (s.table === "analytics_events" && s.eq.eventType === "whatsapp_tap") return lt ? OTHER.yesterdayWhatsappTaps : OTHER.todayWhatsappTaps;
    if (s.table === "vendors") return lt ? OTHER.yesterdayNewVendors : OTHER.todayNewVendors;
    if (s.table === "part_requests") return lt ? OTHER.yesterdayPartRequests : OTHER.todayPartRequests;
    if (s.table === "users" && !s.gte.createdAt) return OTHER.totalUsers;
    if (s.table === "users") return lt ? OTHER.yesterdayNewUsers : OTHER.todayNewUsers;
    return 0;
  };
  const execute = (s: any) => {
    if (s.table !== "analytics_events" || (s.eq.eventType && s.eq.eventType !== "product_view") || s.opts?.head) {
      return s.opts?.head ? { count: s.eq.eventType === "product_view" ? fx.views.filter((r) => match(r, s)).length : countFor(s), data: null, error: null } : { data: [], error: null };
    }
    if (s.select === "productId" || s.select === "metadata") return { data: [], error: null };
    fx.pages += 1;
    if (fx.failOnPage && fx.pages === fx.failOnPage) return { data: null, error: { message: "page failed" } };
    const rows = fx.views.filter((r) => match(r, s)).sort((a, b) => a.id - b.id).slice(0, Math.min(s.limit ?? fx.pageCap, fx.pageCap));
    return { data: rows, error: null };
  };
  const from = (table: string) => {
    const s: any = { table, select: "*", opts: null, eq: {}, gte: {}, lt: {}, gt: {}, limit: null };
    const q: any = {
      select: (cols: string, opts?: any) => { s.select = cols; s.opts = opts ?? null; return q; },
      eq: (c: string, v: unknown) => { s.eq[c] = v; return q; },
      gte: (c: string, v: unknown) => { s.gte[c] = v; return q; },
      lt: (c: string, v: unknown) => { s.lt[c] = v; return q; },
      gt: (c: string, v: unknown) => { s.gt[c] = v; return q; },
      lte: () => q, neq: () => q, not: () => q, in: () => q, order: () => q,
      limit: (n: number) => { s.limit = n; return q; },
      then: (res: any, rej: any) => Promise.resolve(execute(s)).then(res, rej),
    };
    return q;
  };
  return { supabase: { from } };
});

const view = (p: Partial<View> & { id: number; createdAt: string }): View => ({ visitorId: "human-a", productId: 1, metadata: { os: "Android" }, ...p });
const many = (n: number, startId: number, createdAt: string, visitorId = "human-a") => Array.from({ length: n }, (_, i) => view({ id: startId + i, createdAt, visitorId }));
const seq = (n: number, visitorId: string, start: string, os: Record<string, unknown> | null = { os: "Android" }) =>
  Array.from({ length: n }, (_, i) => view({ id: i + 1, visitorId, productId: i + 1, createdAt: `${start}${String(i).padStart(2, "0")}.000Z`, metadata: os }));

async function getBriefing() {
  vi.resetModules();
  const { default: router } = await import("./routes.js");
  const app = express(); app.use(router);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const port = (server.address() as any).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/briefing`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

function pct(current: number, previous: number) {
  if (current === previous) return "—";
  const n = previous > 0 ? Math.abs(Math.round(((current - previous) / previous) * 100)) : current > 0 ? 100 : 0;
  return `${current > previous ? "▲" : "▼"} ${n}%`;
}

describe("/api/briefing product views", () => {
  beforeEach(() => { fx.views = []; fx.pageCap = 1000; fx.failOnPage = 0; fx.pages = 0; vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
  afterEach(() => vi.useRealTimers());

  it("counts 0, 1000, 1001, and 4073 retained rows across pages", async () => {
    for (const n of [0, 1000, 1001, 4073]) {
      fx.views = many(n, 1, "2026-12-30T01:00:00.000Z"); fx.pages = 0;
      expect((await getBriefing()).body.data.todayProductViews).toBe(n);
    }
  });

  it("keeps paging when the server returns fewer rows than requested", async () => {
    fx.pageCap = 100; fx.views = many(250, 1, "2026-12-30T01:00:00.000Z");
    expect((await getBriefing()).body.data.todayProductViews).toBe(250);
  });

  it("classifies one visitor across pages and counts repeat views of one product", async () => {
    fx.pageCap = 4;
    fx.views = [...seq(10, "crawl", "2026-12-30T01:00:"), view({ id: 11, createdAt: "2026-12-30T01:01:00.000Z", visitorId: "human-b", productId: 50 }), view({ id: 12, createdAt: "2026-12-30T01:02:00.000Z", visitorId: "human-b", productId: 50 })];
    expect((await getBriefing()).body.data.todayProductViews).toBe(11);
  });

  it("returns 500 on a later page error and does not cache a partial count", async () => {
    fx.views = many(1001, 1, "2026-12-30T01:00:00.000Z"); fx.failOnPage = 2;
    const failed = await getBriefing();
    expect(failed.status).toBe(500); expect(failed.body.data).toBeUndefined();
    fx.failOnPage = 0; fx.pages = 0;
    expect((await getBriefing()).body.data.todayProductViews).toBe(1001);
  });

  it("counts a named-OS visitor viewing 3, 4, 5, or 9 distinct products", async () => {
    for (const n of [3, 4, 5, 9]) { fx.views = seq(n, "human-a", "2026-12-30T02:00:"); expect((await getBriefing()).body.data.todayProductViews).toBe(n); }
  });

  it("drops the 10th distinct product and later views, and ignores repeats for the distinct count", async () => {
    fx.views = seq(12, "crawl", "2026-12-30T02:00:");
    expect((await getBriefing()).body.data.todayProductViews).toBe(9);
    fx.views = many(20, 1, "2026-12-30T02:00:00.000Z").map((r, i) => ({ ...r, createdAt: `2026-12-30T02:00:${String(i).padStart(2, "0")}.000Z`, productId: 7 }));
    expect((await getBriefing()).body.data.todayProductViews).toBe(20);
  });

  it("leaves out Other, missing, and empty OS views", async () => {
    fx.views = [
      view({ id: 1, createdAt: "2026-12-30T02:00:00.000Z", visitorId: "o1", metadata: { os: "Other" } }),
      view({ id: 2, createdAt: "2026-12-30T02:00:01.000Z", visitorId: "o2", metadata: {} }),
      view({ id: 3, createdAt: "2026-12-30T02:00:02.000Z", visitorId: "o3", metadata: { os: "" } }),
      view({ id: 4, createdAt: "2026-12-30T02:00:03.000Z", visitorId: "ok", metadata: { os: "iOS" } }),
    ];
    expect((await getBriefing()).body.data.todayProductViews).toBe(1);
  });

  it("treats a view exactly 15 minutes old as outside the lookback", async () => {
    fx.views = [view({ id: 1, createdAt: "2026-12-30T01:45:00.000Z", visitorId: "v", productId: 1 }), ...Array.from({ length: 9 }, (_, i) => view({ id: i + 2, createdAt: "2026-12-30T02:00:00.000Z", visitorId: "v", productId: i + 2 }))];
    expect((await getBriefing()).body.data.todayProductViews).toBe(10);
  });

  it("uses lookback rows before the period without counting them", async () => {
    fx.views = [...Array.from({ length: 9 }, (_, i) => view({ id: i + 1, createdAt: `2026-12-29T23:50:${String(i).padStart(2, "0")}.000Z`, visitorId: "v", productId: i + 1 })), view({ id: 10, createdAt: "2026-12-30T00:01:00.000Z", visitorId: "v", productId: 10 }), view({ id: 11, createdAt: "2026-12-30T00:02:00.000Z", visitorId: "human-a", productId: 1 })];
    expect((await getBriefing()).body.data.todayProductViews).toBe(1);
  });

  it("groups null visitor IDs and filters yesterday with the same rule", async () => {
    fx.views = [
      view({ id: 1, createdAt: "2026-12-29T12:00:00.000Z", visitorId: null, productId: 1, metadata: { os: "Other" } }),
      view({ id: 2, createdAt: "2026-12-29T12:00:01.000Z", visitorId: null, productId: 2, metadata: { os: "Other" } }),
      ...Array.from({ length: 10 }, (_, i) => view({ id: i + 3, createdAt: `2026-12-29T13:00:${String(i).padStart(2, "0")}.000Z`, visitorId: "ycrawl", productId: i + 1 })),
      view({ id: 13, createdAt: "2026-12-29T14:00:00.000Z", visitorId: "yhuman", productId: 1 }),
      view({ id: 14, createdAt: "2026-12-30T01:00:00.000Z", visitorId: "thuman", productId: 1 }),
    ];
    const { body } = await getBriefing();
    expect(body.data.yesterdayProductViews).toBe(10);
    expect(body.data.todayProductViews).toBe(1);
    expect(pct(body.data.todayProductViews, body.data.yesterdayProductViews)).toBe("▼ 90%");
  });

  it("keeps every other briefing field and the percentage formula", async () => {
    fx.views = [...many(3490, 1, "2026-12-29T12:00:00.000Z", "yhuman"), ...many(4073, 4000, "2026-12-30T01:00:00.000Z", "thuman")];
    const { body } = await getBriefing();
    const { todayProductViews, yesterdayProductViews, ...rest } = body.data;
    expect(body.source).toBe("database");
    expect(rest).toEqual({ ...OTHER, topSearches: [], zeroResultSearches: [], expiringVendors: [], activePaidVendors: 0, mrr: 0, topCategories: [] });
    expect(todayProductViews).toBe(4073); expect(yesterdayProductViews).toBe(3490);
    expect(pct(todayProductViews, yesterdayProductViews)).toBe("▲ 17%");
  });

  it("counts zoneless UTC timestamps the same in UTC, New York, and Tokyo", async () => {
    const saved = process.env.TZ;
    fx.views = [
      view({ id: 1, createdAt: "2026-12-29 23:59:59.999", visitorId: "yhuman", productId: 1 }),
      view({ id: 2, createdAt: "2026-12-30 00:00:00", visitorId: "thuman", productId: 1 }),
      view({ id: 3, createdAt: "2026-12-30T01:45:00", visitorId: "edge", productId: 1 }),
      ...Array.from({ length: 9 }, (_, i) => view({ id: i + 4, createdAt: "2026-12-30 02:00:00.123456", visitorId: "edge", productId: i + 2 })),
      ...Array.from({ length: 9 }, (_, i) => view({ id: i + 13, createdAt: `2026-12-29 23:50:${String(i).padStart(2, "0")}`, visitorId: "look", productId: i + 1 })),
      view({ id: 22, createdAt: "2026-12-30 00:01:00", visitorId: "look", productId: 10 }),
      view({ id: 23, createdAt: "2026-12-29T19:00:00-05:00", visitorId: "offset", productId: 1 }),
    ];
    try {
      for (const tz of ["UTC", "America/New_York", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        const { status, body } = await getBriefing();
        expect(status).toBe(200);
        expect(body.data.todayProductViews).toBe(12);
        expect(body.data.yesterdayProductViews).toBe(10);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });

  it("returns 500 when a product view createdAt cannot be parsed", async () => {
    fx.views = [view({ id: 1, createdAt: "not-a-timestamp", visitorId: "bad", productId: 1 })];
    const failed = await getBriefing();
    expect(failed.status).toBe(500);
    expect(failed.body.data).toBeUndefined();
  });
});
