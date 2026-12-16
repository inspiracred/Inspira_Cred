const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const server = fs.readFileSync(
  path.resolve(__dirname, "../inspiracred/functions/analytics/_app.js"),
  "utf8"
);
const rdCode = server.replace("export async function onRequest", "async function onRequest");

const partnerPipelineName = "Parceiros - Captação e Formalização";

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

function database(updates) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async run() { updates.push({ sql, values }); },
          };
        },
      };
    },
  };
}

test("novos parceiros usam conversão própria e entram em Parceiros - Captação e Formalização / Novo parceiro", async () => {
  const requests = [];
  const updates = [];
  let dealFields;
  let omitUtm = false;
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      const request = { url: String(url), options };
      if (options.body) request.body = JSON.parse(options.body);
      requests.push(request);
      if (String(url).includes("/api/1.3/conversions")) return response({ ok: true });
      if (String(url).includes("/deal_pipelines")) {
        return response({ deal_pipelines: [
          { id: "pipeline-anterior", name: "Parceiros" },
          { id: "pipeline-parceiros", name: partnerPipelineName },
        ] });
      }
      if (String(url).includes("/deal_stages")) {
        return response({ deal_stages: [
          { id: "stage-anterior", name: "Novo lead" },
          { id: "stage-novo", name: "Novo Parceiro" },
        ] });
      }
      if (String(url).includes("/custom_fields") && !options.method) {
        return response([]);
      }
      if (String(url).includes("/custom_fields") && options.method === "POST") {
        const entity = request.body.custom_field.for;
        return response({ id: `field-${entity}`, label: "Área de atuação", for: entity, visible: true }, 201);
      }
      if (String(url).includes("/deals")) {
        if (String(url).includes("/contacts")) {
          return response({ contacts: [{
            id: "contact-created",
            contact_custom_fields: [{ custom_field_id: "field-contact", value: "Contador" }],
          }] });
        }
        if (!options.method) {
          return response({
            id: "deal-created",
            deal_stage_id: "stage-novo",
            deal_pipeline_id: "pipeline-parceiros",
            deal_custom_fields: omitUtm ? dealFields.slice(0, 1) : dealFields,
          });
        }
        dealFields = request.body.deal.deal_custom_fields;
        return response({ deal: {
          id: "deal-created",
          deal_stage_id: "stage-novo",
          deal_pipeline_id: "pipeline-parceiros",
        } });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  vm.runInContext(rdCode, context);

  await context.sendLeadToRD({
    source: "parceiros_lp",
    lead_kind: "parceiro",
    name: "Parceiro QA",
    email: "qa@example.com",
    phone: "(21) 99999-0000",
    partner_role: "Contador",
    utm_source: "facebook",
    utm_medium: "social",
    utm_campaign: "parceiros",
    utm_content: "criativo",
    utm_term: "profissionais",
  }, {
    RD_STATION_TOKEN: "marketing-token",
    RD_CRM_API_TOKEN: "crm-token",
    DB: database(updates),
  }, 4321);

  assert.equal(requests.length, 10);
  assert.equal(requests[0].body.identificador, "Parceiros LP");
  assert.deepEqual(Array.from(requests[0].body.tags), ["parceiro"]);
  assert.equal(requests[0].body.cf_formulario_de_origem, "Parceiros");
  assert.equal(requests[0].body.cf_utm_source, "facebook");
  assert.equal(requests[0].body.cf_utm_medium, "social");
  assert.equal(requests[0].body.cf_utm_campaign, "parceiros");
  assert.equal(requests[0].body.cf_utm_content, "criativo");
  assert.equal(requests[0].body.cf_utm_term, "profissionais");
  assert.match(requests[1].url, /deal_pipelines\?limit=200&token=/);
  assert.match(requests[2].url, /deal_stages\?deal_pipeline_id=pipeline-parceiros&limit=12&token=/);
  assert.match(requests[3].url, /custom_fields\?for=contact&token=/);
  assert.match(requests[4].url, /custom_fields\?token=/);
  assert.deepEqual(requests[4].body.custom_field, {
    label: "Área de atuação", type: "text", for: "contact", required: false, unique: false, visible: true,
  });
  assert.match(requests[5].url, /custom_fields\?for=deal&token=/);
  assert.match(requests[6].url, /custom_fields\?token=/);
  assert.equal(requests[6].body.custom_field.for, "deal");
  assert.equal(requests[7].body.deal.deal_stage_id, "stage-novo");
  assert.equal(requests[7].body.deal.name, "Parceria | Parceiro QA | Lead 4321");
  assert.deepEqual(requests[7].body.deal.deal_custom_fields[0], {
    custom_field_id: "field-deal", value: "Contador",
  });
  assert.deepEqual(Object.fromEntries(dealFields.slice(1).map((field) => [field.custom_field_id, field.value])), {
    "6a6041507c7cc3001d5b93fd": "facebook",
    "6a60411e5de92300329f858d": "social",
    "6a60410bb3c062002464c426": "parceiros",
    "6a604133b867c804a2095955": "criativo",
    "6a604164a24ea200300c3e5c": "profissionais",
  });
  assert.equal(requests[7].body.contacts[0].contact_custom_fields.length, 1);
  assert.equal(requests[7].body.contacts[0].emails[0].email, "qa@example.com");
  assert.equal(requests[7].body.contacts[0].phones[0].phone, "+5521999990000");
  assert.deepEqual(requests[7].body.contacts[0].contact_custom_fields[0], {
    custom_field_id: "field-contact", value: "Contador",
  });
  assert.match(requests[8].url, /\/deals\/deal-created\?token=/);
  assert.match(requests[9].url, /\/deals\/deal-created\/contacts\?limit=200&token=/);
  assert.deepEqual(updates[0].values, ["ok", 4321]);

  const fields = { name: "QA", partner_role: "Contador" };
  const env = { RD_CRM_API_TOKEN: "crm-token" };
  assert.equal(await context.createPartnerDealInRD(fields, env, 4322, ""), "ok");
  assert.equal(dealFields.length, 1, "UTMs ausentes não são gravadas");
  assert.equal(await context.createPartnerDealInRD({
    ...fields, utm_medium: " mídia paga ", utm_content: "  ", utm_term: null,
  }, env, 4323, ""), "ok");
  assert.deepEqual(dealFields.slice(1), [{ custom_field_id: "6a60411e5de92300329f858d", value: "mídia paga" }]);

  omitUtm = true;
  assert.equal(await context.createPartnerDealInRD({
    ...fields, utm_source: "meta",
  }, env, 4324, ""), "deal_utm_unverified");
});

test("não marca sucesso quando o RD omite Área de atuação após criar a negociação", async () => {
  const requests = [];
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      requests.push({ url: String(url), options });
      if (String(url).includes("/deal_pipelines")) {
        return response({ deal_pipelines: [{ id: "pipeline-parceiros", name: partnerPipelineName }] });
      }
      if (String(url).includes("/deal_stages")) {
        return response({ deal_stages: [{ id: "stage-novo", name: "Novo parceiro" }] });
      }
      if (String(url).includes("for=contact")) {
        return response([{ id: "field-contact", label: "Área de atuação", visible: true }]);
      }
      if (String(url).includes("for=deal")) {
        return response([{ id: "field-deal", label: "Área de atuação", visible: true }]);
      }
      if (String(url).includes("/deals/deal-created/contacts")) {
        return response({ contacts: [{ contact_custom_fields: [] }] });
      }
      if (String(url).includes("/deals/deal-created")) {
        return response({ id: "deal-created", deal_custom_fields: [] });
      }
      if (String(url).includes("/deals") && options.method === "POST") {
        return response({
          id: "deal-created",
          deal_stage_id: "stage-novo",
          deal_pipeline_id: "pipeline-parceiros",
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  vm.runInContext(rdCode, context);

  const status = await context.createPartnerDealInRD(
    { name: "QA", email: "qa@example.invalid", partner_role: "Advogado" },
    { RD_CRM_API_TOKEN: "crm-token" },
    100,
    ""
  );
  assert.equal(status, "deal_role_unverified");
});

test("reaproveita os dois campos Área de atuação já existentes sem duplicá-los", async () => {
  const requests = [];
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      requests.push({ url: String(url), options });
      if (String(url).includes("for=contact")) {
        return response([{ id: "contact-existing", label: "Área de atuação", for: "contact", visible: true }]);
      }
      if (String(url).includes("for=deal")) {
        return response([{ id: "deal-existing", label: "Área de atuação", for: "deal", visible: true }]);
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  vm.runInContext(rdCode, context);

  const fields = await context.resolvePartnerRoleFields("crm-token");
  assert.equal(fields.contactFieldId, "contact-existing");
  assert.equal(fields.dealFieldId, "deal-existing");
  assert.equal(requests.length, 2);
  assert.equal(requests.some((request) => request.options.method === "POST"), false);
});

test("torna visível um campo Área de atuação existente mas oculto", async () => {
  const requests = [];
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      const request = { url: String(url), options };
      if (options.body) request.body = JSON.parse(options.body);
      requests.push(request);
      if (!options.method) {
        return response([{ id: "hidden-contact", label: "Área de atuação", for: "contact", visible: false }]);
      }
      return response({ id: "hidden-contact", label: "Área de atuação", for: "contact", visible: true });
    },
  });
  vm.runInContext(rdCode, context);

  const result = await context.resolveOrCreateRDCustomField("crm-token", "contact");
  assert.equal(result.field.id, "hidden-contact");
  assert.equal(result.field.visible, true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /custom_fields\/hidden-contact\?token=/);
  assert.equal(requests[1].options.method, "PUT");
  assert.equal(requests[1].body.custom_field.visible, true);
});

test("rota de parceiros falha fechada quando o funil é ausente ou ambíguo", async () => {
  const requests = [];
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url) => {
      requests.push(String(url));
      return response({ deal_pipelines: [
        { id: "one", name: partnerPipelineName },
        { id: "two", name: partnerPipelineName },
      ] });
    },
  });
  vm.runInContext(rdCode, context);

  const status = await context.createPartnerDealInRD(
    { name: "QA", partner_role: "Contador" },
    { RD_CRM_API_TOKEN: "crm-token" },
    99,
    "21999990000"
  );

  assert.equal(status, "pipeline_missing_or_ambiguous");
  assert.equal(requests.length, 1);
});

test("contadores preservam Home Equity e não usam a rota CRM de parceiros", async () => {
  const requests = [];
  const updates = [];
  const context = vm.createContext({
    Date,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      requests.push({ url: String(url), body: options.body && JSON.parse(options.body) });
      return response({ ok: true });
    },
  });
  vm.runInContext(rdCode, context);

  await context.sendLeadToRD({
    source: "contador_aquisicao_lp",
    lead_kind: "home_equity",
    name: "Contador QA",
    email: "contador@example.com",
    phone: "21999990000",
  }, {
    RD_STATION_TOKEN: "marketing-token",
    RD_CRM_API_TOKEN: "crm-token",
    DB: database(updates),
  }, 55);

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /api\/1\.3\/conversions/);
  assert.equal(requests[0].body.identificador, "Home Equity");
  assert.deepEqual(updates[0].values, ["ok", 55]);
});
