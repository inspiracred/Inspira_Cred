const SNAPSHOT_KEY = "analytics:b2c-daily:v1";
const WINDOWS = [7, 30];
const DAY_MS = 86400000;
const MAX_PAGES = 40;
const SYNC_TIME_MS = 13 * 60000;

function mergeCampaigns(target, rows) {
  for (const row of rows) {
    const key = row.name.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    const current = target.get(key);
    if (!current) {
      target.set(key, row);
      continue;
    }
    current.entered += row.entered;
    current.moved += row.moved;
    current.excluded += row.excluded;
    for (let i = 0; i < row.reached.length; i++) {
      current.reached[i] += row.reached[i];
      current.fromPrevious[i] += row.fromPrevious[i];
    }
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function refresh(env, now = Date.now()) {
  if (!env.B2C_SYNC_TOKEN || !env.KV || !env.ANALYTICS_ORIGIN) throw new Error("b2c_sync_not_configured");
  const end = new Date(now - 3 * 3600000 - DAY_MS).toISOString().slice(0, 10);
  const existing = await env.KV.getWithMetadata(SNAPSHOT_KEY, "stream");
  await existing.value?.cancel();
  if (existing.metadata?.end && existing.metadata.end >= end) return;
  const deadline = Date.now() + SYNC_TIME_MS;
  const maps = new Map(WINDOWS.map(days => [days, new Map()]));
  const facts = new Map();
  const cursors = new Set();
  let cursor = null, stages = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL("/analytics/internal/b2c-sync-page", env.ANALYTICS_ORIGIN);
    url.searchParams.set("end", end);
    if (cursor) url.searchParams.set("cursor", cursor);
    const pageStarted = Date.now();
    let response;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (Date.now() >= deadline) throw new Error("b2c_sync_timeout");
      response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(90000),
        headers: { Authorization: "Bearer " + env.B2C_SYNC_TOKEN },
      });
      if (response.status !== 429 || attempt === 1) break;
      await response.body?.cancel();
      await wait(60000);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("b2c_sync_page_" + response.status);
    }
    const part = await response.json();
    if (!stages) stages = part.stages;
    if (JSON.stringify(part.stages) !== JSON.stringify(stages)) throw new Error("b2c_stages_changed");
    for (const [id, entry] of part.facts) {
      if (facts.has(id)) throw new Error("b2c_pagination_changed");
      facts.set(id, entry);
    }
    for (const [days, target] of maps) mergeCampaigns(target, part.groups[days]);
    cursor = part.cursor;
    if (!cursor) {
      const windows = Object.fromEntries([...maps].map(([days, campaigns]) => [days, {
        start: new Date(Date.parse(end) - (days - 1) * DAY_MS).toISOString().slice(0, 10),
        end,
        groups: [...campaigns.values()].sort((a, b) => b.moved - a.moved || a.name.localeCompare(b.name, "pt-BR")),
      }]));
      const report = { generatedAt: new Date().toISOString(), stages, windows };
      await env.KV.put(SNAPSHOT_KEY, JSON.stringify({ report, facts: Object.fromEntries(facts) }), { metadata: { end } });
      return;
    }
    if (cursors.has(cursor)) throw new Error("b2c_repeated_cursor");
    cursors.add(cursor);
    // Reserva margem abaixo das 120 chamadas por minuto do RD Station.
    const delay = part.rdRequests * 750 - (Date.now() - pageStarted);
    if (delay > 0) await wait(delay);
  }
  throw new Error("b2c_page_limit");
}

export default {
  scheduled(controller, env, context) {
    context.waitUntil(refresh(env, controller.scheduledTime));
  },
  async fetch(request, env, context) {
    // O gatilho autenticado serve para inicializar a publicação sem esperar o cron.
    if (request.method !== "POST" || !env.B2C_SYNC_TOKEN ||
        !constantTimeEqual(request.headers.get("Authorization") || "", "Bearer " + env.B2C_SYNC_TOKEN)) {
      return new Response(null, { status: 404 });
    }
    context.waitUntil(refresh(env));
    return new Response(null, { status: 202 });
  },
};

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}
