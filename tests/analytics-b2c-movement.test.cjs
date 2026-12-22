const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../inspiracred/functions/analytics/_app.js"), "utf8");
const app = source.replace("export async function onRequest", "async function onRequest");
const pipeline = "6a8c96abcbaeaf0020f79f42";
const stageNames = ["Novo Lead", "Análise Inicial / Protocolado", "C. Assinado / Cartório"];
const stages = stageNames.map((name, i) => ({ id: String(i), name, order: i }));
const iso = (day) => day + "T09:00:00-03:00";
const event = (stage, day) => [String(stage), Date.parse(iso(day))];
const from = Date.parse("2026-12-01T00:00:00-03:00");
const until = Date.parse("2027-01-01T00:00:00-03:00");

test("movimentações entram pelo histórico, inclusive para captações antigas", () => {
  const context = vm.createContext({});
  vm.runInContext(app, context);
  const groups = new Map(), aliases = new Map();
  function include(created, history, excluded = false) {
    context.countB2CDeal({ utm: "Leads_10/26", history, excluded }, Date.parse(iso(created)), from, until, stages, aliases, groups);
  }
  include("2026-09-01", [
    event(0, "2026-09-01"), event(1, "2026-10-13"), event(2, "2026-12-04"), event(2, "2026-12-18"),
  ]);
  include("2026-12-02", [event(0, "2026-12-02"), event(2, "2027-01-01")]);
  include("2026-10-01", [event(2, "2026-12-03"), event(1, "2026-12-05")]);
  include("2026-10-03", [event(2, "2026-11-30")]);
  include("2026-10-05", [event(2, "2026-12-07")], true);

  const result = JSON.parse(JSON.stringify(groups.get("leads_10/26")));
  assert.deepEqual(result, {
    name: "Leads_10/26", entered: 1, moved: 3, excluded: 1,
    reached: [1, 1, 2], fromPrevious: [0, 0, 1],
  });
});

test("sincronização carrega movimentações antigas e não usa D1", async () => {
  const calls = [];
  const context = vm.createContext({
    URL, URLSearchParams, Response, Request, AbortSignal,
    Date: class extends Date { static now() { return Date.parse(iso("2027-01-01")); } },
    async fetch(input) {
      const url = new URL(input);
      calls.push(url);
      if (url.pathname.endsWith("/deal_stages")) return Response.json({ deal_stages: stages });
      if (url.pathname.endsWith("/deals")) {
        return Response.json({ has_more: true, next_page: "next", deals: [
          { id: "old", created_at: iso("2026-10-01"), updated_at: iso("2026-12-04") },
          { id: "untouched", created_at: iso("2026-09-01"), updated_at: iso("2026-11-28") },
        ] });
      }
      assert.ok(url.pathname.endsWith("/deals/old"));
      return Response.json({ deal_pipeline: { id: pipeline }, created_at: iso("2026-10-01"), updated_at: iso("2026-12-04"),
        deal_stage_histories: [
          { deal_stage_id: "1", start_date: iso("2026-11-15") },
          { deal_stage_id: "2", start_date: iso("2026-12-04") },
        ] });
    },
  });
  vm.runInContext(app, context);
  const req = new Request("https://example.test/analytics/internal/b2c-sync-page?end=2026-12-31", {
    method: "POST", headers: { Authorization: "Bearer sync" },
  });
  const response = await context.handleB2CSyncPage(req, {
    RD_CRM_API_TOKEN: "test", B2C_SYNC_TOKEN: "sync", KV: { async get() { return null; } },
    get DB() { throw new Error("O resumo não pode acessar D1"); },
  });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.cursor, null);
  assert.equal(report.facts.length, 1);
  assert.deepEqual(report.groups[30][0].reached, [0, 0, 1]);
  assert.deepEqual(report.groups[7], []);
  const listing = calls.find((url) => url.pathname.endsWith("/deals"));
  assert.equal(listing.searchParams.has("created_at_period"), false);
  assert.equal(listing.searchParams.get("order"), "updated_at");
});

test("resumo do painel faz uma leitura KV e não devolve o cache de negócios", async () => {
  const context = vm.createContext({ Response });
  vm.runInContext(app, context);
  let reads = 0;
  const report = { stages, windows: { 7: { groups: [] }, 30: { groups: [] } } };
  const response = await context.handleB2CSnapshot({
    get DB() { throw new Error("D1"); },
    KV: { async get(key, type) {
      reads++;
      assert.equal(key, "analytics:b2c-daily:v1");
      assert.equal(type, "json");
      return { report, facts: { private: [] } };
    } },
  });
  assert.equal(reads, 1);
  assert.deepEqual(await response.json(), report);
});

test("resumo ausente não consulta nem o D1 nem o RD Station", async () => {
  const context = vm.createContext({ Response });
  vm.runInContext(app, context);
  const response = await context.handleB2CSnapshot({
    KV: { async get() { return null; } },
    get DB() { throw new Error("D1"); },
    get RD_CRM_API_TOKEN() { throw new Error("RD"); },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "b2c_snapshot_pending" });
});

test("atualizador acumula páginas antes de publicar uma única vez", async () => {
  const worker = fs.readFileSync(path.join(__dirname, "../analytics/b2c-refresh/index.mjs"), "utf8")
    .replace("export default", "const worker =");
  const pages = ["first", "second"];
  const writes = [];
  const row = {
    name: "Campanha", entered: 1, moved: 1, excluded: 0, reached: [0, 1, 0], fromPrevious: [0, 1, 0],
  };
  const context = vm.createContext({
    URL, Request, Response, AbortSignal, setTimeout,
    async fetch(url, options) {
      assert.equal(options.headers.Authorization, "Bearer sync");
      assert.equal(url.searchParams.get("end"), "2026-12-21");
      assert.equal(url.searchParams.get("cursor"), pages.length === 2 ? null : "next");
      const id = pages.shift();
      return Response.json({
        stages, facts: [[id, [1, null]]], rdRequests: 0, cursor: pages.length ? "next" : null,
        groups: { 7: [row], 30: [row] },
      });
    },
  });
  vm.runInContext(worker, context);
  const env = {
    B2C_SYNC_TOKEN: "sync", ANALYTICS_ORIGIN: "https://example.test",
    KV: {
      async getWithMetadata() { return { value: null, metadata: null }; },
      async put(key, value, options) { writes.push({ key, value: JSON.parse(value), options }); },
    },
  };
  await context.refresh(env, Date.parse(iso("2026-12-22")));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].options.metadata.end, "2026-12-21");
  assert.equal(writes[0].value.report.windows[7].start, "2026-12-15");
  assert.equal(writes[0].value.report.windows[30].groups[0].reached[1], 2);
  assert.deepEqual(Object.keys(writes[0].value.facts), ["first", "second"]);
});
