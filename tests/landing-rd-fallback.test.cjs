const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "../inspiracred/functions/analytics/_app.js"), "utf8");
const app = source.replace("export async function onRequest", "async function onRequest");
const quota = "Your account has exceeded D1's free tier daily row read limit.";
const payload = {
  type: "lead",
  source: "landing_page",
  form_type: "home_equity_simulator",
  session_id: "local",
  event_id: "092cbeeb-9189-4d70-8583-639cd0b94877",
  name: "Pessoa de teste",
  email: "local@example.invalid",
  phone: "+5521999999999",
  property_type: "residencial",
  property_value: 900000,
  credit_value: 400000,
  utm_source: "meta_ads",
  utm_campaign: "campanha-local",
  utm_content: "criativo-local",
};

function setup({ d1Error = quota, deliveries = [200] } = {}) {
  const sql = [], sent = [], saved = new Map();
  const context = vm.createContext({
    URL, Request, Response, Headers, AbortSignal, crypto: webcrypto,
    async fetch(url, options) {
      assert.equal(url, "https://www.rdstation.com.br/api/1.3/conversions");
      assert.equal(options.method, "POST");
      sent.push(JSON.parse(options.body));
      const status = deliveries.shift();
      if (status === "timeout") throw new Error("Timeout simulado");
      assert.ok(status, "POST duplicado");
      return new Response("{}", { status });
    },
  });
  vm.runInContext(app, context);
  const env = {
    RD_STATION_TOKEN: "synthetic",
    DB: { prepare(query) {
      sql.push(query);
      assert.match(query, /^INSERT INTO leads/);
      return { bind() { return { async run() { throw new Error(d1Error); } }; } };
    } },
    KV: {
      async get(key) { return saved.get(key) ?? null; },
      async put(key, value, options) {
        assert.equal(value, "1");
        assert.equal(options.expirationTtl, 86400);
        saved.set(key, value);
      },
      async delete(key) { saved.delete(key); },
    },
  };
  const send = (extra = {}) => context.onRequest({
    env,
    request: new Request("https://nova.inspiracred.com.br/analytics/track", {
      method: "POST",
      body: JSON.stringify({ ...payload, ...extra }),
    }),
    waitUntil() { assert.fail("O caminho alternativo não deve disparar RD ou Meta em segundo plano"); },
  });
  return { send, sql, sent, saved };
}

test("quota do D1 encaminha ao RD e só confirma após sucesso", async () => {
  const h = setup();
  const response = await h.send();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.equal(h.sql.length, 1);
  assert.equal(h.sent.length, 1);
  const lead = h.sent[0];
  assert.equal(lead.email, payload.email);
  assert.equal(lead.cf_utm_campaign, payload.utm_campaign);
  assert.equal(lead.cf_utm_content, payload.utm_content);
  assert.equal(lead.cf_avaliacao_do_imovel, "900000");
  assert.equal(lead.cf_classificacao_lead, "MQL");
  assert.ok(h.saved.has("lead-rd-fallback:v1:" + payload.event_id + ":accepted"));

  const retry = await h.send({ submission_retry: true });
  assert.equal(retry.status, 200);
  assert.equal(h.sql.length, 1);
  assert.equal(h.sent.length, 1);
});

test("falha explícita do RD permite nova tentativa com o mesmo identificador", async () => {
  const h = setup({ deliveries: [429, 200] });
  assert.equal((await h.send()).status, 503);
  assert.equal(h.saved.size, 0);
  assert.equal((await h.send({ submission_retry: true })).status, 200);
  assert.equal(h.sent.length, 2);
});

test("timeout do RD não confirma o lead nem dispara outra conversão ao repetir", async () => {
  const h = setup({ deliveries: ["timeout"] });
  assert.equal((await h.send()).status, 503);
  assert.equal((await h.send({ submission_retry: true })).status, 503);
  assert.equal(h.sql.length, 1);
  assert.equal(h.sent.length, 1);
});

test("envios simultâneos da mesma tentativa compartilham uma chamada ao RD", async () => {
  const h = setup();
  const responses = await Promise.all([h.send(), h.send()]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.equal(h.sent.length, 1);
});

test("falha fora da cota e cadastros inválidos não acionam o envio direto", async () => {
  const h = setup({ d1Error: "no such table: leads" });
  assert.equal((await h.send()).status, 500);
  assert.equal((await h.send({ email: "", phone: "" })).status, 422);
  assert.equal(h.sent.length, 0);
  assert.equal(h.saved.size, 0);
});
