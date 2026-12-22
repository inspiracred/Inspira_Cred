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

test("rota carrega card antigo atualizado no período e encerra em atualizações anteriores", async () => {
  const calls = [];
  const context = vm.createContext({
    URL, URLSearchParams, Response, Request, AbortSignal,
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
  const req = new Request("https://example.test/analytics/api/b2c-funnel?start=2026-12-01&end=2026-12-31");
  const response = await context.handleB2CFunnel(req, { RD_CRM_API_TOKEN: "test" });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.cursor, null);
  assert.equal(report.processed, 1);
  assert.deepEqual(report.groups[0].reached, [0, 0, 1]);
  const listing = calls.find((url) => url.pathname.endsWith("/deals"));
  assert.equal(listing.searchParams.has("created_at_period"), false);
  assert.equal(listing.searchParams.get("order"), "updated_at");
});
