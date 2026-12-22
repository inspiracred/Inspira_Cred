/**
 * InspiraCred — Analytics como Pages Function (servido em /analytics/*)
 * Bindings no projeto Pages "inspira-cred": DB (D1), KV, DASHBOARD_PASSWORD (secret)
 *
 * Rotas (sob /analytics):
 *   POST /analytics/track          -> coleta (aberto, CORS restrito)
 *   GET  /analytics/api/overview   -> métricas agregadas (Basic Auth)  [?start&end&page]
 *   GET  /analytics/api/leads      -> leads / PII        (Basic Auth)  [?limit&page]
 *   GET  /analytics/dashboard      -> dashboard          (Basic Auth)
 */

const ALLOWED_ORIGINS = [
  "https://inspiracred.com.br",
  "https://www.inspiracred.com.br",
  "https://nova.inspiracred.com.br",
  "https://links.inspiracred.com.br",
  "https://simulacao.inspiracred.com.br",
  "https://inspira-cred.pages.dev",
  "https://inspira-cred-links.pages.dev",
];

// sub_domain_index do formato fb.{index}.{ts}.{payload} do Meta. Todos os nossos
// dominios sao .com.br -> sempre 2. Espelha functions/_middleware.js (SUB_DOMAIN_INDEX).
const SUB_DOMAIN_INDEX = 2;

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const sub = url.pathname.slice("/analytics".length) || "/";
  const origin = request.headers.get("Origin") || "";
  const cors = corsHeaders(origin);

  if (request.method === "OPTIONS") return new Response(null, { headers: cors });

  if (sub === "/track" && request.method === "POST") {
    return handleTrack(request, env, cors, context);
  }

  // Webhook do RD Station CRM (venda ganha) — PÚBLICO, mas protegido por token na URL
  // (RD não manda Basic Auth). Precisa rodar antes do guard do dashboard.
  if (sub === "/rd-webhook" && request.method === "POST") {
    return handleRdWebhook(request, env, context);
  }

  // Webhook dedicado a negociações recém-criadas. Nasce em observação passiva:
  // só anota no CRM quando todos os IDs reais estiverem configurados e o opt-in
  // RD_DEAL_NOTES_ENABLED estiver explicitamente ligado.
  if (sub === "/rd-deal-created" && request.method === "POST") {
    return handleRdDealCreated(request, env);
  }


  // Login próprio (tela nossa) — o POST tem que rodar ANTES do guard de autenticação.
  if (sub === "/internal/b2c-sync-page" && request.method === "POST") return handleB2CSyncPage(request, env);
  if (sub === "/login" && request.method === "POST") return handleLogin(request, env);
  if (sub === "/logout") return handleLogout();

  if (!(await isAuthorized(request, env))) {
    // Página do dashboard devolve a TELA de login; API continua 401 seco.
    if ((sub === "/" || sub === "/dashboard" || sub === "/login") && request.method === "GET") {
      return loginPage(url.searchParams.get("erro") === "1");
    }
    return unauthorized();
  }

  if (sub === "/api/overview" && request.method === "GET") return cachedReport(request, env, handleOverview);
  if (sub === "/api/sales" && request.method === "GET") return handleSales(request, env);
  if (sub === "/api/leads" && request.method === "GET") return handleLeads(request, env);
  if (sub === "/api/journey" && request.method === "GET") return handleJourney(request, env);
  if (sub === "/api/heatmap" && request.method === "GET") return cachedReport(request, env, handleHeatmap);
  if (sub === "/api/pagemap" && request.method === "GET") return cachedReport(request, env, handlePageMap);
  if (sub === "/api/b2c-funnel" && request.method === "GET") return handleB2CSnapshot(env);
  if (sub === "/api/campaigns" && request.method === "GET") return cachedReport(request, env, handleCampaigns);
  if (sub === "/api/health" && request.method === "GET") return cachedReport(request, env, handleHealth);
  if (sub === "/api/meta-test" && request.method === "GET") return handleMetaTest(request, env);
  // já logado tentando abrir a tela de login: manda direto pro painel
  if (sub === "/login" && request.method === "GET") {
    return new Response(null, { status: 303, headers: { Location: "/analytics/dashboard" } });
  }
  if ((sub === "/" || sub === "/dashboard") && request.method === "GET") {
    return new Response(DASHBOARD_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  return new Response("Not Found", { status: 404 });
}

// Codigos tecnicos privados: nunca devolver SQL, credenciais ou dados de leads.
function d1FailureCode(error) {
  const detail = [error && error.message, error && error.cause && error.cause.message].filter(Boolean).join(" ");
  if (/daily|quota|rows read|rows written|read limit|write limit/i.test(detail)) return "d1_daily_limit";
  if (/no such (?:table|column)/i.test(detail)) return "d1_schema_pending";
  return "d1_unavailable";
}

// Only an explicit quota rejection can switch the initial insert to RD.
function isD1DailyRowLimit(error) {
  const detail = [error?.message, error?.cause?.message].filter(Boolean).join(" ");
  return /(?:daily|quota).*(?:row(?:s| read| write)|read limit|write limit)|(?:rows? (?:read|writ(?:e|ten))).*(?:daily|quota|limit exceeded)/i.test(detail);
}

const landingRDInFlight = new Map();
const LANDING_RD_RECEIPT_TTL = 86400;

function landingRDKey(id) {
  return "lead-rd-fallback:v1:" + id;
}

async function landingRDReceipt(env, id) {
  const key = landingRDKey(id);
  if (await env.KV.get(key + ":accepted")) return "accepted";
  if (await env.KV.get(key + ":pending")) return "pending";
  return null;
}

function landingRDResponse(status, cors) {
  if (status === "accepted") return json({ success: true }, 200, cors);
  return json({ error: "Não foi possível confirmar o envio agora. Tente novamente em instantes." }, 503, cors);
}

async function sendLandingLeadOnD1Limit(event, env, id) {
  if (!env.KV || !env.RD_STATION_TOKEN || !shouldSendLeadToRD(event.lead_kind)) return null;
  const active = landingRDInFlight.get(id);
  if (active) return active;

  const key = landingRDKey(id);
  const attempt = (async () => {
    const prior = await landingRDReceipt(env, id);
    if (prior) return prior;
    // Registra apenas o estado do envio. A mesma chave não precisa de duas
    // gravações imediatas e uma resposta ambígua fica pendente sem novo POST.
    const options = { expirationTtl: LANDING_RD_RECEIPT_TTL };
    await env.KV.put(key + ":pending", "1", options);
    const result = await sendLeadToRD(event, env);
    if (result === "ok") {
      try { await env.KV.put(key + ":accepted", "1", options); } catch (_) { /* O RD já confirmou o envio. */ }
      return "accepted";
    }
    if (/^http_(400|401|403|404|422|429)$/.test(result)) await env.KV.delete(key + ":pending");
    return null;
  })().catch(() => null);
  landingRDInFlight.set(id, attempt);
  try { return await attempt; }
  finally { landingRDInFlight.delete(id); }
}

// Relatorios agregados: cache privado curto no KV existente, sempre apos o guard
// de autenticacao. Leads, jornadas e vendas com dados pessoais NUNCA entram aqui.
// Nao usa caches.default/CDN: uma resposta autenticada jamais vira cache publico.
const REPORT_CACHE_TTL_SECONDS = 60;
async function cachedReport(request, env, handler) {
  if (!env.KV || typeof env.KV.get !== "function" || typeof env.KV.put !== "function") {
    return handler(request, env);
  }
  const url = new URL(request.url);
  url.searchParams.delete("_"); // cache-buster antigo do dashboard, nao um filtro
  url.searchParams.sort();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url.toString()));
  const key = "analytics-report:v1:" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" };
  try {
    const saved = await env.KV.get(key, "json");
    const age = saved ? Date.now() - saved.createdAt : -1;
    if (saved && typeof saved.body === "string" && age >= 0 && age < REPORT_CACHE_TTL_SECONDS * 1000) {
      return new Response(saved.body, { headers: { ...headers, "X-Analytics-Cache": "hit" } });
    }
  } catch (_) { /* cache indisponivel: consulta normal, sem derrubar o painel */ }
  const response = await handler(request, env);
  if (!response.ok) return response;
  const body = await response.clone().text();
  // Nao armazenar respostas que sinalizam falha ou pendencia.
  let data;
  try { data = JSON.parse(body); } catch (_) { return response; }
  if (data.error || data.pendente || data.meta_insights_ok === false) return response;
  if (body.length <= 500000) {
    try { await env.KV.put(key, JSON.stringify({ createdAt: Date.now(), body }), { expirationTtl: REPORT_CACHE_TTL_SECONDS }); }
    catch (_) { /* falha de cache nunca bloqueia o resultado original */ }
  }
  return new Response(body, { status: response.status, headers: { ...headers, "X-Analytics-Cache": "miss" } });
}

/* ---- AUTH ----
 * Duas portas para a MESMA senha (`DASHBOARD_PASSWORD`):
 *   1) tela de login nossa -> cookie de sessão assinado (o caminho normal, no navegador)
 *   2) Basic Auth -> continua valendo, pra não quebrar link salvo/curl/monitoramento.
 * O cookie NÃO guarda a senha: é `expiração.assinatura`, com HMAC-SHA256 usando a
 * própria senha como chave. Sem a senha não dá pra forjar, e o token morre sozinho.
 */
const SESSION_COOKIE = "ic_dash";
// Marca "saiu no navegador". Existe por um motivo prático: quem já entrou pelo popup
// de Basic Auth alguma vez tem a senha guardada NO NAVEGADOR e o header vai junto em
// toda requisição, pra sempre. Sem esta marca, clicar em "Sair" limpava o cookie e o
// Basic cacheado logava de novo na hora — que é exatamente o que estava acontecendo.
// curl/monitoramento não mandam cookie, então continuam entrando por Basic normalmente.
const LOGOUT_COOKIE = "ic_out";
const SESSION_TTL = 60 * 60 * 12; // 12 horas

function setCookie(name, value, maxAge) {
  return name + "=" + value + "; Path=/analytics; Max-Age=" + maxAge + "; HttpOnly; Secure; SameSite=Lax";
}

async function hmacHex(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function makeSessionToken(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  return exp + "." + (await hmacHex(env.DASHBOARD_PASSWORD, "dash|" + exp));
}
async function sessionTokenOk(env, token) {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot < 1) return false;
  const exp = token.slice(0, dot), sig = token.slice(dot + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(sig, await hmacHex(env.DASHBOARD_PASSWORD, "dash|" + exp));
}

async function isAuthorized(request, env) {
  const pw = env.DASHBOARD_PASSWORD;
  if (!pw) return false;
  const cookies = parseCookies(request.headers.get("Cookie"));
  const cookie = cookies[SESSION_COOKIE];
  if (cookie && (await sessionTokenOk(env, cookie))) return true;
  // saiu de propósito neste navegador: ignora o Basic Auth que ficou em cache
  if (cookies[LOGOUT_COOKIE] === "1") return false;
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  let decoded = "";
  try { decoded = atob(header.slice(6)); } catch { return false; }
  return decoded.slice(decoded.indexOf(":") + 1) === pw;
}
function unauthorized() {
  // Sem WWW-Authenticate de propósito: é ele que faz o navegador abrir aquele popup
  // feio. Quem usa Basic manda o header direto e continua entrando normalmente.
  return new Response("Autenticação necessária", { status: 401 });
}

async function handleLogin(request, env) {
  let senha = "";
  try {
    const form = await request.formData();
    senha = String(form.get("senha") || "");
  } catch (e) { /* corpo inválido */ }
  if (!env.DASHBOARD_PASSWORD || !safeEqual(senha, env.DASHBOARD_PASSWORD)) {
    return new Response(null, { status: 303, headers: { Location: "/analytics/login?erro=1" } });
  }
  const token = await makeSessionToken(env);
  const h = new Headers({ Location: "/analytics/dashboard" });
  h.append("Set-Cookie", setCookie(SESSION_COOKIE, token, SESSION_TTL));
  h.append("Set-Cookie", setCookie(LOGOUT_COOKIE, "", 0)); // entrou: some a marca de saída
  return new Response(null, { status: 303, headers: h });
}
function handleLogout() {
  const h = new Headers({ Location: "/analytics/login" });
  h.append("Set-Cookie", setCookie(SESSION_COOKIE, "", 0));
  h.append("Set-Cookie", setCookie(LOGOUT_COOKIE, "1", SESSION_TTL));
  return new Response(null, { status: 303, headers: h });
}
function loginPage(erro) {
  return new Response(LOGIN_HTML.replace("<!--ERRO-->", erro ? '<p class="erro">Senha incorreta. Tente de novo.</p>' : ""), {
    status: erro ? 401 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

const LOGIN_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="robots" content="noindex,nofollow"/>
<title>InspiraCred · Analytics</title>
<link rel="icon" href="/assets/icons/favicon.svg" type="image/svg+xml"/>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;600;700;800&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root{--blue:#0b2d72;--blue-dark:#061a42;--orange:#f97316;--border:#e6e8ec;--muted:#6b7280}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
    font-family:"Inter",-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;
    background:radial-gradient(1100px 620px at 15% -10%,#12408f 0%,transparent 60%),linear-gradient(160deg,var(--blue-dark),#04122e 70%)}
  .card{width:100%;max-width:392px}
  .brand{font-family:"Instrument Sans","Inter",sans-serif;font-size:31px;font-weight:800;letter-spacing:-.03em;margin:0 0 4px}
  .brand span{color:var(--orange)}
  .sub{margin:0 0 26px;font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:rgba(255,255,255,.55)}
  form{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.13);border-radius:20px;padding:24px;backdrop-filter:blur(9px)}
  h1{margin:0 0 6px;font-family:"Instrument Sans","Inter",sans-serif;font-size:20px;font-weight:800;letter-spacing:-.02em}
  p.lead{margin:0 0 20px;font-size:13.5px;line-height:1.5;color:rgba(255,255,255,.66)}
  label{display:block;font-size:11.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:rgba(255,255,255,.6);margin-bottom:7px}
  input{width:100%;padding:13px 14px;border-radius:13px;border:1px solid rgba(255,255,255,.18);background:rgba(4,15,38,.55);color:#fff;font-size:15px;font-family:inherit}
  input:focus{outline:none;border-color:var(--orange);box-shadow:0 0 0 3px rgba(249,115,22,.22)}
  button{width:100%;margin-top:16px;padding:13px 16px;border:0;border-radius:13px;background:var(--orange);color:#fff;
    font-family:"Instrument Sans","Inter",sans-serif;font-size:15px;font-weight:800;cursor:pointer}
  button:hover{filter:brightness(1.06);box-shadow:0 10px 24px rgba(249,115,22,.32)}
  .erro{margin:14px 0 0;padding:10px 12px;border-radius:11px;background:rgba(239,68,68,.16);border:1px solid rgba(239,68,68,.35);font-size:13px;font-weight:600}
  .foot{margin:18px 2px 0;font-size:11.5px;color:rgba(255,255,255,.42);line-height:1.5}
</style>
</head>
<body>
  <div class="card">
    <p class="brand">Inspira<span>Cred</span></p>
    <p class="sub">Analytics</p>
    <form method="POST" action="/analytics/login">
      <h1>Acesso ao painel</h1>
      <p class="lead">Digite a senha de acesso para ver os dados de leads, campanhas e tráfego.</p>
      <label for="senha">Senha de acesso</label>
      <input id="senha" name="senha" type="password" autocomplete="current-password" autofocus required placeholder="••••••••"/>
      <button type="submit">Entrar</button>
      <!--ERRO-->
    </form>
    <p class="foot">Acesso restrito à equipe InspiraCred. A sessão fica ativa por 12 horas neste navegador.</p>
  </div>
</body>
</html>`;

/* ---- COLETA ---- */
async function handleTrack(request, env, cors, context) {
  try {
    const payload = await request.json();
    if (Array.isArray(payload)) {
      if (!payload.length || payload.length > 20) {
        return json({ error: "lote deve conter entre 1 e 20 eventos" }, 413, cors);
      }
      const allowedBatchEvents = new Set(["scroll_depth", "section_view"]);
      for (const event of payload) {
        const allowed = event && (
          event.type === "tap" ||
          (event.type === "event" && allowedBatchEvents.has(event.event_name))
        );
        if (!allowed) return json({ error: "tipo não permitido em lote" }, 400, cors);
        const nestedRequest = new Request(request.url, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(event),
        });
        const nestedResponse = await handleTrack(nestedRequest, env, cors, context);
        if (!nestedResponse.ok) return nestedResponse;
      }
      return json({ success: true, accepted: payload.length }, 200, cors);
    }
    const event = payload;
    if (!event.type) return json({ error: "type obrigatório" }, 400, cors);
    // Lead NUNCA é recusado por falta de sessão (ex.: envio de reserva de página sem o
    // track.js e sem localStorage): gera um id aqui. Os outros tipos continuam exigindo.
    if (!event.session_id) {
      if (event.type !== "lead") return json({ error: "type e session_id obrigatórios" }, 400, cors);
      event.session_id = "srv_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 9);
    }
    switch (event.type) {
      case "page_view":
        await env.DB.prepare(
          `INSERT INTO page_views (session_id, page_name, url, title, referrer, user_agent, ip_hash) VALUES (?,?,?,?,?,?,?)`
        ).bind(event.session_id, event.page_name || "other", event.url || null, event.title || null,
          event.referrer || null, event.user_agent || null, event.ip_hash || null).run();
        await queueStandardMetaEvent(event, "page_view", request, env, context);
        break;
      case "click":
        await env.DB.prepare(
          `INSERT INTO clicks (session_id, element_id, element_text, destination, link_type, page_name) VALUES (?,?,?,?,?,?)`
        ).bind(event.session_id, event.element_id || null, event.element_text || null,
          event.destination || null, event.link_type || null, event.page_name || "other").run();
        break;
      case "form_submit":
        await env.DB.prepare(
          `INSERT INTO form_submissions (session_id, form_id, form_data, success, completion_time_ms, page_name) VALUES (?,?,?,?,?,?)`
        ).bind(event.session_id, event.form_id || null, JSON.stringify(event.form_data || {}),
          event.success === false ? 0 : 1, event.completion_time_ms || null, event.page_name || "other").run();
        break;
      case "lead": {
        const isPartner = event.source === "parceiros_lp";
        const contactError = validateLeadContact(event);
        if (contactError) return json({ error: contactError }, 422, cors);
        if (isPartner && (typeof event.partner_role !== "string" || !event.partner_role.trim())) {
          return json({ error: "Informe sua área de atuação." }, 422, cors);
        }
        const partnerSubmissionId = isPartner ? normalizeLeadSubmissionId(event.event_id) : "";
        const partnerMetaEnabled = !!partnerSubmissionId && env.META_PARTNER_LEAD_ENABLED !== "false" &&
          String(env.META_PIXEL_ID) === "3021870508000260" && !!env.META_ACCESS_TOKEN &&
          new URL(request.url).origin === "https://nova.inspiracred.com.br" &&
          request.headers.get("Sec-GPC") !== "1" && request.headers.get("DNT") !== "1";

        const valueLimitError = validateLeadValueLimits(event);
        if (valueLimitError) return json({ error: valueLimitError }, 422, cors);

        const landingForm = event.source === "landing_page" && event.form_type === "home_equity_simulator";
        const landingSubmissionId = landingForm && typeof event.event_id === "string"
          ? normalizeLeadSubmissionId(event.event_id) || (/^e_[a-z0-9]{6,20}_[a-z0-9]{6,15}$/.test(event.event_id) ? event.event_id : "")
          : "";
        if (landingSubmissionId && event.submission_retry === true && env.KV) {
          let receipt;
          try { receipt = await landingRDReceipt(env, landingSubmissionId); }
          catch (_) { return landingRDResponse(null, cors); }
          if (receipt) return landingRDResponse(receipt, cors);
        }

        const leadCookies = parseCookies(request.headers.get("Cookie") || "");
        const leadUA = request.headers.get("User-Agent") || "";

        // Identidade de sessão server-side (Fase A): cookies setados no edge pelo
        // functions/_middleware.js. `_krob_eid` é o external_id ESTÁVEL do Meta
        // (por-pessoa, sobrevive à limpeza do localStorage); fallback pro session_id
        // do client pra leads em voo durante o rollout (antes de o visitante receber
        // o cookie). `_krob_sid` liga o lead à linha `sessions`.
        const krobSid = leadCookies._krob_sid || null;
        const krobEid = leadCookies._krob_eid || null;
        event.external_id = krobEid || event.session_id || null;

        // Resolve fbp/fbc/fbclid pela cadeia body -> cookie de edge -> sessions, com o
        // fbclid CRU (nunca decodificado). Mesma função usada pelo caso "event".
        const leadSourceUrl = event.url || request.headers.get("Referer") || "";
        const fbId = await resolveFbIdentity(env, leadCookies, event, leadSourceUrl);
        const s = fbId.session;
        event.fbp = fbId.fbp;
        event.fbc = fbId.fbc;
        event.fbclid = fbId.fbclid || event.fbclid || "";
        event.click_ts = fbId.clickTs;
        // gclid/UTMs herdam da sessão quando faltaram no lead.
        if (s) {
          if (!event.gclid && s.gclid) event.gclid = s.gclid;
          ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "meta_campaign_id", "meta_adset_id", "meta_ad_id"].forEach((k) => {
            if (!event[k] && s[k]) event[k] = s[k];
          });
        }

        // Sinais de saúde do tracking (Fase B) — gravados no UPDATE 0008 mais abaixo.
        const fbpSource = fbId.fbpSource;
        const fbcSource = fbId.fbcSource;
        const fbclidSource = fbId.fbclidSource;
        const pixelWasBlocked = fbId.pixelWasBlocked;
        const itpExtended = ((fbcSource !== "body" && !!event.fbc) || (fbpSource !== "body" && !!event.fbp)) ? 1 : 0;
        const bot = detectBot(leadUA);
        const uaInfo = parseBrowser(leadUA);
        const hasEmail = event.email ? 1 : 0;
        const hasPhone = event.phone ? 1 : 0;
        const hasName = event.name ? 1 : 0;

        event.lead_kind = normalizeLeadKind(event);
        // O servidor é a fronteira autoritativa: clientes antigos ou manipulados não
        // escolhem o evento Meta. A classificação completa fica no D1/RD e decide apenas
        // quais nomes de evento saem; valores, faixas e motivos nunca entram no payload.
        // O UUID do navegador identifica a tentativa apenas no D1. A Meta recebe
        // outro UUID, criado pelo servidor e reservado junto com o cadastro.
        event.event_id = partnerSubmissionId ? normalizeMetaEventId() : null;
        event.meta_events = normalizeLeadMetaEvents(event, partnerMetaEnabled);
        const metaEventId = event.meta_events[0] && event.meta_events[0].event_id;
        event.event_id = event.event_id || metaEventId || null;

        const leadValues = [event.session_id || null, event.name || null, event.phone || null, event.email || null,
          event.property_type || null, event.property_value || null, event.credit_value || null,
          event.source || null, event.utm_source || null, event.utm_medium || null,
          event.utm_campaign || null, event.utm_content || null, event.utm_term || null,
          event.meta_campaign_id || null, event.meta_adset_id || null, event.meta_ad_id || null,
          event.fbp || null, event.fbc || null, event.fbclid || null, event.gclid || null, event.event_id];
        const insertLead = () => env.DB.prepare(
          `INSERT INTO leads (session_id, name, phone, email, property_type, property_value, credit_value, source, utm_source, utm_medium, utm_campaign, utm_content, utm_term, meta_campaign_id, meta_adset_id, meta_ad_id, fbp, fbc, fbclid, gclid, event_id${partnerSubmissionId ? ", partner_submission_id, partner_role, lead_kind" : ""})
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${partnerSubmissionId ? ",?,?,?" : ""})
           ${partnerSubmissionId ? "ON CONFLICT(partner_submission_id) WHERE partner_submission_id IS NOT NULL DO NOTHING" : ""}`
        ).bind(...(partnerSubmissionId
          ? [...leadValues, partnerSubmissionId, event.partner_role.trim(), event.lead_kind]
          : leadValues)).run();
        // Uma segunda tentativa cobre falhas momentâneas do D1. A chave de Parceiros
        // protege tanto essa tentativa quanto a repetição do envio pelo formulário.
        let leadInsert;
        try { leadInsert = await insertLead(); }
        catch (error) {
          if (landingSubmissionId && isD1DailyRowLimit(error)) {
            return landingRDResponse(await sendLandingLeadOnD1Limit(event, env, landingSubmissionId), cors);
          }
          leadInsert = await insertLead();
        }
        let leadId = leadInsert.meta && leadInsert.meta.last_row_id;
        if (isPartner && leadInsert.success === false) throw new Error("Falha ao gravar cadastro");
        if (partnerSubmissionId && leadInsert.meta?.changes === 0) {
          const saved = await env.DB.prepare("SELECT id, event_id FROM leads WHERE partner_submission_id = ?")
            .bind(partnerSubmissionId).first();
          if (!saved) throw new Error("Cadastro deduplicado não confirmado");
          // Se a primeira escrita deste request persistiu e perdeu a resposta do D1,
          // o UUID reservado ainda identifica esta execução como dona do fan-out.
          if (saved.event_id !== event.event_id) return json({ success: true }, 200, cors);
          leadId = saved.id;
        }
        if (isPartner && !leadId) throw new Error("Cadastro sem confirmação de persistência");
        // Campos qualificadores no NOSSO D1 (pra o dado bater com o que vai pro RD).
        // UPDATE separado + try/catch: se a migration 0003 ainda não tiver criado as
        // colunas, ignora sem quebrar a captura do lead (o INSERT core acima já gravou).
        if (leadId) {
          try {
            await env.DB.prepare(
              `UPDATE leads SET imovel_quitado=?, documentacao_ok=?, situacao_imovel=?, saldo_devedor=?, possui_imovel=?, possui_matricula=?, faixa_credito=?, city=? WHERE id=?`
            ).bind(
              event.imovel_quitado || null, event.documentacao_ok || null, event.situacao_imovel || event.automovel_quitado || null,
              event.saldo_devedor != null ? String(event.saldo_devedor) : null, event.possui_imovel || null,
              event.possui_matricula || null, event.faixa_credito || null, event.city || null, leadId
            ).run();
          } catch (e) { /* colunas ainda não existem (migration 0003 pendente) — ok */ }
          // lead_kind (migration 0004) em UPDATE PRÓPRIO: se a coluna ainda não existir,
          // só isto falha — os qualificadores da 0003 acima continuam sendo gravados.
          try {
            await env.DB.prepare(`UPDATE leads SET lead_kind=? WHERE id=?`)
              .bind(event.lead_kind || null, leadId).run();
          } catch (e) { /* coluna lead_kind ainda não existe (migration 0004 pendente) — ok */ }
          // Cadastros legados sem UUID conservam a escrita de atuacao em separado.
          if (isPartner && !partnerSubmissionId) {
            try {
              await env.DB.prepare(`UPDATE leads SET partner_role=? WHERE id=?`)
                .bind(event.partner_role.trim(), leadId).run();
            } catch (e) { /* migration 0014 ainda nao aplicada neste ambiente */ }
          }
          // Saúde do tracking (migration 0005): de onde vieram fbp/fbc usados na CAPI.
          try {
            await env.DB.prepare(`UPDATE leads SET fbp_source=?, fbc_source=? WHERE id=?`)
              .bind(fbpSource, fbcSource, leadId).run();
          } catch (e) { /* colunas ainda não existem (migration 0005 pendente) — ok */ }
          // Liga o lead à linha `sessions` (migration 0007). UPDATE próprio: se a coluna
          // ainda não existir, só isto falha — o resto do lead já foi gravado.
          try {
            await env.DB.prepare(`UPDATE leads SET krob_sid=? WHERE id=?`).bind(krobSid, leadId).run();
          } catch (e) { /* coluna krob_sid ainda não existe (migration 0007 pendente) — ok */ }
          // Saúde do tracking completa (migration 0008): fonte de fbclid, pixel bloqueado,
          // resgate ITP, bot, navegador/os e cobertura de PII. UPDATE próprio try/catch.
          try {
            await env.DB.prepare(
              `UPDATE leads SET fbclid_source=?, pixel_was_blocked=?, itp_cookie_extended=?, is_bot=?, bot_reason=?, browser=?, os=?, is_mobile=?, has_email=?, has_phone=?, has_name=? WHERE id=?`
            ).bind(
              fbclidSource, pixelWasBlocked, itpExtended, bot.isBot ? 1 : 0, bot.botReason || null,
              uaInfo.browser, uaInfo.os, uaInfo.isMobile ? 1 : 0, hasEmail, hasPhone, hasName, leadId
            ).run();
          } catch (e) { /* colunas 0008 ainda não existem — ok */ }
        }
        if (leadId && context) {
          const sendsToRD = shouldSendLeadToRD(event.lead_kind);
          if (sendsToRD) {
            context.waitUntil(sendLeadToRD(event, env, leadId));
          } else {
            context.waitUntil(markLeadStatus(env, leadId, "rd_status", "nao_enviado"));
          }

          // Filtro de bot (Fase B): crawler (WhatsApp/Slack/Facebook/curl/headless…) NÃO
          // vai pra CAPI — não polui o Pixel/otimização. O lead já foi salvo no D1 com
          // is_bot=1 (métrica de saúde correta). O RD NÃO é gateado por bot de propósito:
          // dropar um lead real por falso-positivo de UA no CRM custa mais que um bot raro.
          if (!event.meta_events.length) {
            context.waitUntil(markLeadStatus(env, leadId, "meta_status", "nao_aplicavel"));
          } else if (!bot.isBot) {
            context.waitUntil(sendLeadToMeta(event, env, leadId, {
              clientIp: request.headers.get("CF-Connecting-IP") || "",
              userAgent: leadUA,
              sourceUrl: event.url || request.headers.get("Referer") || "",
              partnerMetaEnabled,
            }));
            if (isPartner && partnerMetaEnabled) {
              return json({ success: true, meta_lead_event_id: event.event_id }, 200, cors);
            }
          } else {
            try { await env.DB.prepare(`UPDATE leads SET meta_status=? WHERE id=?`).bind("bot_skip", leadId).run(); } catch (e) {}
          }
        }
        break;
      }
      case "event": {
        // A PII eventualmente presente nas propriedades de etapas antigas nunca pode
        // ir pra coluna JSON `events.properties`. Estas etapas ficam só no D1 e não são
        // encaminhadas à Meta.
        const eventProps = stripPii(event.properties);
        await env.DB.prepare(
          `INSERT INTO events (session_id, event_type, event_name, properties, page_name) VALUES (?,?,?,?,?)`
        ).bind(event.session_id, event.event_type || "custom", event.event_name || "custom",
          JSON.stringify(eventProps), event.page_name || null).run();
        await queueStandardMetaEvent(event, event.event_name, request, env, context);
        break;
      }
      case "tap":
        await env.DB.prepare(
          `INSERT INTO heatmap_taps (session_id, page_name, x_pct, y_pct, vw, doc_h, element_id) VALUES (?,?,?,?,?,?,?)`
        ).bind(event.session_id, event.page_name || "other", event.x_pct, event.y_pct,
          event.vw || null, event.doc_h || null, event.element_id || null).run();
        break;
      default:
        return json({ error: "tipo desconhecido" }, 400, cors);
    }
    return json({ success: true }, 200, cors);
  } catch (err) {
    return json({ error: "erro interno" }, 500, cors);
  }
}

/* ---- RD STATION (CRM do cliente — já em produção; só plugamos as páginas novas) ----
 * Token público (mesma conta onde os leads de hoje já caem, era usado no WP antigo) —
 * fica em env.RD_STATION_TOKEN (Cloudflare Pages), não hardcoded no código-fonte.
 * `identificador` é próprio de cada página nova — não usado pelas páginas antigas do
 * cliente — pra não misturar relatório. (O marcador `cf_variante_pagina` que a gente
 * mandava antes NUNCA chegou a existir como campo na conta — o RD descartava
 * silenciosamente; removido. Diferenciar variante hoje é só por `identificador`/UTM.)
 */
const RD_PAGE_CONFIG = {
  landing_page: { identificador: "Simulação", label: "Simulação" },
  home_equity_lp: { identificador: "Home Equity", label: "Home Equity" },
  home_equity_form: { identificador: "Typeform", label: "Typeform" },
  // Contadores permanece no fluxo Home Equity/Projeto Piloto já validado em produção.
  contador_aquisicao_lp: { identificador: "Home Equity", label: "Contadores — Aquisição" },
  // Parceiros NÃO pode reutilizar Home Equity: esse identificador aciona a automação
  // financeira que cria negociações no Projeto Piloto. A conversão de Marketing mantém
  // tag/origem próprias e a negociação é criada explicitamente no funil Parceiros.
  parceiros_lp: { identificador: "Parceiros LP", label: "Parceiros" },
  // Home institucional (/home/): reutiliza o identificador histórico já ligado ao fluxo
  // que cria a Negociação. A origem continua separada por label, tag e UTMs.
  home_institucional: { identificador: "landing-nova-raiz", label: "Site Institucional" },
};

// Rótulo legível da classificação — vai no campo de Lead cf_classificacao_lead.
// Baixo valor também vai ao RD como lead não qualificado; descarte fica só no D1.
const LEAD_KIND_LABEL = {
  home_equity: "Lead",
  home_equity_mql: "MQL",
  auto: "Lead automotivo",
  baixo_valor: "Lead desqualificado",
  descarte: "Banco de dados — não qualificado",
  institucional: "Lead site institucional",
  rural: "Imóvel rural",
  parceiro: "Cadastro de parceiro",
};

function isRuralPropertyType(value) {
  const normalized = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  return normalized === "rural" || normalized === "imovel rural";
}

const MAX_PROPERTY_VALUE = 20000000;
const MAX_CREDIT_VALUE = 12000000;

function validateLeadContact(event) {
  if (!event || (event.source !== "landing_page" && event.source !== "parceiros_lp")) return "";

  const name = String(event.name || "").trim();
  const email = String(event.email || "").trim();
  let phone = String(event.phone || "").replace(/\D/g, "");
  while (phone.length > 11 && phone.startsWith("55")) phone = phone.slice(2);

  if (!name || (event.source === "landing_page" && name.length < 3)) return "Informe seu nome completo.";
  if (!/^[0-9]{10,11}$/.test(phone)) return "Informe um celular com DDD.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "Informe um e-mail válido.";
  return "";
}

function validateLeadValueLimits(event) {
  const credit = Number(event && event.credit_value);
  if (Number.isFinite(credit) && credit > MAX_CREDIT_VALUE) {
    return "O valor do crédito deve ser de até R$ 12.000.000.";
  }

  const property = Number(event && event.property_value);
  const isAuto = String(event && event.possui_automovel || "").trim().toLowerCase() === "sim" ||
    (event && event.lead_kind === "auto" && !event.property_type);
  if (!isAuto && Number.isFinite(property) && property > MAX_PROPERTY_VALUE) {
    return "O valor do imóvel deve ser de até R$ 20.000.000.";
  }
  return "";
}

function normalizeLeadKind(event) {
  const current = event.lead_kind || "";
  // Cadastro profissional: não é solicitação financeira nem evento de crédito.
  if (event.source === "parceiros_lp") return "parceiro";
  if (isRuralPropertyType(event.property_type)) return "rural";
  // A Home não coleta valor de imóvel. Aplica seu mínimo de crédito também
  // no servidor, inclusive para veículos, sem perder a classificação de baixo valor.
  if (event.source === "home_institucional") {
    const credit = Number(event.credit_value || 0);
    if (!Number.isFinite(credit) || credit < 100000) return "baixo_valor";
    return current === "auto" ? "auto" : "institucional";
  }
  if (current === "auto") return "auto";
  if (current === "descarte") return "descarte";

  const credit = Number(event.credit_value || 0);
  const property = Number(event.property_value || 0);
  // ⚠️ SÓ O VALOR define a classificação comercial interna. Imóvel financiado e
  // documentação irregular não impedem a captura; esses dados permanecem apenas no
  // D1/RD e nunca viram evento, parâmetro ou marcador na Meta.
  if (credit < 200000 || property < 400000) return "baixo_valor";
  if (credit >= 350000 && property >= 700000) return "home_equity_mql";
  return "home_equity";
}

function normalizeLeadSubmissionId(value) {
  return typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : "";
}

function normalizeMetaEventId() {
  // Nunca repassar IDs controlados pelo cliente: um identificador textual poderia
  // codificar valor, faixa, documentação ou classificação. Sem Pixel no navegador,
  // não há deduplicação client/server a preservar; o servidor gera um UUID opaco.
  try { return crypto.randomUUID(); }
  catch (_) { return `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`; }
}

function normalizeLeadMetaEvents(event, partnerMetaEnabled = false) {
  const kind = event.lead_kind || normalizeLeadKind(event);
  if (event.source === "parceiros_lp" || kind === "parceiro") {
    return partnerMetaEnabled && event.source === "parceiros_lp" && kind === "parceiro" && event.event_id
      ? [{ name: "Lead", event_id: event.event_id }]
      : [];
  }
  return metaEventNamesForLeadKind(kind).map((name) => ({ name, event_id: normalizeMetaEventId() }));
}

function metaEventNamesForLeadKind(kind) {
  // O servidor seleciona o evento pela classificação financeira. A elegibilidade
  // da conversão de Parceiros é verificada separadamente em normalizeLeadMetaEvents.
  if (kind === "home_equity_mql") return ["Lead", "LeadQualificado"];
  if (kind === "home_equity" || kind === "parceiro") return ["Lead"];
  return [];
}

function metaEventNameForLeadKind(kind) {
  const names = metaEventNamesForLeadKind(kind);
  return names.length ? names[names.length - 1] : "";
}

const FUNNEL_META_EVENTS = {
  page_view: "PageView",
};

function normalizeFunnelMetaEvent(eventName) {
  if (typeof eventName !== "string" || !Object.hasOwn(FUNNEL_META_EVENTS, eventName)) return "";
  return FUNNEL_META_EVENTS[eventName];
}

function sanitizeMetaSourceUrl(value) {
  return "https://nova.inspiracred.com.br/";
}

function shouldSendLeadToRD(kind) {
  return kind === "home_equity" || kind === "home_equity_mql" || kind === "auto" ||
    kind === "baixo_valor" || kind === "institucional" || kind === "rural" || kind === "descarte" ||
    kind === "parceiro";
}

async function markLeadStatus(env, leadId, column, status) {
  if (column !== "rd_status" && column !== "meta_status") return;
  try {
    await env.DB.prepare(`UPDATE leads SET ${column} = ? WHERE id = ?`).bind(status, leadId).run();
  } catch (e) { /* não derruba captura */ }
}

// Identificador do RD por PÁGINA. O tipo do lead vai separado por tag +
// cf_classificacao_lead, pra não misturar página de origem com classificação.
function rdIdentificador(cfg) {
  return cfg.identificador;
}

// Tags do RD: tipo do lead + (Site Institucional) "site institucional" e a solução
// escolhida no formulário da Home. Tag não depende de campo criado na conta — o RD cria
// na hora — por isso é o jeito de a equipe ver a solução sem mexer em campo/combinação.
function rdTags(event) {
  const tags = [];
  if (event.lead_kind === "auto") tags.push("lead automóvel");
  if (event.lead_kind === "baixo_valor") tags.push("lead não qualificado");
  if (event.lead_kind === "descarte") tags.push("lead não qualificado");
  if (event.lead_kind === "rural") tags.push("imóvel rural");
  if (event.source === "home_institucional") {
    tags.push("site institucional");
    if (event.solucao) tags.push(String(event.solucao).toLowerCase().slice(0, 60));
  }
  if (event.source === "contador_aquisicao_lp") {
    tags.push("contabilidade", "lp contadores", "aquisição carteira contábil");
  }
  if (event.source === "parceiros_lp") tags.push("parceiro");
  return tags.length ? tags : undefined;
}

async function sendLeadToRD(event, env, leadId) {
  const cfg = RD_PAGE_CONFIG[event.source];
  const isPartner = event.source === "parceiros_lp";
  if (!cfg) return "no_config";
  if (!env.RD_STATION_TOKEN && !(isPartner && env.RD_CRM_API_TOKEN)) return "no_token";

  // Contrato RD: telefone internacional e cf_whatsapp_com_ddd nacional.
  // Remove DDIs 55 excedentes sem confundir o DDD 55 e omite entradas inválidas.
  const rawDigits = (event.phone || "").replace(/\D/g, "");
  let phoneDigits = rawDigits;
  while (phoneDigits.length > 11 && phoneDigits.startsWith("55")) phoneDigits = phoneDigits.slice(2);
  if (!/^[0-9]{10,11}$/.test(phoneDigits)) phoneDigits = "";
  const str = (v) => (v != null && v !== "" ? String(v) : undefined);
  // Deriva a faixa de crédito (texto legível) a partir do valor numérico — usada nas
  // páginas que não têm o passo de faixa (landing/home equity) pra alimentar o campo
  // de Lead "Qual valor você está buscando?" que o CRM mapeia p/ a Negociação "Valor Pretendido".
  const faixaFromCredit = (v) => {
    const n = Number(v);
    if (!n || isNaN(n)) return undefined;
    if (n < 200000) return "Menos de R$ 200 mil";
    if (n < 500000) return "De R$ 200 mil a R$ 500 mil";
    if (n < 900000) return "De R$ 500 mil a R$ 900 mil";
    return "Acima de R$ 900 mil";
  };
  // "Imóvel Quitado?" (Sim/Não) p/ o campo de Lead cf_imovel_quitado — TEXTO LIVRE que
  // a Combinação de Campos do CRM mapeia p/ a Negociação "Imóvel Quitado?" (também texto).
  // ⚠️ Tem que ser TEXTO nos dois lados: o RD só mapeia campos de MESMO tipo, então o
  // picklist "Situação atual no imóvel" (seleção única) NÃO serve p/ preencher o card.
  // Normaliza p/ Sim/Não consistente nas 2 páginas que perguntam sobre a quitação:
  //   • landing: "Seu imóvel está quitado?" já vem "Sim"/"Não" (event.imovel_quitado)
  //   • home equity: "Situação do imóvel" vem "Quitado"/"Financiado" (event.situacao_imovel)
  const imovelQuitado = (() => {
    if (event.imovel_quitado === "Sim" || event.imovel_quitado === "Não") return event.imovel_quitado;
    if (event.automovel_quitado === "Sim" || event.automovel_quitado === "Não") return event.automovel_quitado;
    if (event.situacao_imovel === "Quitado") return "Sim";
    if (event.situacao_imovel === "Financiado") return "Não";
    if (event.automovel_quitado === "Quitado") return "Sim";
    if (event.automovel_quitado === "Financiado") return "Não";
    return undefined;
  })();
  const payload = {
    token_rdstation: env.RD_STATION_TOKEN,
    identificador: rdIdentificador(cfg),
    tags: rdTags(event),
    nome: event.name || undefined,
    email: event.email || (phoneDigits ? `${phoneDigits}@lead.inspiracred.com.br` : undefined),
    telefone: phoneDigits ? `+55${phoneDigits}` : undefined,
    // Campos personalizados (cf_*): identificadores CONFIRMADOS na conta do cliente (lidos
    // em RD Station > Configurações > Campos personalizados, 2026-07-15 — lista de 25).
    // ⚠️ Antes mandávamos identificadores INVENTADOS (cf_tipo_imovel, cf_valor_imovel,
    // cf_valor_emprestimo_desejado, cf_faixa_credito, cf_possui_imovel,
    // cf_imovel_com_matricula, cf_cidade, cf_saldo_devedor, cf_variante_pagina) que não
    // existiam na conta — a API do RD ignora silenciosamente cf_* desconhecido (não cria
    // campo novo, só descarta). É por isso que só nome/e-mail/telefone chegavam.
    // Estes 4 alimentam campos que o CRM mapeia p/ a NEGOCIAÇÃO (Combinação de Campos):
    //   cf_qual_o_tipo_do_seu_imovel   -> Negociação "Qual o tipo do seu imóvel?"
    //   cf_avaliacao_do_imovel         -> Negociação "Valor Imóvel"
    //   cf_qual_valor_voce_esta_buscando -> Negociação "Valor Pretendido"
    //   cf_seu_imovel_possui_matricula -> Negociação "Documentação ok?"
    // Por isso mandamos o valor/faixa/documentação em TODAS as páginas (não só no multi-step).
    cf_qual_o_tipo_do_seu_imovel: str(event.property_type),
    cf_valor_aproximado_do_imovel: str(event.property_value),
    cf_avaliacao_do_imovel: str(event.property_value),           // mesmo valor; é este campo que o CRM lê p/ "Valor Imóvel" da Negociação
    cf_valor_de_emprestimo_desejado: str(event.credit_value),
    cf_qual_valor_voce_esta_buscando: str(event.faixa_credito) || faixaFromCredit(event.credit_value), // faixa: multi-step manda pronto; landing/HE deriva do valor
    cf_voce_possui_imovel: str(event.possui_imovel),             // formulário multi-step: Sim/Não
    cf_seu_imovel_possui_matricula: str(event.possui_matricula) || str(event.documentacao_ok), // multi-step: matrícula; landing: documentação (mesma pergunta na Negociação "Documentação ok?")
    cf_whatsapp_com_ddd: phoneDigits || undefined,               // duplica o telefone (campo próprio da conta)
    cf_anuncio: str(event.utm_content),                          // nome do anúncio/criativo (utm_content = {{ad.name}} do Meta) — campo "Anúncio"/cf_anuncio criado na conta 2026-07-16
    // "Imóvel Quitado?" (cf_imovel_quitado, TEXTO) — campo de Lead criado 2026-07-17 que a
    // Combinação de Campos do CRM mapeia p/ a Negociação "Imóvel Quitado?" (texto->texto).
    // Sim/Não vindo da landing ("está quitado?") e da HE ("situação"->Sim/Não). Ver helper acima.
    cf_imovel_quitado: imovelQuitado,
    // "cidade" — campo PADRÃO do RD (nome de API "city", não é cf_*). Vem do multi-step.
    city: str(event.city),
    // "Estado" — campo PADRÃO do RD (nome de API "state"). Só a Home institucional manda
    // (UF, ex. "RJ"). ⚠️ Não conferido na conta ainda: se o nome não bater, o RD ignora
    // em silêncio (não quebra o envio).
    state: str(event.state),
    // "Saldo Devedor" (cf_saldo_devedor, TEXTO) — campo de Lead CRIADO em 2026-07-28.
    // ⚠️ Identificador LIDO na tela depois de criar (o RD gera o slug a partir do nome);
    // conferido: `cf_saldo_devedor`. Só vem preenchido quando o bem está financiado e
    // permanece restrito à operação interna no RD.
    // Falta criar a Combinação de Campos p/ subir pra Negociação (texto->texto).
    cf_saldo_devedor: str(event.saldo_devedor),
    traffic_source: event.utm_source || undefined,
    traffic_medium: event.utm_medium || undefined,
    traffic_campaign: event.utm_campaign || undefined,
    // Classificação do lead (pivô 2026-07-22) — TEXTO, pra equipe ver/filtrar dentro do
    // RD. ⚠️ Depende de existir um campo de Lead com identificador EXATO
    // "cf_classificacao_lead" na conta (senão o RD ignora silenciosamente, como sempre
    // faz com cf_* desconhecido) — confirmar/criar antes de contar com isso no card.
    cf_classificacao_lead: LEAD_KIND_LABEL[event.lead_kind] || undefined,
    // UTMs individuais em campos de Lead PRÓPRIOS (além de traffic_source/medium/campaign
    // nativos acima). Os nativos traffic_* NÃO sobem pra Negociação — só campo de Lead
    // personalizado é mapeável na "Combinação de Campos" (De→Para, texto→texto). Por isso
    // o card da Negociação vinha com UTM vazio.
    // ✅ Identificadores CONFERIDOS ao vivo na conta do cliente (RD > Converter > Campos
    // personalizados, 2026-07-23): cf_utm_source, cf_utm_medium, cf_utm_campaign,
    // cf_utm_content, cf_utm_term — os 5 existem. NUNCA usar o ID interno hex do campo:
    // a API de conversão só aceita o "identificador" cf_*, e descarta em silêncio o resto.
    cf_utm_source: str(event.utm_source),
    cf_utm_medium: str(event.utm_medium),
    cf_utm_campaign: str(event.utm_campaign),
    // ⚠️ cf_utm_content É NECESSÁRIO: o cf_anuncio (acima) é um campo SEPARADO ("Anúncio").
    // Mandar só pro cf_anuncio deixava o campo "UTM Content" da Negociação vazio.
    cf_utm_content: str(event.utm_content),
    cf_utm_term: str(event.utm_term),
    // IDs imutaveis da hierarquia Meta. Os campos precisam existir no RD como texto;
    // enquanto nao existirem, o RD apenas ignora estas chaves sem afetar o lead.
    cf_meta_campaign_id: str(event.meta_campaign_id),
    cf_meta_adset_id: str(event.meta_adset_id),
    cf_meta_ad_id: str(event.meta_ad_id),
    // "Formulário de Origem" — campo de Lead CRIADO em 2026-07-23 + mapeado pra Negociação.
    // ⚠️ O identificador tem "de": `cf_formulario_de_origem` (o RD gera o slug a partir do
    // nome e MANTÉM as preposições). Enviar `cf_formulario_origem` seria descartado em
    // silêncio. Valor legível = Simulação / Home Equity / Typeform.
    cf_formulario_de_origem: str(cfg.label || event.source),
  };
  Object.keys(payload).forEach((k) => payload[k] === undefined && delete payload[k]);

  let marketingStatus = "no_token";
  if (env.RD_STATION_TOKEN) {
    try {
      const res = await fetch("https://www.rdstation.com.br/api/1.3/conversions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        ...(leadId == null ? { signal: AbortSignal.timeout(8000) } : {}),
      });
      marketingStatus = res.ok ? "ok" : `http_${res.status}`;
    } catch (e) {
      marketingStatus = "fetch_error";
    }
  }

  // Só novos cadastros de Parceiros entram nesta rota. Não há busca, reenvio ou
  // movimentação de leads/negociações históricas. O funil e a etapa são resolvidos por
  // nome exato na API para não hardcodar IDs não confirmados da conta do cliente.
  let status = marketingStatus;
  if (isPartner) {
    const crmStatus = await createPartnerDealInRD(event, env, leadId, phoneDigits);
    status = marketingStatus === "ok" && crmStatus === "ok"
      ? "ok"
      : `marketing_${marketingStatus}|crm_${crmStatus}`.slice(0, 120);
  }
  if (leadId != null) {
    try {
      await env.DB.prepare(`UPDATE leads SET rd_status = ? WHERE id = ?`).bind(status, leadId).run();
    } catch (e) { /* A falha do registro não altera a resposta do RD. */ }
  }
  return status;
}

const RD_PARTNER_PIPELINE_NAME = "Parceiros - Captação e Formalização";
const RD_PARTNER_STAGE_NAME = "Novo parceiro";
const RD_PARTNER_ROLE_FIELD_LABEL = "Área de atuação";
let rdPartnerDestinationCache = null;
let rdPartnerRoleFieldsCache = null;

function normalizeRDName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function rdListFromResponse(body, keys) {
  if (Array.isArray(body)) return body;
  for (const key of keys) {
    if (body && Array.isArray(body[key])) return body[key];
  }
  if (body && body.data) return rdListFromResponse(body.data, keys);
  return [];
}

async function rdCrmRequest(path, token, options) {
  const join = path.includes("?") ? "&" : "?";
  const res = await fetch(`https://crm.rdstation.com/api/v1/${path}${join}token=${encodeURIComponent(token)}`, options);
  let body = null;
  try { body = await res.json(); } catch (e) { /* resposta sem JSON */ }
  return { ok: res.ok, status: res.status, body };
}

function exactRDMatch(items, expectedName) {
  const expected = normalizeRDName(expectedName);
  const matches = items.filter((item) => normalizeRDName(item && item.name) === expected);
  return matches.length === 1 ? matches[0] : null;
}

function rdCustomFieldHasValue(items, fieldId, expectedValue) {
  return (Array.isArray(items) ? items : []).some((item) =>
    String(item && item.custom_field_id || "") === String(fieldId) &&
    String(item && item.value || "").trim() === String(expectedValue || "").trim()
  );
}

async function resolvePartnerRDDestination(token) {
  const now = Date.now();
  if (rdPartnerDestinationCache && rdPartnerDestinationCache.expiresAt > now) {
    return rdPartnerDestinationCache.value;
  }

  const pipelinesResponse = await rdCrmRequest("deal_pipelines?limit=200", token);
  if (!pipelinesResponse.ok) return { status: `pipelines_http_${pipelinesResponse.status}` };
  const pipelines = rdListFromResponse(pipelinesResponse.body, ["deal_pipelines", "pipelines"]);
  const pipeline = exactRDMatch(pipelines, RD_PARTNER_PIPELINE_NAME);
  if (!pipeline || !pipeline.id) return { status: "pipeline_missing_or_ambiguous" };

  const stagesResponse = await rdCrmRequest(
    `deal_stages?deal_pipeline_id=${encodeURIComponent(pipeline.id)}&limit=12`,
    token
  );
  if (!stagesResponse.ok) return { status: `stages_http_${stagesResponse.status}` };
  const stages = rdListFromResponse(stagesResponse.body, ["deal_stages", "stages"]);
  const stage = exactRDMatch(stages, RD_PARTNER_STAGE_NAME);
  if (!stage || !stage.id) return { status: "stage_missing_or_ambiguous" };

  const value = { pipelineId: pipeline.id, stageId: stage.id };
  rdPartnerDestinationCache = { value, expiresAt: now + 5 * 60 * 1000 };
  return value;
}

async function listRDCustomFields(token, entity) {
  const response = await rdCrmRequest(`custom_fields?for=${encodeURIComponent(entity)}`, token);
  if (!response.ok) return { status: `${entity}_fields_http_${response.status}` };
  return { fields: rdListFromResponse(response.body, ["custom_fields", "fields"]) };
}

async function createRDCustomField(token, entity) {
  const response = await rdCrmRequest("custom_fields", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      custom_field: {
        label: RD_PARTNER_ROLE_FIELD_LABEL,
        type: "text",
        for: entity,
        required: false,
        unique: false,
        visible: true,
      },
    }),
  });
  if (!response.ok) return { status: `${entity}_field_create_http_${response.status}` };
  const field = response.body && (response.body.custom_field || response.body);
  if (!field || !field.id) return { status: `${entity}_field_create_unverified` };
  return { field };
}

async function ensureRDCustomFieldVisible(token, entity, field) {
  if (field && field.visible === true) return { field };
  if (!field || !field.id) return { status: `${entity}_field_id_missing` };
  const response = await rdCrmRequest(`custom_fields/${encodeURIComponent(field.id)}`, token, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      custom_field: {
        label: RD_PARTNER_ROLE_FIELD_LABEL,
        type: "text",
        for: entity,
        required: false,
        unique: false,
        visible: true,
      },
    }),
  });
  if (!response.ok) return { status: `${entity}_field_visibility_http_${response.status}` };
  const updated = response.body && (response.body.custom_field || response.body);
  if (!updated || !updated.id || updated.visible !== true) {
    return { status: `${entity}_field_visibility_unverified` };
  }
  return { field: updated };
}

async function resolveOrCreateRDCustomField(token, entity) {
  const listed = await listRDCustomFields(token, entity);
  if (listed.status) return listed;
  const matches = listed.fields.filter(
    (field) => normalizeRDName(field && field.name || field && field.label) === normalizeRDName(RD_PARTNER_ROLE_FIELD_LABEL)
  );
  if (matches.length > 1) return { status: `${entity}_field_ambiguous` };
  if (matches.length === 1 && matches[0].id) {
    return ensureRDCustomFieldVisible(token, entity, matches[0]);
  }

  const created = await createRDCustomField(token, entity);
  if (!created.status) return ensureRDCustomFieldVisible(token, entity, created.field);

  // Se duas requisições criarem o mesmo campo ao mesmo tempo, a API pode rejeitar uma
  // delas. Relista uma vez e aceita apenas um resultado exato; nunca escolhe por aproximação.
  const relisted = await listRDCustomFields(token, entity);
  if (relisted.status) return created;
  const relistedMatches = relisted.fields.filter(
    (field) => normalizeRDName(field && field.name || field && field.label) === normalizeRDName(RD_PARTNER_ROLE_FIELD_LABEL)
  );
  return relistedMatches.length === 1 && relistedMatches[0].id
    ? ensureRDCustomFieldVisible(token, entity, relistedMatches[0])
    : created;
}

async function resolvePartnerRoleFields(token) {
  const now = Date.now();
  if (rdPartnerRoleFieldsCache && rdPartnerRoleFieldsCache.expiresAt > now) {
    return rdPartnerRoleFieldsCache.value;
  }

  const contact = await resolveOrCreateRDCustomField(token, "contact");
  if (contact.status) return { status: contact.status };
  const deal = await resolveOrCreateRDCustomField(token, "deal");
  if (deal.status) return { status: deal.status };
  const value = { contactFieldId: contact.field.id, dealFieldId: deal.field.id };
  rdPartnerRoleFieldsCache = { value, expiresAt: now + 5 * 60 * 1000 };
  return value;
}

async function createPartnerDealInRD(event, env, leadId, phoneDigits) {
  if (!env.RD_CRM_API_TOKEN) return "no_token";
  const partnerRole = String(event.partner_role || "").trim();
  if (!partnerRole) return "role_missing";
  let destination;
  try {
    destination = await resolvePartnerRDDestination(env.RD_CRM_API_TOKEN);
  } catch (e) {
    return "destination_fetch_error";
  }
  if (destination.status) return destination.status;

  let roleFields;
  try {
    roleFields = await resolvePartnerRoleFields(env.RD_CRM_API_TOKEN);
  } catch (e) {
    return "role_fields_fetch_error";
  }
  if (roleFields.status) return roleFields.status;

  const utmFields = Object.entries(rdDealUtmValues(event))
    .filter(([, value]) => value !== "")
    .map(([custom_field_id, value]) => ({ custom_field_id, value }));
  const contact = {
    name: event.name || "Novo parceiro",
    contact_custom_fields: [{ custom_field_id: roleFields.contactFieldId, value: partnerRole }],
  };
  if (event.email) contact.emails = [{ email: String(event.email) }];
  if (phoneDigits) contact.phones = [{ phone: `+55${phoneDigits}`, type: "work" }];
  const body = {
    deal: {
      name: `Parceria | ${event.name || "Novo cadastro"} | Lead ${leadId}`,
      deal_stage_id: destination.stageId,
      deal_custom_fields: [{ custom_field_id: roleFields.dealFieldId, value: partnerRole }, ...utmFields],
    },
    contacts: [contact],
  };

  let created;
  try {
    created = await rdCrmRequest("deals", env.RD_CRM_API_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return "create_fetch_error";
  }
  if (!created.ok) return `create_http_${created.status}`;

  const deal = created.body && (created.body.deal || created.body);
  const dealId = deal && (deal.id || deal._id);
  const returnedStageId = deal && (deal.deal_stage_id || (deal.deal_stage && deal.deal_stage.id));
  const returnedPipelineId = deal && (deal.deal_pipeline_id || (deal.deal_stage && deal.deal_stage.deal_pipeline_id));
  if (!returnedStageId || String(returnedStageId) !== String(destination.stageId)) return "destination_unverified";
  if (returnedPipelineId && String(returnedPipelineId) !== String(destination.pipelineId)) return "pipeline_mismatch";
  if (!dealId) return "deal_id_unverified";

  let persistedDeal;
  let persistedContacts;
  try {
    persistedDeal = await rdCrmRequest(`deals/${encodeURIComponent(dealId)}`, env.RD_CRM_API_TOKEN);
    persistedContacts = await rdCrmRequest(
      `deals/${encodeURIComponent(dealId)}/contacts?limit=200`,
      env.RD_CRM_API_TOKEN
    );
  } catch (e) {
    return "role_verify_fetch_error";
  }
  if (!persistedDeal.ok) return `deal_verify_http_${persistedDeal.status}`;
  if (!persistedContacts.ok) return `contact_verify_http_${persistedContacts.status}`;

  const verifiedDeal = persistedDeal.body && (persistedDeal.body.deal || persistedDeal.body);
  if (!rdCustomFieldHasValue(verifiedDeal && verifiedDeal.deal_custom_fields, roleFields.dealFieldId, partnerRole)) {
    return "deal_role_unverified";
  }
  if (!utmFields.every(({ custom_field_id, value }) =>
    rdCustomFieldHasValue(verifiedDeal && verifiedDeal.deal_custom_fields, custom_field_id, value)
  )) return "deal_utm_unverified";

  const verifiedContacts = rdListFromResponse(persistedContacts.body, ["contacts"]);
  const contactVerified = verifiedContacts.some((item) =>
    rdCustomFieldHasValue(item && item.contact_custom_fields, roleFields.contactFieldId, partnerRole)
  );
  if (!contactVerified) return "contact_role_unverified";
  return "ok";
}

/* ---- META CAPI (server-side, sem Pixel no navegador) ----
 * DORME até os secrets META_PIXEL_ID + META_ACCESS_TOKEN existirem no Pages —
 * sem eles, retorna cedo e nada é enviado. PII permitida por origem vai em SHA-256
 * (Advanced Matching). A landing de Simulação preserva o comportamento anterior e
 * não acrescenta o novo e-mail ao payload Meta; o dado segue completo ao D1/RD.
 * fbp/fbc são resolvidos pela cadeia body -> cookie
 * first-party de edge -> sessão D1. Cada conversão recebe event_id próprio para
 * idempotência no destino, embora não exista uma cópia client-side para deduplicar.
 * O modo CAPI-only é deliberado para o dataset financeiro da InspiraCred.
 * O resultado agregado fica em leads.meta_status e meta_capi_batches.
 * Opcional: META_TEST_EVENT_CODE p/ validar na aba "Testar eventos" do Meta.
 */
async function sha256Hex(value) {
  if (!value) return "";
  const norm = String(value).toLowerCase().trim();
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Chaves de PII que os formularios mandam junto do evento de funil SO pro Advanced
// Matching. Nunca podem ser persistidas em events.properties nem ir pro custom_data.
const PII_KEYS = ["name", "nome", "email", "e_mail", "phone", "telefone", "whatsapp"];
function stripPii(props) {
  const out = {};
  const src = props && typeof props === "object" ? props : {};
  Object.keys(src).forEach((k) => {
    if (PII_KEYS.indexOf(k) > -1) return;
    out[k] = src[k];
  });
  return out;
}

// Cidade no formato do Meta: minusculas, sem acento, sem espaco nem pontuacao.
function normCity(value) {
  if (!value) return "";
  return String(value)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z]/g, "");
}

// Monta o user_data do Advanced Matching. Usado pelos DOIS senders (lead e evento de
// funil) - antes so o lead mandava PII, e os eventos de funil (maior volume do dataset)
// iam com ip/ua/fbp/fbc/external_id apenas, derrubando a media do EMQ.
// Normalizacao = toLowerCase+trim (sha256Hex), SEM tirar acento/apostrofo de nome:
// e o que o Meta espera (ver CLAUDE.md).
async function buildUserData(event, ctx, fbc) {
  const phoneDigits = (event.phone || "").replace(/\D/g, "");
  const nameParts = (event.name || "").trim().split(/\s+/);
  const fn = nameParts[0] || "";
  const ln = nameParts.slice(1).join(" ") || "";

  const userData = {
    client_ip_address: ctx.clientIp || undefined,
    client_user_agent: ctx.userAgent || undefined,
    fbp: event.fbp || undefined,
    fbc: fbc || undefined,
  };
  const em = await sha256Hex(event.email);
  const ph = await sha256Hex(phoneDigits);
  const hfn = await sha256Hex(fn);
  const hln = await sha256Hex(ln);
  const hct = await sha256Hex(normCity(event.city));
  // Somos 100% Brasil - country e ganho de correspondencia de graca.
  const hcountry = await sha256Hex("br");
  // external_id estavel: _krob_eid (cookie de edge 400d) resolvido no handleTrack;
  // fallback pro session_id do client pra eventos em voo antes de o cookie existir.
  const ext = await sha256Hex(event.external_id || event.session_id);
  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];
  if (hfn) userData.fn = [hfn];
  if (hln) userData.ln = [hln];
  if (hct) userData.ct = [hct];
  if (hcountry) userData.country = [hcountry];
  if (ext) userData.external_id = [ext];
  return userData;
}

function parseCookies(header) {
  const out = {};
  (header || "").split(";").forEach((c) => {
    const i = c.indexOf("=");
    if (i > -1) out[c.slice(0, i).trim()] = c.slice(i + 1).trim();
  });
  return out;
}

// Valor CRU de um parametro da query — MESMA regex do _middleware.js/track.js.
// A Meta exige o fbclid EXATAMENTE como veio na URL do anuncio; qualquer decode
// (percent-encoding, "+" -> espaco) faz ela acusar "valor fbclid modificado no
// parametro fbc" e derrubar a qualidade da correspondencia.
function rawParamFromUrl(url, name) {
  try {
    const q = String(url || "");
    const i = q.indexOf("?");
    if (i === -1) return "";
    const m = q.slice(i).match(new RegExp("[?&]" + name + "=([^&#]*)"));
    return m ? m[1] : "";
  } catch (e) { return ""; }
}

function fbcPayload(value) {
  const valid = validateFbCookie(value);
  if (!valid) return "";
  // O payload pode conter pontos; remova apenas os tres campos fixos do prefixo.
  return valid.replace(/^fb\.\d+\.\d+\./, "");
}

// Monta o fbc no formato do Meta. Um cookie so pode acompanhar o fbclid atual se
// carregar exatamente o mesmo payload. Isso evita combinar um clique novo com um
// _fbc antigo, causa do diagnostico "valor fbclid modificado no parametro fbc".
// `clickTs` e o timestamp do CLIQUE (sessions.created_at); o fallback Date.now()
// so e usado quando nao ha uma linha de sessao disponivel.
function buildFbc({ fbc, fbclid, clickTs }) {
  const valid = validateFbCookie(fbc);
  if (valid && (!fbclid || fbcPayload(valid) === String(fbclid))) return valid;
  if (!fbclid) return "";
  const ts = Number(clickTs) > 0 ? Number(clickTs) : Date.now();
  return `fb.${SUB_DOMAIN_INDEX}.${ts}.${fbclid}`;
}

// Resolve fbp/fbc/fbclid pela cadeia body -> cookie de edge (400d) -> linha `sessions`.
// Usada pelos casos "lead" E "event": antes so o "lead" tinha o fallback de sessao,
// e por isso os eventos de funil perdiam o fbc cru em navegacao interna.
async function resolveFbIdentity(env, cookies, event, sourceUrl) {
  const bodyFbp = validateFbCookie(event.fbp);
  const bodyFbc = validateFbCookie(event.fbc);
  const bodyFbclid = event.fbclid || "";
  const cookieFbp = validateFbCookie(cookies._fbp);
  const cookieFbc = validateFbCookie(cookies._fbc);
  // Fonte CRUA independente do navegador: o fbclid da propria URL do evento.
  const urlFbclid = rawParamFromUrl(sourceUrl, "fbclid");

  let s = null;
  const krobSid = cookies._krob_sid || null;
  if (krobSid) {
    try {
      s = await env.DB.prepare("SELECT * FROM sessions WHERE session_id = ?").bind(krobSid).first();
    } catch (e) { /* sessions ainda nao existe (migration 0006 pendente) — ok */ }
  }
  const sessionFbp = s ? validateFbCookie(s.fbp) : "";
  const sessionFbc = s ? validateFbCookie(s.fbc) : "";

  const fbclid = bodyFbclid || urlFbclid || (s && s.fbclid) || "";
  const fbcCandidates = [
    { value: bodyFbc, source: "body" },
    { value: cookieFbc, source: "edge_cookie" },
    { value: sessionFbc, source: "session" },
  ].filter((candidate) => candidate.value);
  // Quando existe um clique atual, prioriza o _fbc que realmente pertence a ele.
  // Em uma nova visita de anuncio, o body/cookie pode ainda carregar o clique anterior,
  // enquanto a sessao no edge ja possui o par atualizado.
  const selectedFbc = (fbclid
    ? fbcCandidates.find((candidate) => fbcPayload(candidate.value) === String(fbclid))
    : null) || fbcCandidates[0] || { value: "", source: "none" };
  // clickTs: created_at da sessao e o 1o acesso = o clique no anuncio (segundos -> ms).
  const clickTs = s && s.created_at ? Number(s.created_at) * 1000 : 0;

  return {
    session: s,
    krobSid,
    fbp: bodyFbp || cookieFbp || sessionFbp || "",
    fbc: selectedFbc.value,
    fbclid,
    clickTs,
    fbpSource: bodyFbp ? "body" : (cookieFbp ? "edge_cookie" : (sessionFbp ? "session" : "none")),
    fbcSource: selectedFbc.source,
    fbclidSource: bodyFbclid ? "url" : (urlFbclid ? "event_url" : (s && s.fbclid ? "session" : "none")),
    pixelWasBlocked: (!bodyFbp && !bodyFbc) ? 1 : 0,
  };
}

// Valida o formato do cookie _fbp/_fbc do Meta (fb.{index}.{ts}.{payload}); retorna ""
// se malformado, pra não mandar lixo pra CAPI. Portado de krob-tracking-stack/tracker.js.
function validateFbCookie(value) {
  if (!value) return "";
  const parts = String(value).split(".");
  if (parts.length < 4 || parts.length > 5) return "";
  if (parts[0] !== "fb") return "";
  if (!/^\d+$/.test(parts[1])) return "";
  if (!/^\d+$/.test(parts[2])) return "";
  if (!parts[3]) return "";
  return value;
}

// Detecta crawler/bot por User-Agent (WhatsApp/Slack/Facebook/curl/headless…). Bot NÃO
// vai pra CAPI (não polui o Pixel). Portado de krob-tracking-stack/tracker.js.
function detectBot(userAgent) {
  if (!userAgent || userAgent.length < 10) return { isBot: true, botReason: "UA ausente ou curto" };
  const patterns = [
    { p: /googlebot|google-inspectiontool/i, r: "Googlebot" },
    { p: /bingbot|msnbot/i, r: "Bingbot" },
    { p: /facebookexternalhit|facebot/i, r: "Facebook crawler" },
    { p: /twitterbot/i, r: "Twitter crawler" },
    { p: /linkedinbot/i, r: "LinkedIn crawler" },
    { p: /slackbot/i, r: "Slackbot" },
    { p: /whatsapp/i, r: "WhatsApp preview" },
    { p: /bot|crawler|spider|scraper|headless/i, r: "Bot genérico" },
    { p: /python-requests|axios|node-fetch|curl|wget|httpie/i, r: "Lib HTTP" },
    { p: /phantomjs|selenium|puppeteer|playwright/i, r: "Automação" },
  ];
  for (const { p, r } of patterns) if (p.test(userAgent)) return { isBot: true, botReason: r };
  return { isBot: false, botReason: "" };
}

// Parse leve de navegador/OS/mobile a partir do UA. Portado de krob-tracking-stack.
function parseBrowser(ua) {
  const r = { browser: "Desconhecido", os: "Desconhecido", isMobile: false };
  if (!ua) return r;
  r.isMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
  if (/Edg\//i.test(ua)) r.browser = "Edge";
  else if (/OPR\//i.test(ua)) r.browser = "Opera";
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) r.browser = "Chrome";
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) r.browser = "Safari";
  else if (/Firefox\//i.test(ua)) r.browser = "Firefox";
  if (/Windows/i.test(ua)) r.os = "Windows";
  else if (/Mac OS X/i.test(ua)) r.os = "macOS";
  else if (/iPhone|iPad/i.test(ua)) r.os = "iOS";
  else if (/Android/i.test(ua)) r.os = "Android";
  else if (/Linux/i.test(ua)) r.os = "Linux";
  return r;
}

// Resposta agregada do lote, nunca recibo de aceitação de cada event_id.
// Allowlist técnica: não persistir body, mensagens, payload, URL, cookies ou PII.
function metaAuditInteger(value, max = 2147483647) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

async function readMetaAuditResponse(res, sentCount) {
  const audit = { http_status: metaAuditInteger(res.status, 599), events_received: null,
    error_code: null, error_subcode: null, outcome: res.ok ? "invalid_response" : "http_error" };
  let reader;
  try {
    reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16384) { await reader.cancel(); return audit; }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (!body || typeof body !== "object" || Array.isArray(body)) return audit;
    audit.events_received = metaAuditInteger(body.events_received, 1000);
    if (body.error && typeof body.error === "object") {
      audit.error_code = metaAuditInteger(body.error.code);
      audit.error_subcode = metaAuditInteger(body.error.error_subcode);
      audit.outcome = "api_error";
    } else if (res.ok) {
      audit.outcome = audit.events_received === null ? "count_unknown"
        : audit.events_received === sentCount ? "batch_reported" : "count_mismatch";
    }
  } catch (_) { /* resultado indeterminado; não guardar mensagem livre */ }
  finally { if (reader) reader.releaseLock(); }
  return audit;
}

async function recordMetaBatchAudit(env, leadId, metaEvents, audit) {
  if (!Number.isSafeInteger(leadId) || leadId <= 0) return;
  try {
    await env.DB.prepare(`INSERT INTO meta_capi_batches
      (lead_id, sent_count, http_status, events_received, error_code, error_subcode, outcome)
      VALUES (?,?,?,?,?,?,?)`).bind(leadId, metaAuditInteger(metaEvents.length, 1000),
        audit.http_status, audit.events_received, audit.error_code, audit.error_subcode, audit.outcome).run();
    await env.DB.prepare(`DELETE FROM meta_capi_batches WHERE created_at < datetime('now','-30 days')`).run();
  } catch (_) { /* auditoria ausente/falha não bloqueia captura nem fan-out */ }
}

async function sendLeadToMeta(event, env, leadId, ctx) {
  if (!env.META_PIXEL_ID || !env.META_ACCESS_TOKEN) return; // dormindo até ter os secrets

  // Só as classificações elegíveis recebem evento; o payload continua sem dado financeiro.
  const metaEvents = normalizeLeadMetaEvents(event, ctx.partnerMetaEnabled);
  if (!metaEvents.length) {
    await markLeadStatus(env, leadId, "meta_status", "nao_aplicavel");
    return;
  }

  // fbc: cookie do Pixel/edge quando existir; senao sintetiza a partir do fbclid CRU,
  // datado pelo CLIQUE (sessions.created_at), nao pelo momento do lead.
  const fbc = buildFbc({ fbc: event.fbc, fbclid: event.fbclid, clickTs: event.click_ts });
  // O e-mail passou a ser coletado na Simulação para D1/RD. Isso não autoriza ampliar
  // o Advanced Matching da Meta nessa origem: telefone/nome/cookies continuam iguais.
  let matchingEvent = event;
  if (event.source === "parceiros_lp") {
    // Mesmos sinais técnicos do PageView. Os dados de contato ficam no D1/RD.
    matchingEvent = { ...event, name: "", email: "", phone: "", city: "" };
  } else if (event.source === "landing_page") {
    matchingEvent = { ...event, email: "" };
  }
  const userData = await buildUserData(matchingEvent, ctx, fbc);

  const eventTime = Math.floor(Date.now() / 1000);
  const eventSourceUrl = sanitizeMetaSourceUrl(ctx.sourceUrl);

  // Envia cada evento em uma chamada própria. Além de isolar falhas, isso produz um
  // recibo inequívoco por evento no D1 e evita a interface de teste da Meta exibir só
  // o primeiro item de um lote com Lead + LeadQualificado.
  const audits = await Promise.all(metaEvents.map(async (ev) => {
    const payload = {
      data: [{
        event_name: ev.name,
        event_time: eventTime,
        event_id: ev.event_id || event.event_id || undefined,
        event_source_url: eventSourceUrl,
        action_source: "website",
        user_data: userData,
        custom_data: {},
      }],
    };
    if (env.META_TEST_EVENT_CODE) payload.test_event_code = env.META_TEST_EVENT_CODE;

    let audit = { http_status: null, events_received: null, error_code: null, error_subcode: null, outcome: "network_error" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${env.META_PIXEL_ID}/events?access_token=${env.META_ACCESS_TOKEN}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: controller.signal }
      );
      audit = await readMetaAuditResponse(res, 1);
    } catch (e) {
      audit.outcome = "network_error";
    } finally { clearTimeout(timer); }
    await recordMetaBatchAudit(env, leadId, [ev], audit);
    return audit;
  }));

  const accepted = audits.filter((audit) => audit.outcome === "batch_reported").length;
  const status = accepted === metaEvents.length ? "ok"
    : accepted > 0 ? "partial_failure"
      : (audits[0] && audits[0].outcome) || "erro";
  try {
    await env.DB.prepare(`UPDATE leads SET meta_status = ? WHERE id = ?`).bind(status, leadId).run();
  } catch (e) {
    // falha de log não derruba o fan-out
  }
}

async function queueStandardMetaEvent(event, eventName, request, env, context) {
  const allowedMetaEvent = normalizeFunnelMetaEvent(eventName);
  if (!allowedMetaEvent || !context) return;

  const isPartnerPageView = event.type === "page_view" && event.page_name === "parceiros_lp" &&
    new URL(request.url).origin === "https://nova.inspiracred.com.br" &&
    typeof event.url === "string" && event.url.split("?")[0] === "/parceiros/";
  if (isPartnerPageView && (request.headers.get("Sec-GPC") === "1" || request.headers.get("DNT") === "1")) return;

  const eventCookies = parseCookies(request.headers.get("Cookie") || "");
  const eventUA = request.headers.get("User-Agent") || "";
  if (detectBot(eventUA).isBot) return;

  const eventSourceUrl = sanitizeMetaSourceUrl(event.url || request.headers.get("Referer") || "");
  event.event_name = eventName;
  event.external_id = eventCookies._krob_eid || event.session_id || null;
  event.meta_event_name = allowedMetaEvent;
  const evId = await resolveFbIdentity(env, eventCookies, event, eventSourceUrl);
  event.fbp = evId.fbp;
  event.fbc = evId.fbc;
  event.fbclid = evId.fbclid;
  event.click_ts = evId.clickTs;
  const partnerPageViewId = isPartnerPageView ? normalizeLeadSubmissionId(event.event_id) : "";
  context.waitUntil(sendCustomEventToMeta(event, env, {
    partnerPageViewId,
    clientIp: request.headers.get("CF-Connecting-IP") || "",
    userAgent: eventUA,
    sourceUrl: eventSourceUrl,
  }));
}

async function sendCustomEventToMeta(event, env, ctx) {
  const allowedEvent = normalizeFunnelMetaEvent(event.event_name);
  if (!env.META_PIXEL_ID || !env.META_ACCESS_TOKEN || !allowedEvent) return;

  const fbc = buildFbc({ fbc: event.fbc, fbclid: event.fbclid, clickTs: event.click_ts });
  // Eventos de funil usam somente identidade técnica de sessão/click. A PII de
  // contato fica concentrada no evento Lead após o envio válido.
  event.name = "";
  event.email = "";
  event.phone = "";
  event.city = "";
  const userData = await buildUserData(event, ctx, fbc);
  // Mesmo identificador opaco derivado pelo Pixel exclusivo de Parceiros.
  const eventId = ctx.partnerPageViewId
    ? await sha256Hex("parceiros-pageview:" + ctx.partnerPageViewId)
    : normalizeMetaEventId();

  const payload = {
    data: [{
      event_name: allowedEvent,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId,
      event_source_url: sanitizeMetaSourceUrl(ctx.sourceUrl),
      action_source: "website",
      user_data: userData,
      custom_data: {},
    }],
  };
  if (env.META_TEST_EVENT_CODE) payload.test_event_code = env.META_TEST_EVENT_CODE;

  try {
    await fetch(
      `https://graph.facebook.com/v21.0/${env.META_PIXEL_ID}/events?access_token=${env.META_ACCESS_TOKEN}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
    );
  } catch (e) {
    // evento de funil não derruba a coleta nem o lead
  }
}

// O retorno de venda do CRM usa somente o marco comercial final. Valores financeiros,
// faixas e motivos de classificação continuam internos e nunca entram no payload Meta.
function findMetaLeadId(value, depth) {
  if (!value || typeof value !== "object" || (depth || 0) > 6) return "";
  const keys = ["lead_id", "leadid", "leadgen_id", "leadgenid", "facebook_lead_id", "fb_lead_id", "meta_lead_id"];
  const fieldName = value.name || value.nome || value.key || value.slug || value.label;
  const normalizedFieldName = String(fieldName || "").toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (keys.includes(normalizedFieldName)) {
    const fieldValue = value.value ?? value.valor ?? value.content ?? value.conteudo;
    const digits = String(fieldValue == null ? "" : fieldValue).replace(/\D/g, "");
    if (/^\d{15,17}$/.test(digits)) return digits;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = String(key).toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (keys.includes(normalizedKey)) {
      const digits = String(item == null ? "" : item).replace(/\D/g, "");
      if (/^\d{15,17}$/.test(digits)) return digits;
    }
  }
  for (const item of Object.values(value)) {
    if (!item || typeof item !== "object") continue;
    const found = findMetaLeadId(item, (depth || 0) + 1);
    if (found) return found;
  }
  return "";
}

function normalizeCrmLabel(value) {
  return String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().toLowerCase().replace(/\s+/g, " ");
}

const RD_PURCHASE_PIPELINE_ID = "6a8c96abcbaeaf0020f79f42";

// Campos reais da entidade Negociação no RD CRM (Projeto Piloto). A conversão do
// RD Marketing cria o negócio, mas a antiga "combinação de campos" só copiava Valor
// do imóvel e Formulário de Origem. O webhook abaixo completa o negócio diretamente
// pela API do CRM, usando o lead autoritativo salvo no D1.
const RD_DEAL_SYNC_FIELDS = Object.freeze({
  propertyType: "6a8d8f74c6b6ba0022134b4d",       // Tipologia do imóvel (option)
  propertyValue: "667bf1228635d700220ab178",      // Valor do imóvel (text)
  propertyPaid: "6a8d90147e10a60025ff55d8",       // Imóvel quitado? (option)
  documentation: "667bf189c5b6ed0022d683b9",      // Documentação ok? (text)
  formOrigin: "6a6040e77f7d3b1dfaf73a57",         // Formulário de Origem (text)
  utmCampaign: "6a60410bb3c062002464c426",        // UTM Campaign (text)
  utmContent: "6a604133b867c804a2095955",         // UTM Content (text)
  utmMedium: "6a60411e5de92300329f858d",          // UTM Medium (text)
  utmSource: "6a6041507c7cc3001d5b93fd",          // UTM Source (text)
  utmTerm: "6a604164a24ea200300c3e5c",            // UTM Term (text)
});
const RD_DEAL_DEBT_FIELD_LABEL = "Saldo Devedor";
let rdDealDebtFieldCache = null;

function isRdProjectPilot(pipeline, pipelineId) {
  const pipelineName = normalizeCrmLabel(pipeline);
  return pipelineName === "projeto piloto" || String(pipelineId || "") === RD_PURCHASE_PIPELINE_ID;
}

function metaCrmEventName(stage, won, pipeline, pipelineId) {
  const stageName = normalizeCrmLabel(stage);
  const rightPipeline = isRdProjectPilot(pipeline, pipelineId);
  return rightPipeline && stageName === "credito liberado" ? "Purchase" : "";
}

function metaCrmEventTime(value) {
  if (value == null || value === "") return Math.floor(Date.now() / 1000);
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.floor(numeric > 1e12 ? numeric / 1000 : numeric);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(Date.now() / 1000);
}

function rdMetaLeadEvidence(value) {
  if (!value || typeof value !== "object") return false;
  if (findMetaLeadId(value)) return true;

  const metaPattern = /\b(meta|facebook|instagram|fb|ig)\b|meta[\s_-]*ads|lead[\s_-]*ads|n8n[\s_-]*meta[\s_-]*lead[\s_-]*ads/i;
  const sourceValues = [
    value.event_identifier,
    value.conversion_identifier,
    value.utm_source,
    value.source,
    value.deal_source && (value.deal_source.name || value.deal_source.value),
    value.campaign && (value.campaign.name || value.campaign.value),
  ];
  if (sourceValues.some((item) => metaPattern.test(String(item || "")))) return true;

  const customFields = value.deal_custom_fields || value.custom_fields || [];
  return Array.isArray(customFields) && customFields.some((field) => {
    const definition = field && (field.custom_field || field.field || {});
    const label = definition.label || definition.name || field.label || field.name || field.key || "";
    if (!/(origem|source|utm|campanh|evento|event|formul|leadgen|facebook|instagram|meta)/i.test(String(label))) return false;
    const fieldValue = field.value ?? field.valor ?? field.content ?? "";
    return metaPattern.test(Array.isArray(fieldValue) ? fieldValue.join(" ") : String(fieldValue));
  });
}

async function fetchRdDealContact(dealId, env) {
  if (!dealId || !env.RD_CRM_API_TOKEN) return null;
  try {
    const endpoint = `https://crm.rdstation.com/api/v1/deals/${encodeURIComponent(String(dealId))}/contacts?limit=1&token=${encodeURIComponent(env.RD_CRM_API_TOKEN)}`;
    const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const payload = await response.json();
    const contact = Array.isArray(payload.contacts) ? payload.contacts[0] : null;
    if (!contact) return null;
    return {
      email: contact.emails && contact.emails[0] && contact.emails[0].email,
      phone: contact.phones && contact.phones[0] && contact.phones[0].phone,
      leadId: findMetaLeadId(contact),
    };
  } catch (e) {
    return null;
  }
}

function normalizeRdDealPropertyType(value) {
  const normalized = normalizeCrmLabel(value);
  const values = {
    residencial: "Residencial",
    comercial: "Comercial",
    industrial: "Industrial",
    rural: "Rural",
    "imovel rural": "Rural",
    casa: "Casa",
    apartamento: "Apartamento",
    terreno: "Terreno",
    outro: "Outro",
  };
  return values[normalized] || (value ? String(value).trim() : "");
}

function normalizeRdDealYesNo(value, fallback) {
  const normalized = normalizeCrmLabel(value || fallback);
  if (["sim", "quitado", "quitada"].includes(normalized)) return "Sim";
  if (["nao", "financiado", "financiada"].includes(normalized)) return "Não";
  return value ? String(value).trim() : "";
}

function rdDealFormOrigin(source) {
  return ({
    landing_page: "Simulação",
    home_equity_lp: "Home Equity",
    home_equity_form: "Typeform",
    home_institucional: "Site Institucional",
    contador_aquisicao_lp: "Contadores — Aquisição",
  })[String(source || "")] || "";
}

function rdDealUtmValues(lead) {
  const text = (value) => value == null ? "" : String(value).trim();
  return {
    [RD_DEAL_SYNC_FIELDS.utmCampaign]: text(lead.utm_campaign),
    [RD_DEAL_SYNC_FIELDS.utmContent]: text(lead.utm_content),
    [RD_DEAL_SYNC_FIELDS.utmMedium]: text(lead.utm_medium),
    [RD_DEAL_SYNC_FIELDS.utmSource]: text(lead.utm_source),
    [RD_DEAL_SYNC_FIELDS.utmTerm]: text(lead.utm_term),
  };
}

function rdDealValuesFromLead(lead) {
  if (!lead) return {};
  const value = (input) => input == null ? "" : String(input).trim();
  const propertyValue = Number(lead.property_value);
  const paid = normalizeRdDealYesNo(lead.imovel_quitado, lead.situacao_imovel);
  const documentation = value(lead.possui_matricula || lead.documentacao_ok);
  return {
    [RD_DEAL_SYNC_FIELDS.propertyType]: normalizeRdDealPropertyType(lead.property_type),
    [RD_DEAL_SYNC_FIELDS.propertyValue]: Number.isFinite(propertyValue) && propertyValue > 0 ? String(propertyValue) : "",
    [RD_DEAL_SYNC_FIELDS.propertyPaid]: paid,
    [RD_DEAL_SYNC_FIELDS.documentation]: documentation,
    [RD_DEAL_SYNC_FIELDS.formOrigin]: rdDealFormOrigin(lead.source),
    ...rdDealUtmValues(lead),
  };
}

function rdDealCustomFieldsFromResponse(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.custom_fields)) return body.custom_fields;
  if (body && body.data) return rdDealCustomFieldsFromResponse(body.data);
  return [];
}

async function ensureRdDealDebtFieldVisible(field, env) {
  if (field && field.visible !== false) return { ok: true, field };
  if (!field || !field.id) return { ok: false, status: "debt_field_id_missing" };
  try {
    const endpoint = `https://crm.rdstation.com/api/v1/custom_fields/${encodeURIComponent(field.id)}?token=${encodeURIComponent(env.RD_CRM_API_TOKEN)}`;
    const response = await fetch(endpoint, {
      method: "PUT",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        custom_field: {
          label: RD_DEAL_DEBT_FIELD_LABEL,
          type: "text",
          for: "deal",
          required: false,
          unique: false,
          visible: true,
        },
      }),
    });
    if (!response.ok) return { ok: false, status: `debt_field_visibility_http_${response.status}` };
    const payload = await response.json();
    const updated = payload && (payload.custom_field || payload);
    return updated && updated.id
      ? { ok: true, field: updated }
      : { ok: false, status: "debt_field_visibility_unverified" };
  } catch (e) {
    return { ok: false, status: "debt_field_visibility_network_error" };
  }
}

async function resolveOrCreateRdDealDebtField(env) {
  const now = Date.now();
  if (rdDealDebtFieldCache && rdDealDebtFieldCache.expiresAt > now) {
    return { ok: true, field: rdDealDebtFieldCache.field };
  }
  const token = encodeURIComponent(env.RD_CRM_API_TOKEN);
  const listEndpoint = `https://crm.rdstation.com/api/v1/custom_fields?for=deal&token=${token}`;
  const exactMatches = (items) => items.filter((field) =>
    normalizeCrmLabel(field && (field.label || field.name)) === normalizeCrmLabel(RD_DEAL_DEBT_FIELD_LABEL)
  );
  const cache = (field) => {
    rdDealDebtFieldCache = { field, expiresAt: now + 5 * 60 * 1000 };
    return { ok: true, field };
  };

  try {
    const listedResponse = await fetch(listEndpoint, { headers: { Accept: "application/json" } });
    if (!listedResponse.ok) return { ok: false, status: `debt_fields_http_${listedResponse.status}` };
    const listed = rdDealCustomFieldsFromResponse(await listedResponse.json());
    const matches = exactMatches(listed);
    if (matches.length > 1) return { ok: false, status: "debt_field_ambiguous" };
    if (matches.length === 1 && matches[0].id) {
      const visible = await ensureRdDealDebtFieldVisible(matches[0], env);
      return visible.ok ? cache(visible.field) : visible;
    }

    const createEndpoint = `https://crm.rdstation.com/api/v1/custom_fields?token=${token}`;
    const createdResponse = await fetch(createEndpoint, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        custom_field: {
          label: RD_DEAL_DEBT_FIELD_LABEL,
          type: "text",
          for: "deal",
          required: false,
          unique: false,
          visible: true,
        },
      }),
    });
    if (createdResponse.ok) {
      const payload = await createdResponse.json();
      const created = payload && (payload.custom_field || payload);
      if (created && created.id) return cache(created);
      return { ok: false, status: "debt_field_create_unverified" };
    }

    // Corrida entre webhooks: relista uma vez e só aceita um campo de nome exato.
    const relistedResponse = await fetch(listEndpoint, { headers: { Accept: "application/json" } });
    if (!relistedResponse.ok) return { ok: false, status: `debt_field_create_http_${createdResponse.status}` };
    const relistedMatches = exactMatches(rdDealCustomFieldsFromResponse(await relistedResponse.json()));
    if (relistedMatches.length !== 1 || !relistedMatches[0].id) {
      return { ok: false, status: `debt_field_create_http_${createdResponse.status}` };
    }
    const visible = await ensureRdDealDebtFieldVisible(relistedMatches[0], env);
    return visible.ok ? cache(visible.field) : visible;
  } catch (e) {
    return { ok: false, status: "debt_field_network_error" };
  }
}

async function ensureRdDealOptionValue(fieldId, optionValue, env) {
  if (!fieldId || !optionValue || !env.RD_CRM_API_TOKEN) return { ok: true, status: "not_needed" };
  const token = encodeURIComponent(env.RD_CRM_API_TOKEN);
  const endpoint = `https://crm.rdstation.com/api/v1/custom_fields/${encodeURIComponent(fieldId)}?token=${token}`;
  try {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
    if (!response.ok) return { ok: false, status: `field_get_http_${response.status}` };
    const field = await response.json();
    const options = Array.isArray(field.opts) ? field.opts.map(String) : [];
    if (options.includes(optionValue) || field.allow_new === true) return { ok: true, status: "ready" };
    const update = await fetch(endpoint, {
      method: "PUT",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        custom_field: {
          label: field.label || "Tipologia do imóvel",
          type: field.type || "option",
          for: field.for || "deal",
          unique: !!field.unique,
          required: !!field.required,
          visible: field.visible !== false,
          allow_new: true,
          options: options.concat([optionValue]),
          order: Number.isFinite(Number(field.order)) ? Number(field.order) : 0,
        },
      }),
    });
    return update.ok
      ? { ok: true, status: "option_enabled" }
      : { ok: false, status: `field_put_http_${update.status}` };
  } catch (e) {
    return { ok: false, status: "field_network_error" };
  }
}

async function syncLeadToRdDeal(dealId, lead, document, env) {
  if (!dealId || !lead) return { ok: true, status: "no_matched_lead" };
  if (!env.RD_CRM_API_TOKEN) return { ok: false, status: "missing_crm_token" };

  const desired = rdDealValuesFromLead(lead);
  const debtValue = lead.saldo_devedor == null ? "" : String(lead.saldo_devedor).trim();
  if (debtValue) {
    const debtField = await resolveOrCreateRdDealDebtField(env);
    if (!debtField.ok) return { ok: false, status: debtField.status, changed: 0 };
    desired[String(debtField.field.id)] = debtValue;
  }
  const current = new Map(rdCustomFieldEntries(document).map((entry) => [entry.id, entry.value]));
  const changes = Object.entries(desired)
    .filter(([, fieldValue]) => fieldValue !== "")
    .filter(([fieldId, fieldValue]) => String(current.get(fieldId) || "") !== String(fieldValue))
    .map(([custom_field_id, fieldValue]) => ({ custom_field_id, value: fieldValue }));
  const creditValue = Number(lead.credit_value);
  const currentAmount = Number(document && (document.amount_unique || document.amount_total) || 0);
  const amountChanged = Number.isFinite(creditValue) && creditValue > 0 && currentAmount !== creditValue;
  if (!changes.length && !amountChanged) return { ok: true, status: "already_synced", changed: 0 };

  const propertyType = desired[RD_DEAL_SYNC_FIELDS.propertyType];
  if (changes.some((item) => item.custom_field_id === RD_DEAL_SYNC_FIELDS.propertyType)) {
    const option = await ensureRdDealOptionValue(RD_DEAL_SYNC_FIELDS.propertyType, propertyType, env);
    if (!option.ok) return { ok: false, status: option.status, changed: 0 };
  }

  const deal = {};
  if (changes.length) deal.deal_custom_fields = changes;
  if (amountChanged) deal.amount_unique = creditValue;
  try {
    const endpoint = `https://crm.rdstation.com/api/v1/deals/${encodeURIComponent(String(dealId))}?token=${encodeURIComponent(env.RD_CRM_API_TOKEN)}`;
    const response = await fetch(endpoint, {
      method: "PUT",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ deal }),
    });
    return response.ok
      ? { ok: true, status: "synced", changed: changes.length + (amountChanged ? 1 : 0) }
      : { ok: false, status: `deal_put_http_${response.status}`, changed: 0 };
  } catch (e) {
    return { ok: false, status: "deal_network_error", changed: 0 };
  }
}

function normalizeMetaPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith("55")) digits = "55" + digits;
  return digits;
}

function validMetaCrmCookie(value) {
  return /^fb\.\d+\.\d+\.[^.\s]+(?:\.[^.\s]+)?$/.test(String(value || "")) ? String(value) : "";
}

async function findRdMatchedLead(email, phone, env) {
  if (!env.DB) return null;
  const select = `SELECT l.id, l.name, l.email, l.phone, l.session_id, l.krob_sid,
      l.fbp, l.fbc, l.fbclid, l.meta_status, l.lead_kind, l.source,
      l.property_type, l.property_value, l.credit_value, l.imovel_quitado,
      l.documentacao_ok, l.situacao_imovel, l.possui_matricula, l.saldo_devedor,
      l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term,
      s.external_id, s.fbp session_fbp, s.fbc session_fbc, s.fbclid session_fbclid,
      s.created_at click_ts, s.ip_address, s.user_agent
    FROM leads l LEFT JOIN sessions s ON s.session_id=COALESCE(l.krob_sid,l.session_id)`;
  try {
    if (email) {
      const row = await env.DB.prepare(`${select} WHERE lower(l.email)=lower(?) ORDER BY l.created_at DESC LIMIT 1`)
        .bind(String(email).trim()).first();
      if (row) return row;
    }
    const digits = normalizeMetaPhone(phone).slice(-8);
    if (digits.length >= 8) {
      const row = await env.DB.prepare(`${select} WHERE replace(replace(replace(replace(replace(l.phone,'(',''),')',''),'-',''),' ',''),'+','') LIKE ? ORDER BY l.created_at DESC LIMIT 1`)
        .bind("%" + digits).first();
      if (row) return row;
    }
  } catch (e) {
    // Ambientes antigos podem ainda não ter sessions/krob_sid. Mantém o casamento
    // básico por e-mail sem impedir o registro do webhook.
    try {
      if (email) return await env.DB.prepare(`SELECT * FROM leads WHERE lower(email)=lower(?) ORDER BY created_at DESC LIMIT 1`)
        .bind(String(email).trim()).first();
    } catch (_) { /* best-effort */ }
  }
  return null;
}

async function sendCrmStageToMeta(event, env) {
  if (event.eventName !== "Purchase") return { ok: true, status: "not_purchase_stage" };
  if (!env.META_PIXEL_ID || !env.META_ACCESS_TOKEN) return { ok: false, status: "missing_meta_config" };

  const leadId = findMetaLeadId({ lead_id: event.leadId });
  const emailHash = await sha256Hex(event.email);
  const phoneHash = await sha256Hex(normalizeMetaPhone(event.phone));
  const externalHash = await sha256Hex(event.externalId || event.sessionId);
  const fbp = validMetaCrmCookie(event.fbp);
  const fbc = validMetaCrmCookie(event.fbc);
  if (!leadId && !emailHash && !phoneHash && !externalHash && !fbp && !fbc) {
    return { ok: true, status: "no_match_key" };
  }

  const userData = {};
  if (leadId) userData.lead_id = leadId;
  if (emailHash) userData.em = [emailHash];
  if (phoneHash) userData.ph = [phoneHash];
  if (externalHash) userData.external_id = [externalHash];
  if (fbp) userData.fbp = fbp;
  if (fbc) userData.fbc = fbc;

  const payload = {
    data: [{
      event_name: "Purchase",
      event_time: event.eventTime || Math.floor(Date.now() / 1000),
      event_id: event.eventId,
      action_source: "system_generated",
      user_data: userData,
      custom_data: {},
    }],
  };
  if (env.META_TEST_EVENT_CODE) payload.test_event_code = env.META_TEST_EVENT_CODE;

  try {
    const response = await fetch(
      `https://graph.facebook.com/v21.0/${env.META_PIXEL_ID}/events?access_token=${env.META_ACCESS_TOKEN}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
    );
    let result = {};
    try { result = await response.json(); } catch (_) { /* resposta sem JSON */ }
    const accepted = response.ok && Number(result.events_received) === 1 && !result.error;
    return accepted
      ? { ok: true, status: "ok" }
      : { ok: false, status: response.ok ? "invalid_response" : `meta_http_${response.status}` };
  } catch (e) {
    return { ok: false, status: "network_error" };
  }
}

/* ---- MÉTRICAS ---- */
/* `src` = filtro GLOBAL de origem (utm_source), aplicado no dashboard inteiro. O padrão
 * do painel é `meta_ads` porque é onde o cliente investe; dá pra trocar pra "todas".
 * ⚠️ Só vale pro que tem origem gravada: LEADS e SESSÕES. page_views/clicks/events são
 * chaveados pelo id de sessão do navegador (ic_sid) e não guardam UTM — por isso as
 * métricas de tráfego não filtram, e o dashboard avisa isso na tela em vez de mentir.
 */
function params(url) {
  const p = new URL(url).searchParams;
  const today = new Date().toISOString().slice(0, 10);
  const past = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const pageRaw = p.get("page");
  const srcRaw = p.get("src");
  // `src` aceita VÁRIAS origens separadas por vírgula (o seletor do cabeçalho virou
  // multi-seleção — ex.: "meta_ads,ig,fb"). Sempre devolve ARRAY ou null (= todas).
  const srcList = srcRaw && srcRaw !== "all"
    ? srcRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  // `page` segue a mesma ideia: aceita várias páginas separadas por vírgula.
  const pageList = pageRaw && pageRaw !== "all"
    ? pageRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    start: p.get("start") || past,
    end: p.get("end") || today,
    page: pageList.length ? pageList : null,
    src: srcList.length ? srcList : null,
  };
}
// trecho de SQL + binds para o filtro de origem sobre a tabela `leads`
const SRC_EXPR = "COALESCE(NULLIF(utm_source,''),'direto')";
/* Monta a condição do filtro de origem SEM o "AND" na frente (quem chama encaixa).
   Uma origem vira "= ?", várias viram "IN (?,?,…)" — os binds são o próprio array.
   Recebe a expressão porque cada tabela guarda a origem de um jeito (leads/sessions
   têm coluna utm_source; events guarda dentro do JSON `properties`). */
function inCond(expr, list) {
  if (!list || !list.length) return "";
  return list.length === 1 ? `${expr} = ?` : `${expr} IN (${list.map(() => "?").join(",")})`;
}

const META_GRAPH_VERSION = "v21.0";
function metaAdsToken(env) {
  return env.META_SYSTEM_USER_TOKEN || env.META_ADS_ACCESS_TOKEN || env.META_ACCESS_TOKEN || "";
}
function metaAdAccount(env) {
  const raw = env.META_AD_ACCOUNT_ID || env.META_ADS_ACCOUNT_ID || "";
  const id = String(raw).replace(/^act_/i, "").replace(/\D/g, "");
  return id ? `act_${id}` : "";
}
function nnum(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? n : 0;
}
function actionCount(actions, matcher) {
  if (!Array.isArray(actions)) return 0;
  return actions.reduce((sum, a) => {
    const type = String(a.action_type || "");
    return matcher(type) ? sum + nnum(a.value) : sum;
  }, 0);
}
function actionMax(actions, matcher) {
  if (!Array.isArray(actions)) return 0;
  return actions.reduce((max, a) => {
    const type = String(a.action_type || "");
    return matcher(type) ? Math.max(max, nnum(a.value)) : max;
  }, 0);
}
function metaResultLeads(actions) {
  return actionMax(actions, (t) => /(^|[._])lead($|[._:])|lead_grouped|pixel_lead|complete_registration/i.test(t));
}
async function fetchMetaAdInsights(env, start, end) {
  const token = metaAdsToken(env);
  const account = metaAdAccount(env);
  if (!token || !account) {
    return {
      enabled: false,
      ok: false,
      account: account || null,
      rows: [],
      error: !token ? "META_SYSTEM_USER_TOKEN nao configurado" : "META_AD_ACCOUNT_ID nao configurado",
    };
  }

  const fields = [
    "campaign_id", "campaign_name",
    "adset_id", "adset_name",
    "ad_id", "ad_name",
    "spend", "impressions", "reach", "clicks", "inline_link_clicks",
    "ctr", "cpc", "cpm", "actions",
  ].join(",");
  const params = new URLSearchParams({
    access_token: token,
    level: "ad",
    fields,
    limit: "5000",
    time_range: JSON.stringify({ since: start, until: end }),
  });

  const rows = [];
  let url = `https://graph.facebook.com/${env.META_GRAPH_VERSION || META_GRAPH_VERSION}/${account}/insights?${params.toString()}`;
  let pages = 0;
  try {
    while (url && pages < 6) {
      pages++;
      const res = await fetch(url);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          enabled: true,
          ok: false,
          account,
          rows,
          status: res.status,
          error: (body.error && (body.error.message || body.error.code)) || `Meta HTTP ${res.status}`,
        };
      }
      (body.data || []).forEach((r) => {
        const spend = nnum(r.spend), impressions = nnum(r.impressions);
        const clicks = nnum(r.clicks), linkClicks = nnum(r.inline_link_clicks);
        rows.push({
          campaign_id: r.campaign_id || "",
          campaign_name: r.campaign_name || "(sem campanha)",
          adset_id: r.adset_id || "",
          adset_name: r.adset_name || "(sem conjunto)",
          ad_id: r.ad_id || "",
          ad_name: r.ad_name || "(sem criativo)",
          spend,
          impressions,
          reach: nnum(r.reach),
          clicks,
          link_clicks: linkClicks,
          ctr: nnum(r.ctr),
          cpc: nnum(r.cpc),
          cpm: nnum(r.cpm),
          meta_leads: metaResultLeads(r.actions),
        });
      });
      url = body.paging && body.paging.next ? body.paging.next : "";
    }
  } catch (e) {
    return { enabled: true, ok: false, account, rows, error: String(e && e.message ? e.message : e) };
  }

  const totals = rows.reduce((a, r) => {
    a.spend += r.spend;
    a.impressions += r.impressions;
    a.reach += r.reach;
    a.clicks += r.clicks;
    a.link_clicks += r.link_clicks;
    a.meta_leads += r.meta_leads;
    return a;
  }, { spend: 0, impressions: 0, reach: 0, clicks: 0, link_clicks: 0, meta_leads: 0 });
  totals.ctr = totals.impressions ? +((totals.clicks / totals.impressions) * 100).toFixed(2) : 0;
  totals.cpc = totals.clicks ? +(totals.spend / totals.clicks).toFixed(2) : 0;
  totals.cpl_meta = totals.meta_leads ? +(totals.spend / totals.meta_leads).toFixed(2) : 0;

  return { enabled: true, ok: true, account, rows, totals, pages };
}

/* Atribuição estável do Meta
 *
 * Nomes de campanha/conjunto/anúncio são rótulos editáveis. Os IDs são a chave
 * permanente. Esta camada traduz os IDs gravados no site para os nomes atuais
 * devolvidos pela Ads API e mantém aliases apenas para o histórico anterior aos IDs.
 */
const LEGACY_META_CAMPAIGN_ALIASES = [
  { raw_name: "[Leads_LP]_03/09", canonical_name: "[Leads_LP]_04/09", campaign_id: "" },
];

function decodeAttributionLabel(value) {
  let out = String(value == null ? "" : value).trim();
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(out); i++) {
    try {
      const decoded = decodeURIComponent(out);
      if (decoded === out) break;
      out = decoded;
    } catch (e) { break; }
  }
  return out;
}

async function loadMetaCampaignAliases(env) {
  const merged = new Map(LEGACY_META_CAMPAIGN_ALIASES.map((a) => [decodeAttributionLabel(a.raw_name), { ...a }]));
  try {
    const result = await env.DB.prepare(
      `SELECT raw_name, canonical_name, COALESCE(campaign_id,'') campaign_id FROM meta_campaign_aliases`
    ).all();
    for (const a of (result.results || [])) {
      const raw = decodeAttributionLabel(a.raw_name);
      if (raw) merged.set(raw, {
        raw_name: raw,
        canonical_name: decodeAttributionLabel(a.canonical_name) || raw,
        campaign_id: String(a.campaign_id || ""),
      });
    }
  } catch (e) { /* migration ainda não aplicada: mantém os aliases legados do código */ }
  return [...merged.values()];
}

function metaAttributionMaps(metaRows) {
  const maps = {
    campaignById: new Map(), campaignByName: new Map(),
    adsetById: new Map(), adsetByName: new Map(),
    adById: new Map(), adByName: new Map(),
    adsetsByCampaignId: new Map(), uniqueAdsetByCampaignId: new Map(),
  };
  for (const item of (metaRows || [])) {
    const campaignId = String(item.campaign_id || "");
    const campaignName = decodeAttributionLabel(item.campaign_name);
    const adsetId = String(item.adset_id || "");
    const adsetName = decodeAttributionLabel(item.adset_name);
    const adId = String(item.ad_id || "");
    const adName = decodeAttributionLabel(item.ad_name);
    if (campaignId) maps.campaignById.set(campaignId, item);
    if (campaignName) maps.campaignByName.set(campaignName, item);
    if (adsetId) maps.adsetById.set(adsetId, item);
    if (adsetName) maps.adsetByName.set(`${campaignId}\u0000${adsetName}`, item);
    if (campaignId && adsetId) {
      if (!maps.adsetsByCampaignId.has(campaignId)) maps.adsetsByCampaignId.set(campaignId, new Map());
      maps.adsetsByCampaignId.get(campaignId).set(adsetId, item);
    }
    if (adId) maps.adById.set(adId, item);
    if (adName) maps.adByName.set(`${adsetId}\u0000${adName}`, item);
  }
  for (const [campaignId, adsets] of maps.adsetsByCampaignId) {
    if (adsets.size === 1) maps.uniqueAdsetByCampaignId.set(campaignId, adsets.values().next().value);
  }
  return maps;
}

function reconcileAttributionRows(rows, metaRows, aliases) {
  const maps = metaAttributionMaps(metaRows);
  const aliasByRaw = new Map((aliases || []).map((a) => [decodeAttributionLabel(a.raw_name), a]));
  return (rows || []).map((input) => {
    const row = { ...input };
    row.camp = decodeAttributionLabel(row.camp) || "(sem campanha)";
    row.med = decodeAttributionLabel(row.med) || row.med;
    row.cont = decodeAttributionLabel(row.cont) || row.cont;
    row.meta_campaign_id = String(row.meta_campaign_id || "");
    row.meta_adset_id = String(row.meta_adset_id || "");
    row.meta_ad_id = String(row.meta_ad_id || "");

    const alias = aliasByRaw.get(row.camp);
    const canonicalName = decodeAttributionLabel(alias && alias.canonical_name) || row.camp;
    const aliasCampaignId = String((alias && alias.campaign_id) || "");
    const campaign = maps.campaignById.get(row.meta_campaign_id)
      || maps.campaignById.get(aliasCampaignId)
      || maps.campaignByName.get(canonicalName);
    if (campaign) {
      row.meta_campaign_id = String(campaign.campaign_id || row.meta_campaign_id || aliasCampaignId);
      row.camp = decodeAttributionLabel(campaign.campaign_name) || canonicalName;
    } else {
      if (!row.meta_campaign_id && aliasCampaignId) row.meta_campaign_id = aliasCampaignId;
      row.camp = canonicalName;
    }

    const adset = maps.adsetById.get(row.meta_adset_id)
      || maps.adsetByName.get(`${row.meta_campaign_id}\u0000${row.med || ""}`)
      // Histórico antigo usava utm_medium=paid_social em vez do nome do conjunto.
      // Se a campanha possui UM único conjunto na Meta, a correspondência é
      // inequívoca e podemos reunir as duas linhas sem inventar atribuição.
      || (!row.meta_adset_id && maps.uniqueAdsetByCampaignId.get(row.meta_campaign_id));
    if (adset) {
      row.meta_adset_id = String(adset.adset_id || row.meta_adset_id);
      row.med = decodeAttributionLabel(adset.adset_name) || row.med;
    }
    const ad = maps.adById.get(row.meta_ad_id)
      || maps.adByName.get(`${row.meta_adset_id}\u0000${row.cont || ""}`);
    if (ad) {
      row.meta_ad_id = String(ad.ad_id || row.meta_ad_id);
      row.cont = decodeAttributionLabel(ad.ad_name) || row.cont;
    }
    return row;
  });
}
async function handleOverview(request, env) {
  const { start, end, page, src } = params(request.url);
  const pv = page ? ` AND ${inCond("page_name", page)}` : "";   // filtro por página (page_views/clicks/forms/events)
  // leads: filtra por página (coluna source) E por origem (utm_source), quando pedido
  const sc = (page ? ` AND ${inCond("source", page)}` : "") + (src ? ` AND ${inCond(SRC_EXPR, src)}` : "");
  const bp = [start, end].concat(page || []);
  const bs = [start, end].concat(page || []).concat(src || []);

  const one = async (sql, b) => (await env.DB.prepare(sql).bind(...b).first()) || {};
  const many = async (sql, b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];

  const [visitors, simStart, simComplete, leadsN, pages, forms, clicks, sources, daily, eventRows, leadKindRows] = await Promise.all([
    one(`SELECT COUNT(DISTINCT session_id) n FROM page_views WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${pv}`, bp),
    one(`SELECT COUNT(DISTINCT session_id) n FROM events WHERE event_name='simulation_start' AND created_at >= ? AND created_at < datetime(?,'+1 day')${pv}`, bp),
    one(`SELECT COUNT(DISTINCT session_id) n FROM events WHERE event_name='simulation_complete' AND created_at >= ? AND created_at < datetime(?,'+1 day')${pv}`, bp),
    one(`SELECT COUNT(*) n FROM leads WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc}`, bs),
    many(`SELECT page_name, COUNT(*) views, COUNT(DISTINCT session_id) uniques FROM page_views WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${pv} GROUP BY page_name ORDER BY views DESC`, bp),
    many(`SELECT page_name, COUNT(*) n FROM form_submissions WHERE success=1 AND created_at >= ? AND created_at < datetime(?,'+1 day')${pv} GROUP BY page_name`, bp),
    many(`SELECT page_name, element_id, element_text, COUNT(*) clicks FROM clicks WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${pv} GROUP BY page_name, element_id, element_text ORDER BY clicks DESC`, bp),
    many(`SELECT COALESCE(NULLIF(utm_source,''),'direto') source, COUNT(*) n FROM leads WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc} GROUP BY source ORDER BY n DESC`, bs),
    many(`
      SELECT d, SUM(v) v, SUM(l) l FROM (
        SELECT DATE(created_at) d, COUNT(DISTINCT session_id) v, 0 l
        FROM page_views WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${pv} GROUP BY d
        UNION ALL
        SELECT DATE(created_at) d, 0 v, COUNT(*) l
        FROM leads WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc} GROUP BY d
      ) GROUP BY d ORDER BY d
    `, bp.concat(bs)),
    many(`SELECT event_type, event_name, COUNT(*) n, COUNT(DISTINCT session_id) sessions FROM events WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${pv} GROUP BY event_type, event_name ORDER BY n DESC`, bp),
    many(`SELECT COALESCE(NULLIF(lead_kind,''),'sem_classificacao') kind, COUNT(*) n, SUM(CASE WHEN rd_status='ok' THEN 1 ELSE 0 END) rd_ok, SUM(CASE WHEN meta_status='ok' THEN 1 ELSE 0 END) meta_ok, SUM(CASE WHEN meta_status='nao_enviado' THEN 1 ELSE 0 END) meta_skip, SUM(COALESCE(credit_value,0)) credit FROM leads WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc} GROUP BY kind ORDER BY n DESC`, bs),
  ]);

  const formsByPage = {};
  forms.forEach((f) => { formsByPage[f.page_name] = f.n; });
  const pagesOut = pages.map((p) => ({ page_name: p.page_name, views: p.views, uniques: p.uniques, forms: formsByPage[p.page_name] || 0 }));

  // Com filtro de origem ligado, a VISITA passa a sair da tabela `sessions` (é a única
  // que grava utm_source por acesso). As etapas do meio do funil (simulação iniciada/
  // concluída) vivem em `events`, que não tem origem — então viram null e a tela mostra
  // o funil curto (visita → lead) em vez de misturar número filtrado com não filtrado.
  let v = visitors.n || 0, ss = simStart.n || 0, scv = simComplete.n || 0;
  const ld = leadsN.n || 0;
  let dailyOut = daily, eventsSrcSince = null;
  if (src) {
    // "Simulação iniciada" filtrada por origem: o carimbo `utm_source` gravado dentro
    // de events.properties (ver assets/js/track.js). Só existe a partir do deploy que
    // ligou o carimbo — por isso devolvemos a data do primeiro evento carimbado, pra a
    // tela avisar em vez de mostrar zero como se fosse queda real.
    // "Simulação concluída" continua fora do funil filtrado (a etapa do meio ficaria
    // sempre menor que a verdade no histórico e confunde mais do que ajuda).
    scv = null;
    try {
      const EVSRC = `COALESCE(NULLIF(json_extract(properties,'$.utm_source'),''),'direto')`;
      const evBinds = [start, end].concat(page || []).concat(src);
      const r = await env.DB.prepare(
        `SELECT COUNT(DISTINCT session_id) n FROM events
         WHERE event_name='simulation_start' AND created_at >= ? AND created_at < datetime(?,'+1 day')${pv} AND ${inCond(EVSRC, src)}`
      ).bind(...evBinds).first();
      ss = (r && r.n) || 0;
      const since = await env.DB.prepare(
        `SELECT MIN(DATE(created_at)) d FROM events WHERE json_extract(properties,'$.utm_source') IS NOT NULL`
      ).first();
      eventsSrcSince = (since && since.d) || null;
    } catch (e) { ss = null; }
    try {
      const sw = `WHERE created_at >= unixepoch(?) AND created_at < unixepoch(?,'+1 day') AND ${inCond(SRC_EXPR, src)}`;
      const sb = [start, end].concat(src);
      const sv = await env.DB.prepare(`SELECT COUNT(*) n FROM sessions ${sw}`).bind(...sb).first();
      v = (sv && sv.n) || 0;
      const sd = (await env.DB.prepare(
        `SELECT DATE(created_at,'unixepoch') d, COUNT(*) n FROM sessions ${sw} GROUP BY d ORDER BY d`
      ).bind(...sb).all()).results || [];
      const leadsByDay = {};
      daily.forEach((r) => { leadsByDay[r.d] = r.l || 0; });
      const dias = {};
      sd.forEach((r) => { dias[r.d] = { d: r.d, v: r.n || 0, l: leadsByDay[r.d] || 0 }; });
      Object.keys(leadsByDay).forEach((d) => { if (!dias[d]) dias[d] = { d, v: 0, l: leadsByDay[d] }; });
      dailyOut = Object.keys(dias).sort().map((d) => dias[d]);
    } catch (e) { /* sessions ausente: mantém o que veio de page_views */ }
  }
  const pct = (a, base) => (base && a != null ? +((a / base) * 100).toFixed(1) : 0);

  return json({
    range: { start, end }, page: page || "all", src: src || "all",
    visits_from_sessions: !!src, events_src_since: eventsSrcSince,
    totals: { visitors: v, sim_start: ss, sim_complete: scv, leads: ld },
    rates: { visitor_to_start: pct(ss, v), start_to_complete: pct(scv, ss), complete_to_lead: pct(ld, scv), visitor_to_lead: pct(ld, v) },
    pages: pagesOut, clicks, sources, daily: dailyOut,
    events_summary: eventRows,
    lead_kind_summary: leadKindRows,
  });
}

async function handleLeads(request, env) {
  const { start, end, page } = params(request.url);   // page já vem como lista (ou null)
  const p = new URL(request.url).searchParams;
  // Teto alto de propósito: a aba Leads precisa mostrar TODO lead do período (com 500,
  // 30 dias de campanha já estouravam e os mais antigos sumiam da tabela sem aviso).
  const limit = Math.min(parseInt(p.get("limit")) || 100, 5000);
  // kind=nao_qualificado agrupa as classificações comerciais fora da régua interna.
  // Todas continuam completas no D1/RD e não geram evento Meta.
  const kind = p.get("kind");
  // Colunas base + qualificadores (migration 0003). Se as colunas novas ainda não
  // existirem no D1, o 1º SELECT falha e caímos no fallback com as colunas antigas —
  // o dashboard nunca quebra por causa de migration pendente.
  const BASE = `id, session_id, name, phone, email, property_type, property_value, credit_value, source, utm_source, utm_medium, utm_campaign, utm_content, utm_term, meta_campaign_id, meta_adset_id, meta_ad_id, rd_status, meta_status, created_at`;
  const QUAL = `, imovel_quitado, documentacao_ok, situacao_imovel, saldo_devedor, possui_imovel, possui_matricula, faixa_credito, city, lead_kind, fbp_source, fbc_source`;
  const conds = [];
  const binds = [start, end];
  conds.push(`created_at >= ? AND created_at < datetime(?,'+1 day')`);
  if (page) { conds.push(inCond("source", page)); binds.push(...page); }
  { const { src } = params(request.url); if (src) { conds.push(inCond(SRC_EXPR, src)); binds.push(...src); } }
  if (kind === "nao_qualificado") conds.push(`lead_kind IN ('baixo_valor','descarte','rural')`);
  else if (kind) { conds.push(`lead_kind = ?`); binds.push(kind); }
  const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : ``;
  const tail = ` ORDER BY created_at DESC LIMIT ?`;
  binds.push(limit);
  async function readLeads(fields) {
    return (await env.DB.prepare(`SELECT ${fields} FROM leads${where}${tail}`)
      .bind(...binds).all()).results || [];
  }

  let rows;
  try {
    rows = await readLeads(BASE + QUAL + ", partner_role");
  } catch (e) {
    try {
      rows = await readLeads(BASE + QUAL);
    } catch (e) {
      // Sem a coluna de classificacao, omitir resultados quando o filtro foi pedido.
      rows = kind ? [] : await readLeads(BASE);
    }
  }

  // A Meta só fornece recibo agregado por lote. Não persistimos IDs individuais nem
  // alegamos aceite por evento: a ficha deriva apenas o estado técnico consolidado.
  rows.forEach((r) => {
    const names = metaEventNamesForLeadKind(r.lead_kind);
    r.meta_events = r.meta_status === "ok"
      ? names.map((name) => ({ name, at: r.created_at }))
      : [];
  });

  return json({ leads: rows, count: rows.length });
}

/* ---- CAMPANHAS (hierarquia igual à do Gerenciador de Anúncios do Meta) ----
 * Os 3 níveis do Meta chegam pelos IDs estáveis + UTMs dos anúncios:
 *   utm_campaign = CAMPANHA · utm_medium = CONJUNTO · utm_content = ANÚNCIO ({{ad.name}}).
 * O servidor resolve os IDs contra os nomes atuais da Ads API. Para o histórico sem
 * IDs, aliases explícitos impedem que uma simples renomeação abra uma linha nova.
 * Devolvemos as combinações CRUAS (uma linha por src/camp/med/cont) e o dashboard
 * agrega no nível que o usuário está olhando — assim a navegação campanha → conjunto
 * → anúncio é instantânea, sem refetch a cada clique.
 *
 * VISITAS vêm da tabela `sessions` (cookie de edge `_krob_sid`, Fase A): é o que
 * permite calcular taxa de conversão por campanha/conjunto/anúncio. Duas ressalvas
 * honestas, devolvidas na resposta pro dashboard avisar em vez de mentir:
 *   - `visits_since`: sessions só existe a partir do deploy da Fase A (22/07/2026);
 *     período anterior a isso tem lead sem visita e a taxa fica inflada.
 *   - `visits_page_scoped: false`: sessão é do SITE, não de uma página — com filtro
 *     de página ligado, os leads filtram mas as visitas não.
 * Gasto/impressões/resultados vêm da Ads API. O painel de público usa o que é nosso:
 * dispositivo, navegador, cidade, faixa de crédito e tipo de imóvel (não inferimos
 * demografia do Meta a partir dos dados do site).
 */
async function handleCampaigns(request, env) {
  const { start, end, page } = params(request.url);
  const sc = page ? ` AND ${inCond("source", page)}` : "";
  const b = [start, end].concat(page || []);
  const many = async (sql) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
  const manyS = async (sql) => (await env.DB.prepare(sql).bind(start, end).all()).results || [];

  const SRC = "COALESCE(NULLIF(utm_source,''),'direto')";
  const CAMP = "COALESCE(NULLIF(utm_campaign,''),'(sem campanha)')";
  const CONT = "COALESCE(NULLIF(utm_content,''),'(sem criativo)')";
  const MED = "COALESCE(NULLIF(utm_medium,''),'(sem conjunto)')";
  const CID = "COALESCE(NULLIF(meta_campaign_id,''),'')";
  const SID = "COALESCE(NULLIF(meta_adset_id,''),'')";
  const AID = "COALESCE(NULLIF(meta_ad_id,''),'')";
  const WHERE = `WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc}`;
  // sessions.created_at é INTEGER (unix seconds) — precisa do 'unixepoch'.
  const SWHERE = `WHERE created_at >= unixepoch(?) AND created_at < unixepoch(?,'+1 day')`;
  const AGG = `COUNT(*) leads,
               SUM(CASE WHEN lead_kind='home_equity_mql' THEN 1 ELSE 0 END) mql,
               SUM(CASE WHEN lead_kind IN ('baixo_valor','descarte','rural') THEN 1 ELSE 0 END) desq,
               SUM(CASE WHEN COALESCE(credit_value,0)>0 THEN 1 ELSE 0 END) credit_n,
               SUM(COALESCE(credit_value,0)) valor`;

  const [rows, totals, daily] = await Promise.all([
    many(`SELECT ${SRC} src, ${CAMP} camp, ${MED} med, ${CONT} cont, ${CID} meta_campaign_id, ${SID} meta_adset_id, ${AID} meta_ad_id, ${AGG} FROM leads ${WHERE} GROUP BY src,camp,med,cont,meta_campaign_id,meta_adset_id,meta_ad_id ORDER BY leads DESC`),
    env.DB.prepare(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN COALESCE(utm_source,'')<>'' THEN 1 ELSE 0 END) com_utm,
              SUM(CASE WHEN lead_kind='home_equity_mql' THEN 1 ELSE 0 END) mql,
              SUM(COALESCE(credit_value,0)) valor
       FROM leads ${WHERE}`
    ).bind(...b).first(),
    many(`SELECT DATE(created_at) d, ${CAMP} camp, ${SRC} src, ${CID} meta_campaign_id, COUNT(*) n FROM leads ${WHERE} GROUP BY d, camp, src, meta_campaign_id ORDER BY d`),
  ]);

  // Visitas/sessões (tabela da Fase A). Se ainda não existir no banco, o dashboard
  // simplesmente não mostra taxa de conversão em vez de quebrar.
  let visits = [], daily_visits = [], visits_since = null;
  try {
    [visits, daily_visits, visits_since] = await Promise.all([
      manyS(`SELECT ${SRC} src, ${CAMP} camp, ${MED} med, ${CONT} cont, ${CID} meta_campaign_id, ${SID} meta_adset_id, ${AID} meta_ad_id, COUNT(*) n FROM sessions ${SWHERE} GROUP BY src,camp,med,cont,meta_campaign_id,meta_adset_id,meta_ad_id`),
      manyS(`SELECT DATE(created_at,'unixepoch') d, ${CAMP} camp, ${SRC} src, ${CID} meta_campaign_id, COUNT(*) n FROM sessions ${SWHERE} GROUP BY d, camp, src, meta_campaign_id ORDER BY d`),
      env.DB.prepare(`SELECT DATE(MIN(created_at),'unixepoch') d FROM sessions`).first().then((r) => (r && r.d) || null),
    ]);
  } catch (e) { /* sessions ainda não criada */ }

  // Público POSSÍVEL (não é demografia do Meta): sai das colunas que já gravamos no
  // lead. `camp` vai junto pra o dashboard filtrar quando você entra numa campanha.
  let audience = [];
  try {
    const dims = [
      ["Dispositivo", "CASE WHEN is_mobile=1 THEN 'Celular' WHEN is_mobile=0 THEN 'Computador' ELSE '(sem dado)' END"],
      ["Navegador", "COALESCE(NULLIF(browser,''),'(sem dado)')"],
      ["Cidade", "COALESCE(NULLIF(city,''),'(não informada)')"],
      ["Faixa de crédito", "COALESCE(NULLIF(faixa_credito,''),'(não informada)')"],
      ["Tipo de imóvel", "COALESCE(NULLIF(property_type,''),'(não informado)')"],
    ];
    const parts = await Promise.all(dims.map(([dim, expr]) =>
      many(`SELECT '${dim}' dim, ${expr} k, ${CAMP} camp, ${SRC} src, ${CID} meta_campaign_id, COUNT(*) n FROM leads ${WHERE} GROUP BY k, camp, src, meta_campaign_id`)
    ));
    audience = parts.flat();
  } catch (e) { /* colunas das migrations 0003/0008 ausentes */ }

  const [meta, aliases] = await Promise.all([
    fetchMetaAdInsights(env, start, end),
    loadMetaCampaignAliases(env),
  ]);
  const rowsOut = reconcileAttributionRows(rows, meta.rows, aliases);
  const dailyOut = reconcileAttributionRows(daily, meta.rows, aliases);
  const visitsOut = reconcileAttributionRows(visits, meta.rows, aliases);
  const dailyVisitsOut = reconcileAttributionRows(daily_visits, meta.rows, aliases);
  const audienceOut = reconcileAttributionRows(audience, meta.rows, aliases);
  const t = totals || {};
  const total = t.total || 0, com_utm = t.com_utm || 0;
  return json({
    range: { start, end }, page: page || "all",
    totals: { total, com_utm, direto: total - com_utm, valor: t.valor || 0, mql: t.mql || 0 },
    rows: rowsOut, daily: dailyOut, visits: visitsOut, daily_visits: dailyVisitsOut, visits_since,
    visits_page_scoped: false,
    audience: audienceOut,
    ads_api: meta.enabled,
    meta_insights_ok: meta.ok,
    meta_account: meta.account,
    meta_error: meta.ok ? null : meta.error,
    meta_status: meta.status || null,
    meta_totals: meta.totals || { spend: 0, impressions: 0, reach: 0, clicks: 0, link_clicks: 0, meta_leads: 0, ctr: 0, cpc: 0, cpl_meta: 0 },
    meta_insights: meta.rows || [],
  });
}
/* ---- MAPA DA PÁGINA (o que alimenta as visões novas do mapa de calor) ----
 * Quatro leituras da MESMA página, todas já existentes no D1:
 *   - profundidade: evento `scroll_depth` (marcos 25/50/75/100, 1x por sessão)
 *   - seções lidas: evento `section_view` (atributo data-section nos HTMLs)
 *   - elementos: tabela `clicks` (o que foi clicado, com texto do elemento)
 *   - etapas: eventos `form_step` / `form_step_choice` do formulário multi-step
 * O denominador de tudo é a quantidade de SESSÕES com page_view na página.
 */
async function handlePageMap(request, env) {
  const p = new URL(request.url).searchParams;
  const pageName = p.get("page");
  if (!pageName) return json({ error: "page obrigatório" }, 400);
  const today = new Date().toISOString().slice(0, 10);
  const past = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const start = p.get("start") || past;
  const end = p.get("end") || today;
  const b = [pageName, start, end];
  const many = async (sql) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
  const RANGE = `page_name=? AND created_at >= ? AND created_at < datetime(?,'+1 day')`;

  const [sess, scroll, sections, elements, steps, choices, leads] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(DISTINCT session_id) n, COUNT(*) views FROM page_views WHERE ${RANGE}`).bind(...b).first(),
    many(`SELECT CAST(json_extract(properties,'$.pct') AS INTEGER) pct, COUNT(DISTINCT session_id) n
          FROM events WHERE event_name='scroll_depth' AND ${RANGE} GROUP BY pct ORDER BY pct`),
    many(`SELECT json_extract(properties,'$.section') k, COUNT(DISTINCT session_id) n
          FROM events WHERE event_name='section_view' AND ${RANGE} GROUP BY k ORDER BY n DESC`),
    many(`SELECT COALESCE(NULLIF(element_text,''), NULLIF(element_id,''), '(sem identificação)') k,
                 COALESCE(NULLIF(element_id,''),'') id, COALESCE(NULLIF(link_type,''),'') tipo,
                 COUNT(*) n, COUNT(DISTINCT session_id) s
          FROM clicks WHERE ${RANGE} GROUP BY k, id, tipo ORDER BY n DESC LIMIT 24`),
    many(`SELECT json_extract(properties,'$.id') k,
                 MIN(CAST(json_extract(properties,'$.step') AS INTEGER)) ord,
                 MAX(json_extract(properties,'$.title')) title,
                 COUNT(DISTINCT session_id) n
          FROM events WHERE event_name='form_step' AND ${RANGE} GROUP BY k ORDER BY ord`),
    many(`SELECT json_extract(properties,'$.id') step_id,
                 COALESCE(json_extract(properties,'$.label'), json_extract(properties,'$.value')) k,
                 COUNT(*) n
          FROM events WHERE event_name='form_step_choice' AND ${RANGE} GROUP BY step_id, k ORDER BY n DESC`),
    // Quem converteu de verdade: lead gravado com origem NESTA página. Fecha o mapa
    // (rolagem/cliques/etapas) com o resultado, que antes só existia na aba geral.
    env.DB.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT session_id) s FROM leads
                    WHERE source=? AND created_at >= ? AND created_at < datetime(?,'+1 day')`).bind(...b).first(),
  ]);

  const s = sess || {};
  return json({
    page: pageName, range: { start, end },
    sessions: s.n || 0, views: s.views || 0,
    scroll, sections, elements, steps, choices,
    leads: { total: (leads && leads.n) || 0, sessions: (leads && leads.s) || 0 },
  });
}

/* ---- SAÚDE DO TRACKING (Fase B) ----
 * Agrega as colunas de diagnóstico da tabela `leads` (migration 0008): quanto do
 * tráfego o cookie de edge resgatou (itp), quantos bots foram barrados, cobertura de
 * PII pro Advanced Matching, distribuição de origem do fbp e de navegador. Se as
 * colunas ainda não existirem (0008 pendente), volta um aviso em vez de quebrar.
 */
async function handleHealth(request, env) {
  const { start, end, page, src } = params(request.url);
  const sc = (page ? ` AND ${inCond("source", page)}` : "") + (src ? ` AND ${inCond(SRC_EXPR, src)}` : "");
  const b = [start, end].concat(page || []).concat(src || []);
  const WHERE = `WHERE created_at >= ? AND created_at < datetime(?,'+1 day')${sc}`;
  const many = async (sql) => (await env.DB.prepare(sql).bind(...b).all()).results || [];

  let totals = {};
  try {
    totals = await env.DB.prepare(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN is_bot=1 THEN 1 ELSE 0 END) bots,
              SUM(CASE WHEN itp_cookie_extended=1 THEN 1 ELSE 0 END) itp_recuperado,
              SUM(CASE WHEN pixel_was_blocked=1 THEN 1 ELSE 0 END) sem_cookie_meta,
              SUM(CASE WHEN has_email=1 THEN 1 ELSE 0 END) com_email,
              SUM(CASE WHEN has_phone=1 THEN 1 ELSE 0 END) com_telefone,
              SUM(CASE WHEN has_name=1 THEN 1 ELSE 0 END) com_nome,
              SUM(CASE WHEN fbclid_source IN ('url','session') THEN 1 ELSE 0 END) com_fbclid,
              SUM(CASE WHEN meta_status='ok' THEN 1 ELSE 0 END) meta_ok,
              SUM(CASE WHEN meta_status='nao_enviado' THEN 1 ELSE 0 END) meta_skip,
              SUM(CASE WHEN meta_status='nao_aplicavel' THEN 1 ELSE 0 END) meta_na,
              SUM(CASE WHEN meta_status='bot_skip' THEN 1 ELSE 0 END) meta_bot
       FROM leads ${WHERE}`
    ).bind(...b).first();
  } catch (e) {
    return json({ range: { start, end }, page: page || "all", pendente: true, error_code: d1FailureCode(e), totals: {}, by_fbp_source: [], by_browser: [], by_bot: [] }, 503, { "Cache-Control": "private, no-store" });
  }

  let by_fbp_source = [], by_browser = [], by_bot = [], partialError = null;
  try {
    by_fbp_source = await many(`SELECT COALESCE(NULLIF(fbp_source,''),'(nulo)') k, COUNT(*) n FROM leads ${WHERE} GROUP BY k ORDER BY n DESC`);
    by_browser = await many(`SELECT COALESCE(NULLIF(browser,''),'(nulo)') k, COUNT(*) n FROM leads ${WHERE} GROUP BY k ORDER BY n DESC`);
    by_bot = await many(`SELECT COALESCE(NULLIF(bot_reason,''),'(humano)') k, COUNT(*) n FROM leads ${WHERE} GROUP BY k ORDER BY n DESC`);
  } catch (e) { partialError = d1FailureCode(e); }

  return json({ range: { start, end }, page: page || "all", pendente: !!partialError, error_code: partialError,
    totals: totals || {}, by_fbp_source, by_browser, by_bot }, partialError ? 503 : 200,
    { "Cache-Control": "private, no-store" });
}

/* ---- WEBHOOK DO RD STATION CRM: venda ganha -> faturamento ----
 * Objetivo final do funil: saber quais leads viraram CLIENTE e quanto faturaram.
 * O RD CRM dispara este webhook quando uma Negociação muda de etapa. A venda é o
 * marco exato Projeto Piloto -> Crédito Liberado; a gente grava tudo em `rd_sales`,
 * casa com o lead original e envia Purchase sem qualquer valor financeiro.
 *
 * Decisões de projeto:
 *  - PÚBLICO (RD não manda Basic Auth) mas com TOKEN na URL, comparado ao secret
 *    `RD_WEBHOOK_TOKEN`. Sem o secret configurado o endpoint responde 503 (não abrimos
 *    uma porta de escrita sem senha no D1). O token vai no `?token=` da URL cadastrada
 *    no RD — nunca no repo (público).
 *  - GUARDA O PAYLOAD CRU (`raw`) sempre. Não conheço de antemão o formato exato que o
 *    RD manda; guardar o JSON inteiro deixa a 1ª venda real nos ensinar o shape e
 *    ajustar o parse depois, sem perder nada. O parse dos campos é BEST-EFFORT.
 *  - Idempotente-ish: se vier `deal_id`, evita duplicar a MESMA etapa do MESMO negócio.
 */
async function handleRdWebhook(request, env, context) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";
  // Opt-in obrigatório para impedir que uma automação genérica do RD ative a CAPI.
  const metaCrmEnabled = url.searchParams.get("meta_crm") === "1";
  if (!env.RD_WEBHOOK_TOKEN) {
    return json({ ok: false, error: "RD_WEBHOOK_TOKEN não configurado no Pages" }, 503);
  }
  if (!safeEqual(token, env.RD_WEBHOOK_TOKEN)) {
    return json({ ok: false, error: "token inválido" }, 401);
  }

  let body = {};
  try { body = await request.json(); } catch (e) {
    try { body = Object.fromEntries((await request.formData()).entries()); } catch (e2) { body = {}; }
  }

  // procura um valor em vários caminhos comuns (o RD pode aninhar em deal/negociacao)
  const dig = (obj, keys) => {
    for (const path of keys) {
      let cur = obj, ok = true;
      for (const seg of path.split(".")) { if (cur && typeof cur === "object" && seg in cur) cur = cur[seg]; else { ok = false; break; } }
      if (ok && cur != null && cur !== "") return cur;
    }
    return null;
  };
  const num = (x) => { if (x == null) return null; const n = Number(String(x).replace(/[^\d.,-]/g, "").replace(/\.(?=\d{3}\b)/g, "").replace(",", ".")); return isFinite(n) ? n : null; };

  const deal = body.document || body.deal || body.negociacao || body;
  const dealId = dig(body, ["document.id", "document._id", "deal.id", "deal._id", "deal_id", "negociacao.id", "id"]);
  const dealName = dig(body, ["document.name", "deal.name", "deal_name", "negociacao.nome", "name"]);
  const stage = dig(body, [
    "document.deal_stage.name", "document.stage.name", "document.stage",
    "deal.stage.name", "deal.deal_stage.name", "deal_stage.name", "deal_stage", "stage", "etapa",
  ]);
  const pipeline = dig(body, [
    "document.deal_pipeline.name", "document.pipeline.name", "document.deal_stage.deal_pipeline.name",
    "deal.deal_pipeline.name", "deal.pipeline.name", "deal.stage.deal_pipeline.name",
    "deal_pipeline.name", "pipeline.name", "funil",
  ]);
  const pipelineId = dig(body, [
    "document.deal_pipeline_id", "document.deal_pipeline.id", "document.deal_pipeline._id",
    "document.deal_stage.deal_pipeline_id", "deal.deal_pipeline_id", "deal.deal_pipeline.id",
    "deal_pipeline_id", "pipeline_id",
  ]);
  const stageId = dig(body, [
    "document.deal_stage_id", "document.deal_stage.id", "document.deal_stage._id",
    "deal.deal_stage_id", "deal.deal_stage.id", "deal_stage_id", "stage_id",
  ]);
  const value = num(dig(body, [
    "document.amount_total", "document.amount_unique", "deal.amount_total", "deal.amount_montly",
    "deal.value", "deal_value", "amount", "valor", "negociacao.valor",
  ]));
  const legacyWon = /ganh|won|vendid|fechad/i.test(String(stage || "") + " " + String(dig(body, ["document.win", "document.status", "deal.win", "win", "status"]) || "")) ? 1 : 0;
  let email = dig(body, ["document.contacts.0.emails.0.email", "deal.contacts.0.emails.0.email", "contact.email", "email", "lead.email", "deal.email"]);
  let phone = dig(body, ["document.contacts.0.phones.0.phone", "deal.contacts.0.phones.0.phone", "contact.phone", "phone", "telefone", "lead.phone"]);
  let metaLeadId = findMetaLeadId(body);
  const metaEventName = metaCrmEventName(stage, legacyWon, pipeline, pipelineId);
  const projectPilotDeal = isRdProjectPilot(pipeline, pipelineId);
  const won = metaEventName === "Purchase" ? 1 : legacyWon;
  const metaEventTime = metaCrmEventTime(dig(body, [
    "event_timestamp", "event_time", "updated_at", "changed_at", "created_at",
    "document.updated_at", "document.changed_at", "document.created_at",
    "deal.updated_at", "deal.changed_at", "deal.created_at",
    "negociacao.updated_at", "negociacao.created_at",
  ]));
  const metaEventId = dealId && metaEventName
    ? `rd:${String(dealId)}:${metaEventName}`
    : (dig(body, ["transaction_uuid", "event_id"]) || undefined);

  // crm_deal_updated dispara várias vezes em sequência para a mesma edição. Repetições
  // da mesma etapa em até 60s são ruído operacional: não repetem consulta de contato,
  // sincronização ou escrita no D1. Purchase com falha continua elegível a retry; só
  // uma Purchase já confirmada (`meta_status='ok'`) é deduplicada sem janela.
  if (dealId) {
    try {
      const duplicateWhere = metaEventName
        ? ` AND meta_status='ok'`
        : ` AND received_at >= datetime('now','-60 seconds')`;
      const dup = await env.DB.prepare(
        `SELECT id FROM rd_sales WHERE deal_id=? AND COALESCE(stage,'')=COALESCE(?,'')${duplicateWhere} LIMIT 1`
      ).bind(String(dealId), stage ? String(stage) : null).first();
      if (dup) return json({ ok: true, dedup: true, meta_crm: { ok: true, status: "duplicate_stage" } });
    } catch (e) { /* tabela pode não existir ainda */ }
  }

  // A notificação do RD normalmente não traz contato. No Projeto Piloto precisamos
  // dele também no Novo Lead para casar com o D1 e completar os campos do negócio.
  if ((metaEventName || projectPilotDeal) && dealId && (!email || !phone)) {
    const contact = await fetchRdDealContact(dealId, env);
    if (contact) {
      email = email || contact.email;
      phone = phone || contact.phone;
      metaLeadId = metaLeadId || contact.leadId;
    }
  }

  const matchedLead = (metaEventName || projectPilotDeal) ? await findRdMatchedLead(email, phone, env) : null;
  const matchedLeadId = matchedLead && matchedLead.id || null;
  const crmSync = !projectPilotDeal
    ? { ok: true, status: "outside_project_pilot", changed: 0 }
    : !matchedLead
      ? { ok: true, status: "no_matched_lead", changed: 0 }
      : await syncLeadToRdDeal(dealId, matchedLead, deal, env);
  const eligibleKind = matchedLead && ["home_equity", "home_equity_mql"].includes(String(matchedLead.lead_kind || ""));
  const metaCrm = !metaCrmEnabled
    ? { ok: false, status: "disabled" }
    : !metaEventName
      ? { ok: true, status: "not_purchase_stage" }
      : !matchedLead
        ? { ok: true, status: "no_matched_lead" }
        : !eligibleKind
          ? { ok: true, status: "ignored_ineligible_lead" }
          : await sendCrmStageToMeta({
            eventName: metaEventName,
            eventTime: metaEventTime,
            eventId: metaEventId,
            leadId: metaLeadId,
            email: matchedLead.email || email,
            phone: matchedLead.phone || phone,
            sessionId: matchedLead.session_id,
            externalId: matchedLead.external_id,
            fbp: matchedLead.fbp || matchedLead.session_fbp,
            fbc: matchedLead.fbc || matchedLead.session_fbc,
          }, env);

  try {
    // tenta casar com um lead nosso: e-mail exato, senão sufixo do telefone (8+ dígitos)
    await env.DB.prepare(
      `INSERT INTO rd_sales (deal_id, deal_name, stage, value, won, contact_email, contact_phone, matched_lead_id, meta_status, raw)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      dealId ? String(dealId) : null, dealName ? String(dealName) : null, stage ? String(stage) : null,
      value, won, email ? String(email) : null, phone ? String(phone) : null, matchedLeadId,
      metaCrm.status || null, JSON.stringify(body).slice(0, 8000)
    ).run();
  } catch (e) {
    // tabela ausente (migration 0009 pendente) ou outro erro: responde 200 assim mesmo
    // pra o RD não ficar re-tentando em loop, mas sinaliza que precisa aplicar a migration
    return json({
      ok: metaCrm.ok,
      stored: false,
      meta_crm: metaCrm,
      crm_sync: crmSync,
      hint: "aplicar migration 0009_rd_sales ou verificar payload",
      parsed: { dealId, pipeline, pipelineId, stage, stageId, value, won, email: !!email, phone: !!phone, metaLeadId: !!metaLeadId, matchedLeadId },
    }, 200);
  }
  return json({
    ok: true,
    stored: true,
    meta_crm: metaCrm,
    crm_sync: crmSync,
    parsed: { dealId, dealName, pipeline, pipelineId, stage, stageId, value, won, matchedLeadId, metaLeadId: !!metaLeadId },
  });
}

/* ---- WEBHOOK RD: negociação criada -> observação/anotação exata ----
 * Isolado do webhook legado de faturamento. Não guarda payload bruto nem PII.
 * A implantação inicial é passiva; a escrita no CRM exige opt-in e IDs reais.
 */
const RD_DEAL_RULE_VERSION = "site-institucional-v1";

function normalizeRdRuleValue(value) {
  return String(value == null ? "" : value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function scalarRdFieldValue(value) {
  if (Array.isArray(value)) return value.length === 1 ? String(value[0] ?? "") : "";
  if (value == null || typeof value === "object") return "";
  return String(value);
}

function rdCustomFieldEntries(document) {
  const raw = document && (document.deal_custom_fields || document.custom_fields);
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const field = item && (item.custom_field || item.field) || {};
      return {
        id: String(item && (item.custom_field_id || item.field_id) || field.id || field._id || ""),
        label: String(field.label || field.name || item && (item.label || item.name) || ""),
        value: scalarRdFieldValue(item && (item.value ?? item.valor ?? item.content)),
      };
    });
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw).map(([key, value]) => ({ id: String(key), label: "", value: scalarRdFieldValue(value) }));
  }
  return [];
}

function rdOriginField(document, configuredId) {
  const entries = rdCustomFieldEntries(document);
  if (configuredId) {
    const byId = entries.filter((entry) => entry.id === String(configuredId));
    return byId.length === 1 ? byId[0] : null;
  }
  const byLabel = entries.filter((entry) => normalizeRdRuleValue(entry.label) === "formulario de origem");
  return byLabel.length === 1 ? byLabel[0] : null;
}

function rdDealIdentity(document) {
  const pipeline = document && (document.deal_pipeline || document.pipeline) || {};
  const stage = document && (document.deal_stage || document.stage) || {};
  return {
    dealId: String(document && (document.id || document._id) || ""),
    pipelineId: String(document && document.deal_pipeline_id || pipeline.id || pipeline._id || stage.deal_pipeline_id || ""),
    stageId: String(document && document.deal_stage_id || stage.id || stage._id || ""),
  };
}

function rdDealActivationConfig(env) {
  const values = {
    originFieldId: String(env.RD_ORIGIN_FIELD_ID || ""),
    originExpectedValue: String(env.RD_ORIGIN_EXPECTED_VALUE || ""),
    pipelineId: String(env.RD_DEAL_PIPELINE_ID || ""),
    stageId: String(env.RD_DEAL_STAGE_ID || ""),
    userId: String(env.RD_CRM_USER_ID || ""),
  };
  return { ...values, complete: Object.values(values).every(Boolean) };
}

async function createRdDealNote(dealId, userId, text, env) {
  if (!env.RD_CRM_API_TOKEN) return { ok: false, status: "missing_crm_token" };
  try {
    const response = await fetch(`https://crm.rdstation.com/api/v1/activities?token=${encodeURIComponent(env.RD_CRM_API_TOKEN)}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ activity: { user_id: userId, deal_id: dealId, text } }),
    });
    return response.ok
      ? { ok: true, status: "annotated" }
      : { ok: false, status: `crm_http_${response.status}` };
  } catch (e) {
    return { ok: false, status: "crm_network_error" };
  }
}

function rdDealWebhookKey(request) {
  const header = request.headers.get("X-Inspira-RD-Webhook") || "";
  const query = request.url ? new URL(request.url).searchParams.get("key") || "" : "";
  return header || query;
}

async function handleRdDealCreated(request, env) {
  const suppliedKey = rdDealWebhookKey(request);
  if (!env.RD_DEAL_WEBHOOK_KEY) return json({ ok: false, error: "webhook não configurado" }, 503);
  if (!safeEqual(suppliedKey, env.RD_DEAL_WEBHOOK_KEY)) return json({ ok: false, error: "não autorizado" }, 401);

  let body;
  try { body = await request.json(); } catch (e) {
    return json({ ok: false, error: "JSON inválido" }, 400);
  }
  if (!body || body.event_name !== "crm_deal_created") {
    return json({ ok: true, ignored: true, reason: "event_not_supported" });
  }

  const transactionUuid = String(body.transaction_uuid || "");
  const document = body.document && typeof body.document === "object" ? body.document : {};
  const identity = rdDealIdentity(document);
  if (!transactionUuid || !identity.dealId) {
    return json({ ok: false, error: "evento sem transaction_uuid ou document.id" }, 422);
  }

  const config = rdDealActivationConfig(env);
  const origin = rdOriginField(document, config.originFieldId);
  const expectedOrigin = normalizeRdRuleValue(config.originExpectedValue || "Site Institucional");
  const originMatches = !!origin && normalizeRdRuleValue(origin.value) === expectedOrigin;
  const passiveCandidate = originMatches && !!origin.id;
  const active = env.RD_DEAL_NOTES_ENABLED === "true";
  const exactMatch = active && config.complete && originMatches && origin.id === config.originFieldId
    && identity.pipelineId === config.pipelineId && identity.stageId === config.stageId;
  let actionStatus = passiveCandidate ? "observed_candidate" : "observed_filtered";
  let errorCode = origin ? null : "origin_field_not_found_or_ambiguous";

  try {
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO rd_deal_events
       (transaction_uuid, deal_id, event_name, origin_field_id, origin_field_label, origin_value,
        pipeline_id, stage_id, eligible, action_status, rule_version, error_code)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      transactionUuid, identity.dealId, body.event_name,
      origin && origin.id || null, origin && origin.label || null, origin && origin.value || null,
      identity.pipelineId || null, identity.stageId || null, exactMatch ? 1 : 0,
      actionStatus, RD_DEAL_RULE_VERSION, errorCode
    ).run();
    if (!inserted || !inserted.meta || inserted.meta.changes === 0) {
      return json({ ok: true, dedup: true, deal_id: identity.dealId });
    }
  } catch (e) {
    return json({ ok: false, stored: false, error: "rd_deal_events indisponível" }, 503);
  }

  if (!active) {
    return json({ ok: true, stored: true, passive: true, candidate: passiveCandidate, deal_id: identity.dealId }, 202);
  }
  if (!config.complete || !exactMatch) {
    actionStatus = !config.complete ? "skipped_config_incomplete" : "skipped_rule_mismatch";
    errorCode = !config.complete ? "activation_config_incomplete" : "exact_rule_mismatch";
    await env.DB.prepare(`UPDATE rd_deal_events SET action_status=?, error_code=? WHERE transaction_uuid=?`)
      .bind(actionStatus, errorCode, transactionUuid).run();
    return json({ ok: true, stored: true, passive: false, annotated: false, reason: errorCode, deal_id: identity.dealId });
  }

  const note = "Origem confirmada automaticamente: Site Institucional. O valor histórico do imóvel foi preservado; esta anotação apenas registra a origem da negociação.";
  const result = await createRdDealNote(identity.dealId, config.userId, note, env);
  await env.DB.prepare(
    `UPDATE rd_deal_events SET action_status=?, error_code=?, annotated_at=CASE WHEN ?='annotated' THEN CURRENT_TIMESTAMP ELSE annotated_at END
     WHERE transaction_uuid=?`
  ).bind(result.status, result.ok ? null : result.status, result.status, transactionUuid).run();
  return json({ ok: result.ok, stored: true, passive: false, annotated: result.ok, deal_id: identity.dealId }, result.ok ? 200 : 502);
}

/* Leitura do faturamento pro dashboard (atrás do Basic Auth como o resto da API). */
async function handleSales(request, env) {
  const { start, end } = params(request.url);
  try {
    const totals = await env.DB.prepare(
      `SELECT COUNT(*) eventos,
              SUM(CASE WHEN won=1 THEN 1 ELSE 0 END) vendas,
              SUM(CASE WHEN won=1 THEN COALESCE(value,0) ELSE 0 END) faturamento,
              SUM(CASE WHEN won=1 AND matched_lead_id IS NOT NULL THEN 1 ELSE 0 END) vendas_casadas,
              SUM(CASE WHEN won=1 AND meta_status='ok' THEN 1 ELSE 0 END) meta_purchase_ok,
              SUM(CASE WHEN won=1 AND COALESCE(meta_status,'')<>'ok' THEN 1 ELSE 0 END) meta_purchase_pendente
       FROM rd_sales WHERE received_at >= ? AND received_at < datetime(?,'+1 day')`
    ).bind(start, end).first();
    const recent = (await env.DB.prepare(
      `SELECT id, deal_name, stage, value, won, contact_email, matched_lead_id, meta_status, received_at
       FROM rd_sales WHERE received_at >= ? AND received_at < datetime(?,'+1 day') ORDER BY received_at DESC LIMIT 50`
    ).bind(start, end).all()).results || [];
    return json({ range: { start, end }, pendente: false, totals: totals || {}, recent });
  } catch (e) {
    return json({ range: { start, end }, pendente: true, totals: {}, recent: [] });
  }
}

/* ---- TESTE META ADS (diagnóstico temporário) ----
 * Verifica se o META_ACCESS_TOKEN (o mesmo da CAPI) tem `ads_read` na conta de
 * anúncios da InspiraCred (act_527600591049188). Atrás do Basic Auth. Se as duas
 * chamadas voltarem 200, já dá pra puxar gasto/insights e montar o cron. Se voltar
 * erro de permissão, geramos um token dedicado com ads_read. REMOVER depois do teste.
 */
async function handleMetaTest(request, env) {
  const token = metaAdsToken(env);
  if (!token) return json({ error: "META_SYSTEM_USER_TOKEN não configurado" }, 500);
  const qsAct = new URL(request.url).searchParams.get("act") || "";
  const envAct = metaAdAccount(env);
  const act = (qsAct || envAct || "act_527600591049188").replace(/^act_/i, "").replace(/\D/g, "");
  const ver = env.META_GRAPH_VERSION || META_GRAPH_VERSION;
  const call = async (path) => {
    try {
      const r = await fetch(`https://graph.facebook.com/${ver}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`);
      return { status: r.status, body: await r.json() };
    } catch (e) { return { error: String(e) }; }
  };
  const account = await call(`act_${act}?fields=name,account_status,currency,amount_spent`);
  const insights = await call(`act_${act}/insights?level=campaign&fields=campaign_name,spend,impressions,clicks&date_preset=last_7d&limit=3`);
  const ok = account.status === 200 && insights.status === 200;
  return json({ ad_account: `act_${act}`, ads_read_ok: ok, account, insights });
}

/* ---- JORNADA DO LEAD (timeline por session_id) ----
 * Une page_views + clicks + events + form_submissions numa linha do tempo única,
 * ordenada por created_at. `a`/`b`/`c` são colunas genéricas (o significado muda
 * por `kind`) pra caber tudo num UNION. Devolve também o lead da sessão (se houver).
 */
async function handleJourney(request, env) {
  const p = new URL(request.url).searchParams;
  const sid = p.get("session_id");
  if (!sid) return json({ error: "session_id obrigatório" }, 400);

  const sql = `
    SELECT created_at t, 'page_view' kind, page_name, url a, title b, referrer c FROM page_views WHERE session_id=?
    UNION ALL SELECT created_at, 'click', page_name, element_id, element_text, destination FROM clicks WHERE session_id=?
    UNION ALL SELECT created_at, 'event', page_name, event_name, properties, NULL FROM events WHERE session_id=?
    UNION ALL SELECT created_at, 'form',  page_name, form_id, CAST(success AS TEXT), NULL FROM form_submissions WHERE session_id=?
    ORDER BY t ASC`;
  const timeline = (await env.DB.prepare(sql).bind(sid, sid, sid, sid).all()).results || [];

  const lead = await env.DB.prepare(
    `SELECT name, phone, email, source, utm_source, utm_medium, utm_campaign, credit_value, created_at
     FROM leads WHERE session_id=? ORDER BY created_at DESC LIMIT 1`
  ).bind(sid).first();

  return json({ session_id: sid, timeline, lead: lead || null, count: timeline.length });
}

/* ---- MAPA DE CALOR (pontos por página, ISOLADOS por device) ----
 * Os layouts diferem entre mobile/tablet/desktop, então misturar taps de larguras
 * diferentes no mesmo render não faz sentido. Filtra por `device` usando o `vw`
 * (largura da tela gravada em cada tap). Buckets: mobile <768, tablet 768–1023,
 * desktop >=1024. Também devolve a distribuição por device pra dar visibilidade.
 */
function deviceVwCond(device) {
  if (device === "mobile") return "vw < 768";
  if (device === "tablet") return "vw >= 768 AND vw < 1024";
  return "vw >= 1024"; // desktop (default)
}
async function handleHeatmap(request, env) {
  const p = new URL(request.url).searchParams;
  const page = p.get("page");
  if (!page) return json({ error: "page obrigatório" }, 400);
  const today = new Date().toISOString().slice(0, 10);
  const past = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const start = p.get("start") || past;
  const end = p.get("end") || today;
  const device = p.get("device") || "desktop";

  const rows = (await env.DB.prepare(
    `SELECT x_pct, y_pct, element_id FROM heatmap_taps
     WHERE page_name=? AND created_at >= ? AND created_at < datetime(?,'+1 day') AND ${deviceVwCond(device)} LIMIT 20000`
  ).bind(page, start, end).all()).results || [];

  // distribuição por device (todos os taps da página no período) — pra saber quanto
  // tráfego vem de cada tamanho de tela, mesmo os que a gente não está vendo agora.
  const dist = (await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN vw < 768 THEN 1 ELSE 0 END) mobile,
       SUM(CASE WHEN vw >= 768 AND vw < 1024 THEN 1 ELSE 0 END) tablet,
       SUM(CASE WHEN vw >= 1024 THEN 1 ELSE 0 END) desktop
     FROM heatmap_taps WHERE page_name=? AND created_at >= ? AND created_at < datetime(?,'+1 day')`
  ).bind(page, start, end).first()) || {};

  return json({
    page, device, range: { start, end }, points: rows, count: rows.length,
    by_device: { mobile: dist.mobile || 0, tablet: dist.tablet || 0, desktop: dist.desktop || 0 },
  });
}


const B2C_PIPELINE = "6a8c96abcbaeaf0020f79f42";
const B2C_UTM = "6a60410bb3c062002464c426";
const B2C_EXCLUDED = new Set(["6a8da916f50ab80024c56396", "6a8da9103212ff002ceb3cd8"]);
const B2C_BATCH = 36;

function b2cDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return NaN;
  const time = Date.parse(value + "T00:00:00-03:00");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}

function b2cDealFacts(deal) {
  if ((deal.deal_pipeline?.id || deal.deal_stage?.deal_pipeline_id) !== B2C_PIPELINE) return;
  const utm = decodeAttributionLabel(deal.deal_custom_fields?.find((field) => field.custom_field_id === B2C_UTM)?.value);
  const partner = /(?:^|[^a-z])parceir[oa]s?(?:[^a-z]|$)/;
  if ([utm, deal.campaign?.name].some((name) => partner.test(normalizeRDName(name)))) return;
  return {
    utm,
    excluded: deal.win === false && B2C_EXCLUDED.has(deal.deal_lost_reason_id),
    history: deal.deal_stage_histories.map((event) => [event.deal_stage_id, Date.parse(event.start_date)]),
  };
}

function b2cCampaignName(value, aliases) {
  const name = decodeAttributionLabel(value);
  const canonical = aliases.get(normalizeRDName(name)) || name;
  return canonical === "[Leads_LP]_04/09" ? "03/09 + 04/09" : canonical;
}

function countB2CDeal(facts, createdAt, from, until, stages, aliases, groups) {
  if (!facts) return;
  const { utm, excluded, history } = facts;
  const entered = createdAt >= from && createdAt < until;
  const first = new Map(), inPeriod = new Map();
  const stageIds = new Set(stages.map(({ id }) => id));
  for (const [id, time] of history) {
    if (!stageIds.has(id) || !Number.isFinite(time) || time >= until) continue;
    first.set(id, Math.min(first.get(id) ?? Infinity, time));
    if (time >= from) inPeriod.set(id, Math.max(inPeriod.get(id) ?? -Infinity, time));
  }
  if (!entered && !inPeriod.size) return;
  const name = b2cCampaignName(utm, aliases) || "Sem UTM";
  const key = normalizeRDName(name);
  const group = groups.get(key) || {
    name, entered: 0, moved: 0, excluded: 0,
    reached: Array(stages.length).fill(0), fromPrevious: Array(stages.length).fill(0),
  };
  groups.set(key, group);
  if (excluded) {
    group.excluded++;
    return;
  }
  if (entered) group.entered++;
  if (inPeriod.size) group.moved++;
  stages.forEach(({ id }, index) => {
    if (!inPeriod.has(id)) return;
    group.reached[index]++;
    if (index && inPeriod.get(id) > first.get(stages[index - 1].id)) group.fromPrevious[index]++;
  });
}

const B2C_SNAPSHOT_KEY = "analytics:b2c-daily:v1";
const B2C_REPORT_DAYS = [7, 30];
const B2C_SYNC_HEADERS = { "Cache-Control": "private, no-store" };

async function handleB2CSnapshot(env) {
  try {
    const saved = await env.KV.get(B2C_SNAPSHOT_KEY, "json");
    if (saved?.report) return json(saved.report, 200, B2C_SYNC_HEADERS);
    return json({ error: "b2c_snapshot_pending" }, 503, B2C_SYNC_HEADERS);
  } catch (_) {
    return json({ error: "b2c_snapshot_unavailable" }, 503, B2C_SYNC_HEADERS);
  }
}

async function handleB2CSyncPage(request, env) {
  if (!env.B2C_SYNC_TOKEN || !safeEqual(request.headers.get("Authorization") || "", "Bearer " + env.B2C_SYNC_TOKEN)) {
    return unauthorized();
  }
  if (!env.RD_CRM_API_TOKEN || !env.KV) return json({ error: "b2c_sync_not_configured" }, 503, B2C_SYNC_HEADERS);
  const params = new URL(request.url).searchParams;
  const end = params.get("end"), cursor = params.get("cursor");
  const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
  const until = b2cDate(end) + 86400000;
  if (!Number.isFinite(until) || end >= today || (cursor && cursor.length > 400)) {
    return json({ error: "invalid_b2c_sync_window" }, 400, B2C_SYNC_HEADERS);
  }

  const from = until - 30 * 86400000;
  const query = new URLSearchParams({
    deal_pipeline_id: B2C_PIPELINE, limit: String(B2C_BATCH), order: "updated_at", direction: "desc",
  });
  if (cursor) query.set("next_page", cursor);

  let rdRequests = 0;
  async function read(path) {
    rdRequests++;
    const result = await rdCrmRequest(path, env.RD_CRM_API_TOKEN, { signal: AbortSignal.timeout(12000), redirect: "error" });
    if (!result.ok || !result.body) {
      const error = new Error("rd_unavailable");
      error.status = result.status;
      throw error;
    }
    return result.body;
  }

  try {
    const saved = await env.KV.get(B2C_SNAPSHOT_KEY, "json");
    const [list, stageList] = await Promise.all([
      read("deals?" + query),
      read("deal_stages?deal_pipeline_id=" + B2C_PIPELINE + "&limit=100"),
    ]);
    const stages = rdListFromResponse(stageList, ["deal_stages", "stages"])
      .sort((a, b) => a.order - b.order).map(stage => ({ id: stage.id || stage._id, name: stage.name }));
    const deals = list.deals;
    if (!stages.length || !Array.isArray(deals) || deals.length > B2C_BATCH ||
        (list.has_more && (!list.next_page || String(list.next_page) === cursor))) throw new Error("rd_invalid_response");

    const updated = deals.map(deal => Date.parse(deal.updated_at));
    if (updated.some((time, i) => !Number.isFinite(time) || (i > 0 && time > updated[i - 1]))) {
      throw new Error("rd_invalid_update_order");
    }
    const scoped = deals.flatMap((deal, i) => {
      const created = Date.parse(deal.created_at);
      const id = deal.id || deal._id;
      if (!id || !Number.isFinite(created)) throw new Error("rd_invalid_deal");
      return updated[i] >= from && created < until ? [{ id, created, updated: updated[i] }] : [];
    });
    const aliases = new Map(LEGACY_META_CAMPAIGN_ALIASES.map(alias => [
      normalizeRDName(alias.raw_name), alias.canonical_name,
    ]));
    const groups = new Map(B2C_REPORT_DAYS.map(days => [days, new Map()]));
    const facts = [];
    let offset = 0, failure;
    await Promise.all(Array.from({ length: Math.min(5, scoped.length) }, async () => {
      while (!failure && offset < scoped.length) {
        const item = scoped[offset++];
        try {
          const prior = saved?.facts?.[item.id];
          let entry = prior;
          if (!prior || prior[0] !== item.updated) {
            const detail = await read("deals/" + encodeURIComponent(item.id));
            const deal = detail.deal || detail;
            if (!Array.isArray(deal.deal_stage_histories)) throw new Error("rd_history_unavailable");
            const sourceUpdated = Date.parse(deal.updated_at);
            if (!Number.isFinite(sourceUpdated) || sourceUpdated < item.updated) throw new Error("rd_stale_detail");
            entry = [sourceUpdated, b2cDealFacts(deal)];
          }
          facts.push([item.id, entry]);
          for (const [days, campaignGroups] of groups) {
            countB2CDeal(entry[1], item.created, until - days * 86400000, until, stages, aliases, campaignGroups);
          }
        } catch (error) {
          failure ||= error;
        }
      }
    }));
    if (failure) throw failure;

    const continuePaging = list.has_more && (updated.length === 0 || updated.at(-1) >= from);
    return json({
      stages, facts, rdRequests, cursor: continuePaging ? String(list.next_page) : null,
      groups: Object.fromEntries([...groups].map(([days, rows]) => [days, [...rows.values()]])),
    }, 200, B2C_SYNC_HEADERS);
  } catch (error) {
    return json({ error: error.status === 429 ? "rd_rate_limit" : "rd_unavailable" },
      error.status === 429 ? 429 : 502, B2C_SYNC_HEADERS);
  }
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...extra } });
}

/* ---- DASHBOARD ---- */
const API = "/analytics/api";
const DASHBOARD_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>InspiraCred · Analytics</title>
<link rel="icon" type="image/svg+xml" href="/assets/icons/favicon.svg"/>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@600;700;800&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet"/>
<style>
  :root{
    --blue:#0b2d72;--blue-dark:#061a42;--orange:#f97316;--orange-soft:#fdeee5;
    --surface:#f4f5f7;--card:#ffffff;--text:#111827;--muted:#6b7280;--border:#e5e7eb;
    --green:#10b981;--green-soft:#e7f7f0;--green-ink:#047857;--red:#ef4444;--red-soft:#fdecec;--red-ink:#b91c1c;
    --shadow:0 1px 2px rgba(6,26,66,.05),0 10px 26px rgba(6,26,66,.06);
  }
  *{box-sizing:border-box}
  body{margin:0;padding-left:246px;font-family:"Inter",-apple-system,Segoe UI,Roboto,sans-serif;background:var(--surface);color:var(--text);-webkit-font-smoothing:antialiased}
  .num,h2,.logo,.kpi .val{font-family:"Instrument Sans","Inter",sans-serif}
  header{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 26px;background:#fff;border-bottom:1px solid var(--border);flex-wrap:wrap}
  .logo{font-size:20px;font-weight:800;color:var(--blue);letter-spacing:-.02em;display:flex;align-items:baseline;gap:9px}
  .logo .o{color:var(--orange)}
  .logo small{font-family:"Inter",sans-serif;font-weight:600;color:var(--muted);font-size:11px;letter-spacing:.08em;text-transform:uppercase}
  .controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  select,button{font-family:inherit;background:#fff;color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px 12px;font-size:13px;cursor:pointer;transition:border-color .15s,box-shadow .15s,filter .15s}
  select:hover,button:hover{border-color:var(--blue)}
  button.primary{background:var(--orange);border-color:var(--orange);color:#fff;font-weight:600}
  button.primary:hover{filter:brightness(1.04);box-shadow:0 6px 14px rgba(249,115,22,.28)}
  #saveFilter.saved{background:var(--orange-soft);border-color:rgba(249,115,22,.4);color:#9a3412;font-weight:700}
  /* Filtro multi-seleção (origem): parece um select, mas deixa marcar várias opções. */
  .msel{position:relative}
  .msel>button{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .msel>button.on{border-color:var(--blue);box-shadow:0 0 0 3px rgba(11,45,114,.10)}
  .msel-panel{position:absolute;top:calc(100% + 6px);left:0;z-index:70;min-width:250px;max-height:320px;overflow:auto;background:#fff;border:1px solid var(--border);border-radius:12px;box-shadow:0 16px 38px rgba(6,26,66,.18);padding:8px}
  .msel-apply{position:sticky;bottom:-8px;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px -8px -8px;padding:9px 10px;background:#fff;border-top:1px solid var(--border);border-radius:0 0 12px 12px}
  .msel-apply small{color:var(--muted);font-size:10.5px}
  .msel-apply button{background:var(--blue);border-color:var(--blue);color:#fff;font-weight:800}
  .msel-actions{display:flex;gap:6px;padding:0 2px 8px;border-bottom:1px solid var(--border);margin-bottom:6px}
  .msel-actions button{padding:4px 10px;font-size:12px;border-radius:8px}
  .msel-opt{display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:8px;font-size:13px;cursor:pointer}
  .msel-opt:hover{background:var(--surface)}
  .msel-opt input{cursor:pointer;margin:0;accent-color:var(--blue)}
  .msel-opt .n{margin-left:auto;color:var(--muted);font-size:12px}
  .msel-empty{padding:8px;color:var(--muted);font-size:12px}
  .tabs{position:fixed;left:0;top:0;bottom:0;z-index:40;width:246px;display:flex;flex-direction:column;gap:6px;padding:18px 14px;background:linear-gradient(180deg,var(--blue-dark),var(--blue));border-right:1px solid rgba(255,255,255,.10);box-shadow:10px 0 30px rgba(6,26,66,.14)}
  .side-mark{padding:8px 8px 18px;margin-bottom:8px;border-bottom:1px solid rgba(255,255,255,.14)}
  .side-mark .brand{font-family:"Instrument Sans","Inter",sans-serif;font-size:22px;font-weight:850;color:#fff;letter-spacing:-.03em}
  .side-mark .brand span{color:var(--orange)}
  .side-mark small{display:block;margin-top:4px;color:rgba(255,255,255,.62);font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
  .tab{display:flex;align-items:center;gap:10px;width:100%;padding:11px 12px;font-size:13.5px;font-weight:750;color:rgba(255,255,255,.72);background:transparent;border:1px solid transparent;border-radius:13px;text-align:left}
  .tab .ico{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;background:rgba(255,255,255,.08);font-size:13px}
  .tab:hover{color:#fff;background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.12)}
  .tab.active{color:var(--blue);background:#fff;border-color:#fff;box-shadow:0 10px 24px rgba(0,0,0,.16)}
  .tab.active .ico{background:var(--orange-soft);color:var(--orange)}
  .wrap{padding:22px 26px;max-width:1240px;margin:0 auto}
  .view-b2c #rangeSel,.view-b2c #customRange{display:none!important}
  .view-b2c #scope,.view-b2c #pageWrap,.view-b2c #srcWrap,.view-b2c #openPage,.view-b2c #saveFilter{display:none}
  .b2c-meter{height:4px;width:min(135px,100%);background:rgba(103,135,121,.18);border-radius:4px;margin-top:6px;overflow:hidden}
  .b2c-meter span{display:block;height:100%;background:#318469}
  #tab-b2c td small{white-space:nowrap}
  .scope{font-size:12.5px;color:var(--muted);margin-bottom:18px}
  .scope b{color:var(--blue)}
  .dash-hero{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;margin:2px 0 20px}
  .dash-eyebrow{display:inline-flex;align-items:center;gap:7px;color:var(--orange);font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
  .dash-hero h1{margin:8px 0 4px;font-family:"Instrument Sans","Inter",sans-serif;font-size:32px;line-height:1.05;color:var(--text);letter-spacing:-.04em}
  .dash-hero p{margin:0;color:var(--muted);font-size:14px}
  .hero-meta{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end}
  .hero-meta .chip{background:#fff;color:var(--blue);font-weight:700}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:20px}
  .kpi{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:15px 18px;box-shadow:var(--shadow)}
  .kpi .label{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:600}
  .kpi .val{font-size:29px;font-weight:800;color:var(--blue);margin-top:7px;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
  .kpi .sub{font-size:12px;color:var(--muted);margin-top:8px}
  .kpi .sub b{color:var(--green-ink);font-weight:700}
  .metric-strip{grid-template-columns:repeat(6,minmax(150px,1fr));gap:10px}
  .metric-strip .kpi{border-radius:14px;padding:13px 15px;box-shadow:0 1px 2px rgba(6,26,66,.04)}
  .metric-strip .kpi .val{font-size:25px;color:var(--text)}
  .metric-strip .kpi .sub b{color:var(--orange)}
  .overview-modules{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin:0 0 18px}
  .module-card{position:relative;min-height:132px;display:flex;flex-direction:column;justify-content:space-between;text-align:left;background:#fff;border:1px solid var(--border);border-radius:17px;padding:15px;box-shadow:var(--shadow);overflow:hidden}
  .module-card:before{content:"";position:absolute;right:-32px;top:-36px;width:94px;height:94px;border-radius:50%;background:rgba(249,115,22,.10)}
  .module-card:hover{border-color:rgba(249,115,22,.46);box-shadow:0 12px 28px rgba(6,26,66,.10)}
  .module-card .tag{display:inline-flex;align-items:center;gap:7px;color:var(--muted);font-size:11px;font-weight:850;text-transform:uppercase;letter-spacing:.055em}
  .module-card .tag span{display:inline-flex;align-items:center;justify-content:center;width:23px;height:23px;border-radius:8px;background:var(--orange-soft);color:var(--orange)}
  .module-card .value{font-family:"Instrument Sans","Inter",sans-serif;font-size:28px;font-weight:850;color:var(--blue);letter-spacing:-.03em;line-height:1;margin-top:14px}
  .module-card .sub{font-size:12px;color:var(--muted);line-height:1.35;margin-top:7px}
  .module-card .go{font-size:11.5px;font-weight:800;color:var(--orange);margin-top:12px}
  .grid{display:grid;grid-template-columns:1.5fr 1fr;gap:18px;margin-bottom:20px}
  .overview-grid{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(330px,.85fr);gap:18px;align-items:start}
  .overview-stack{display:grid;gap:18px}
  .overview-side{display:grid;gap:18px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:18px;padding:18px 20px;box-shadow:var(--shadow)}
  .card h2{font-size:12px;margin:0 0 16px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.06em}
  .h2row{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
  .h2row h2{margin:0}
  .pages{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
  .pagecard{border:1px solid var(--border);border-radius:14px;padding:15px 16px;background:var(--surface)}
  .pagecard .head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:12px;gap:8px}
  .pagecard .pname{font-size:14px;font-weight:700;color:var(--blue);display:flex;align-items:center;gap:6px}
  .pagecard .pstats{font-size:11.5px;color:var(--muted);white-space:nowrap}
  /* topo da aba Tráfego: 2 cards equilibrados */
  .traffic-top{display:grid;grid-template-columns:1fr 1fr;gap:18px}
  .hint{font-size:11.5px;color:var(--muted);font-weight:500}
  /* lista de barras ranqueadas (origens / cliques) — padrão Plausible */
  .bars{display:flex;flex-direction:column;gap:3px}
  .bar-row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 11px;border-radius:9px;overflow:hidden;isolation:isolate}
  .bar-row .fill{position:absolute;inset:0;z-index:-1;background:rgba(11,45,114,.10);border-radius:9px;transform-origin:left;transition:width .5s cubic-bezier(.22,1,.36,1)}
  .bar-row.top .fill{background:rgba(249,115,22,.16)}
  .bar-row .lbl{font-size:13px;color:var(--text);font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  .bar-row .val{font-size:12.5px;color:var(--blue);font-weight:700;font-variant-numeric:tabular-nums;flex-shrink:0;font-family:"Instrument Sans","Inter",sans-serif}
  .bar-row .val small{color:var(--muted);font-weight:600;font-family:"Inter",sans-serif;margin-left:5px}
  .donut-card{min-height:300px}
  .donut-wrap{position:relative;height:174px;margin:4px auto 10px;max-width:230px}
  .legend-list{display:grid;gap:8px;margin-top:10px}
  .legend-item{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:9px;font-size:12.5px;color:var(--text)}
  .legend-dot{width:9px;height:9px;border-radius:99px;background:var(--blue)}
  .legend-item .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .legend-item .num{font-weight:800;color:var(--blue)}
  .chart-tall{height:310px}
  .event-bars{display:grid;gap:10px}
  .event-bar{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center}
  .event-bar .track{grid-column:1/-1;height:8px;background:var(--surface);border-radius:999px;overflow:hidden}
  .event-bar .fill{height:100%;border-radius:999px;background:linear-gradient(90deg,var(--blue),var(--orange));transition:width .5s cubic-bezier(.22,1,.36,1)}
  .event-bar .name{font-size:13px;font-weight:700;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .event-bar .count{font-family:"Instrument Sans","Inter",sans-serif;font-size:13px;font-weight:800;color:var(--blue)}
  .signal-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
  .signal-card{border:1px solid var(--border);border-radius:15px;padding:14px;background:linear-gradient(180deg,#fff 0%,#fafafa 100%)}
  .signal-card.hot{border-color:rgba(249,115,22,.24);background:linear-gradient(180deg,#fff 0%,var(--orange-soft) 100%)}
  .signal-card .top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
  .signal-card .name{font-size:12px;font-weight:800;color:var(--muted);text-transform:uppercase;letter-spacing:.045em}
  .signal-card .num{font-family:"Instrument Sans","Inter",sans-serif;font-size:28px;font-weight:850;color:var(--blue);line-height:1}
  .signal-card.hot .num{color:var(--orange)}
  .signal-card .sub{font-size:12px;color:var(--muted);margin-top:8px;line-height:1.35}
  .signal-card .meter{height:7px;border-radius:999px;background:#eef0f3;overflow:hidden;margin-top:12px}
  .signal-card .meter span{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--blue),var(--orange))}
  .source-mix{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}
  .source-mix .mini{border:1px solid var(--border);border-radius:13px;padding:11px;background:var(--surface)}
  .source-mix .mini span{display:block;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .source-mix .mini strong{display:block;margin-top:4px;font-family:"Instrument Sans","Inter",sans-serif;font-size:22px;color:var(--blue)}
  .source-mix .mini small{color:var(--muted);font-weight:700}
  .source-note{margin-top:12px;padding:10px 12px;border-radius:13px;background:var(--orange-soft);color:#9a3412;font-size:12px;line-height:1.4}
  .lead-visual-grid{display:grid;grid-template-columns:minmax(280px,.85fr) minmax(0,1.15fr);gap:18px}
  .lead-name-btn{appearance:none;border:0;background:none;padding:0;color:var(--blue);font:inherit;font-weight:800;cursor:pointer;text-align:left;text-decoration:none}
  .lead-name-btn:hover{text-decoration:underline}
  .page-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--border);border-radius:999px;padding:3px 9px;background:#fff;color:var(--blue);font-size:11.5px;font-weight:700;text-decoration:none}
  .page-chip:hover{border-color:var(--orange);color:var(--orange)}
  .event-dot{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:4px 9px;font-size:11px;font-weight:800;border:1px solid transparent}
  .event-dot:before{content:"";width:7px;height:7px;border-radius:99px;background:currentColor}
  .event-dot.sent{background:var(--green-soft);color:var(--green-ink);border-color:rgba(16,185,129,.22)}
  .event-dot.skip{background:var(--orange-soft);color:var(--orange);border-color:rgba(249,115,22,.24)}
  .event-dot.off{background:var(--surface);color:var(--muted);border-color:var(--border)}
  .event-dot.err{background:var(--red-soft);color:var(--red-ink);border-color:rgba(239,68,68,.22)}
  .event-dot.bot{background:#eef2ff;color:#4338ca;border-color:rgba(67,56,202,.20)}
  /* valores do lead: verde = atende ao mínimo, vermelho = abaixo */
  .val-ok{color:var(--green-ink);font-weight:800;background:var(--green-soft);border-radius:8px;padding:2px 7px;white-space:nowrap}
  .val-no{color:var(--red-ink);font-weight:800;background:var(--red-soft);border-radius:8px;padding:2px 7px;white-space:nowrap}
  .val-na{color:var(--muted);font-weight:700}
  .criteria{margin:0 0 14px;padding:13px 15px;border:1px solid var(--border);border-left:3px solid var(--orange);border-radius:13px;background:var(--surface)}
  .criteria b{font-size:12.5px;color:var(--text)}
  .criteria ul{margin:8px 0 0;padding-left:17px}
  .criteria li{font-size:12.5px;line-height:1.65;color:var(--muted)}
  .criteria small{display:block;margin-top:9px;font-size:11.5px;color:var(--muted);line-height:1.5}
  .event-legend{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 12px}
  /* ---- Campanhas: navegador de 3 níveis no espírito do Gerenciador do Meta ---- */
  .am-bar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 0 16px;padding:12px 14px;background:#fff;border:1px solid var(--border);border-radius:16px;box-shadow:var(--shadow)}
  .am-crumb{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12.5px;color:var(--muted);min-width:0}
  .am-crumb button{padding:5px 10px;border-radius:10px;font-size:12.5px;font-weight:750;color:var(--blue);background:var(--surface);border:1px solid var(--border)}
  .am-crumb button:hover{border-color:var(--orange);color:var(--orange)}
  .am-crumb .now{padding:5px 10px;border-radius:10px;background:var(--orange-soft);color:#9a3412;font-weight:800;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .am-crumb .sep{color:var(--border);font-weight:800}
  .am-levels{display:flex;gap:6px;padding:4px;background:var(--surface);border:1px solid var(--border);border-radius:14px}
  .am-level{display:flex;align-items:center;gap:7px;padding:8px 13px;border:0;border-radius:11px;background:transparent;color:var(--muted);font-size:13px;font-weight:750}
  .am-level b{font-family:"Instrument Sans","Inter",sans-serif;font-size:12px;padding:1px 7px;border-radius:99px;background:#fff;border:1px solid var(--border);color:var(--blue)}
  .am-level:hover{color:var(--blue)}
  .am-level.active{background:var(--blue);color:#fff;box-shadow:0 6px 16px rgba(11,45,114,.22)}
  .am-level.active b{background:rgba(255,255,255,.16);border-color:transparent;color:#fff}
  .camp-grid{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(300px,.85fr);gap:18px;align-items:start;margin-bottom:18px}
  .am-row{display:grid;grid-template-columns:34px minmax(0,1fr) repeat(8,minmax(62px,86px)) 26px;align-items:center;gap:12px;width:100%;padding:13px 14px;border:1px solid var(--border);border-radius:15px;background:#fff;text-align:left;margin-bottom:9px;transition:border-color .15s,box-shadow .15s,transform .15s}
  .am-row:hover{border-color:rgba(249,115,22,.45);box-shadow:0 10px 24px rgba(6,26,66,.09);transform:translateY(-1px)}
  .am-row.is-flat{cursor:default}
  .am-row.is-flat:hover{transform:none;border-color:var(--border);box-shadow:none}
  .am-rank{width:26px;height:26px;display:flex;align-items:center;justify-content:center;border-radius:9px;background:var(--surface);border:1px solid var(--border);font-family:"Instrument Sans","Inter",sans-serif;font-size:12px;font-weight:850;color:var(--muted)}
  .am-row:first-child .am-rank{background:var(--orange-soft);border-color:rgba(249,115,22,.24);color:var(--orange)}
  /* .am-main e .am-metric são filhos diretos do grid (já viram bloco); o que está
     DENTRO deles continua inline por padrão — por isso o display:block explícito,
     senão a barra de share não ganha altura. */
  .am-main{display:block;min-width:0}
  .am-name{display:block;font-size:13.5px;font-weight:800;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .am-tags{display:flex;gap:6px;flex-wrap:wrap;margin:5px 0 7px}
  .am-tag{font-size:10.5px;font-weight:800;letter-spacing:.03em;text-transform:uppercase;color:var(--muted);background:var(--surface);border:1px solid var(--border);border-radius:99px;padding:2px 8px}
  .am-track{display:block;height:7px;border-radius:999px;background:#eef0f3;overflow:hidden}
  .am-track span{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--blue),var(--orange))}
  .am-metric{text-align:right;min-width:0}
  .am-metric b{display:block;font-family:"Instrument Sans","Inter",sans-serif;font-size:16px;font-weight:850;color:var(--blue);letter-spacing:0;line-height:1.1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .am-metric small{display:block;margin-top:2px;font-size:10.5px;font-weight:750;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
  .am-metric.hot b{color:var(--orange)}
  .am-go{font-size:19px;color:var(--muted);text-align:center}
  .am-row:hover .am-go{color:var(--orange)}
  .am-head{display:grid;grid-template-columns:34px minmax(0,1fr) repeat(8,minmax(62px,86px)) 26px;gap:12px;padding:0 14px 9px;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .am-head span:nth-child(n+3){text-align:right}
  .aud-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:12px}
  .aud-card{border:1px solid var(--border);border-radius:15px;padding:13px;background:var(--surface)}
  .aud-card h3{margin:0 0 10px;font-family:"Instrument Sans","Inter",sans-serif;font-size:12px;font-weight:850;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  /* ---- Microsoft Clarity embutido ---- */
  .clarity-hero{margin-bottom:18px}
  .clarity-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .clarity-open{display:inline-flex;align-items:center;justify-content:center;gap:8px;text-decoration:none;background:var(--orange);color:#fff;border:1px solid var(--orange);border-radius:12px;padding:10px 14px;font-size:13px;font-weight:800;box-shadow:0 7px 18px rgba(249,115,22,.22)}
  .clarity-open:hover{filter:brightness(.97);transform:translateY(-1px)}
  .clarity-meta{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
  .clarity-meta span{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid var(--border);border-radius:99px;background:#fff;color:var(--muted);font-size:11.5px;font-weight:750}
  .clarity-meta b{color:var(--blue)}
  .clarity-frame-card{padding:0;overflow:hidden}
  .clarity-frame-wrap{position:relative;height:calc(100vh - 235px);min-height:720px;background:#f7f8fa}
  #clarityFrame{display:block;width:100%;height:100%;border:0;background:#fff}
  .clarity-loading{position:absolute;inset:0;z-index:2;display:flex;align-items:center;justify-content:center;gap:10px;background:linear-gradient(135deg,#f8fafc,#eef3fb);color:var(--blue);font-size:13px;font-weight:800;transition:opacity .2s ease,visibility .2s ease}
  .clarity-loading:before{content:"";width:18px;height:18px;border:2px solid rgba(11,45,114,.18);border-top-color:var(--orange);border-radius:50%;animation:clarity-spin .8s linear infinite}
  .clarity-loading.is-ready{opacity:0;visibility:hidden;pointer-events:none}
  .clarity-note{margin-top:12px;padding:11px 13px;border:1px solid var(--border);border-radius:13px;background:#fff;color:var(--muted);font-size:12px;line-height:1.5}
  .clarity-note b{color:var(--text)}
  @keyframes clarity-spin{to{transform:rotate(360deg)}}
  /* ---- Saúde do tracking: medidores ---- */
  .gauge-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}
  .gauge{border:1px solid var(--border);border-radius:17px;padding:15px;background:#fff;box-shadow:var(--shadow);text-align:center}
  .gauge .ring{position:relative;width:118px;height:118px;margin:2px auto 10px;border-radius:50%}
  .gauge .ring i{position:absolute;inset:11px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;flex-direction:column;font-style:normal}
  .gauge .ring b{font-family:"Instrument Sans","Inter",sans-serif;font-size:26px;font-weight:850;color:var(--blue);letter-spacing:-.03em;line-height:1}
  .gauge .ring small{font-size:10.5px;color:var(--muted);font-weight:750;margin-top:2px}
  .gauge h3{margin:0 0 4px;font-family:"Instrument Sans","Inter",sans-serif;font-size:14px;font-weight:800;color:var(--text)}
  .gauge p{margin:0;font-size:11.5px;line-height:1.45;color:var(--muted)}
  .verdict{display:inline-flex;align-items:center;gap:6px;margin-top:9px;padding:4px 10px;border-radius:99px;font-size:11px;font-weight:800}
  .verdict.good{background:var(--green-soft);color:var(--green-ink)}
  .verdict.warn{background:var(--orange-soft);color:#9a3412}
  .verdict.bad{background:var(--red-soft);color:var(--red-ink)}
  /* tabela-resumo por página */
  .sumtable{width:100%;border-collapse:collapse;font-size:13px}
  .sumtable th{text-align:right;color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em;padding:0 10px 9px;border-bottom:1px solid var(--border)}
  .sumtable th:first-child{text-align:left}
  .sumtable td{padding:11px 10px;border-bottom:1px solid var(--border);text-align:right;font-variant-numeric:tabular-nums}
  .sumtable td:first-child{text-align:left;font-weight:600;color:var(--blue)}
  .sumtable tr:last-child td{border-bottom:none}
  .sumtable .num{font-family:"Instrument Sans","Inter",sans-serif;font-weight:700}
  .sumtable tbody tr:hover td{background:var(--surface)}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:10px;border-bottom:1px solid var(--border);white-space:nowrap}
  th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
  tbody tr:hover{background:var(--surface)}
  .chip{display:inline-block;background:var(--surface);border:1px solid var(--border);border-radius:999px;padding:3px 11px;font-size:11px;color:var(--muted)}
  .pill{display:inline-block;border-radius:999px;padding:2px 9px;font-size:11px;font-weight:600}
  .pill.ok{background:var(--green-soft);color:var(--green-ink)}
  .pill.err{background:var(--red-soft);color:var(--red-ink)}
  .pill.wait{background:var(--surface);color:var(--muted)}
  .pill.blue{background:rgba(11,45,114,.10);color:var(--blue)}
  .pill.orange{background:rgba(249,115,22,.15);color:var(--orange)}
  .pill.green{background:var(--green-soft);color:var(--green-ink)}
  .btn-sm{padding:6px 12px;font-size:12px;border-radius:9px}
  .filterbar{display:flex;align-items:end;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 0 16px;padding:14px;border:1px solid var(--border);border-radius:14px;background:var(--surface)}
  .filterbar label{display:grid;gap:6px;font-size:12px;font-weight:700;color:var(--blue)}
  .filterbar select{min-width:230px}
  .filter-note{font-size:12px;color:var(--muted);max-width:520px;line-height:1.45}
  .empty{color:var(--muted);font-size:13px;padding:28px 0;text-align:center}
  /* Funil: trapézios empilhados (silhueta contínua) + rótulos fora da forma */
  #funnel{display:flex;flex-direction:column;padding:4px 0}
  .fn-row{display:grid;grid-template-columns:1fr 210px 1fr;column-gap:16px;align-items:stretch}
  .fn-name{align-self:center;text-align:right;font-size:13px;font-weight:600;color:var(--muted)}
  .fn-shape{height:56px}
  .fn-shape .tz{display:block;width:100%;height:100%;background:linear-gradient(180deg,#2a5cb8 0%,var(--blue) 100%);transition:clip-path .5s cubic-bezier(.22,1,.36,1)}
  .fn-row.last .fn-shape .tz{background:linear-gradient(180deg,#fb923c 0%,var(--orange) 100%)}
  .fn-stats{align-self:center;display:flex;flex-direction:column}
  .fn-stats .n{font-family:"Instrument Sans","Inter",sans-serif;font-weight:800;font-size:19px;color:var(--blue);line-height:1}
  .fn-row.last .fn-stats .n{color:var(--orange)}
  .fn-stats .c{font-size:11px;color:var(--muted);margin-top:4px}
  @media(max-width:520px){.fn-row{grid-template-columns:1fr 110px 1fr;column-gap:10px}.fn-name{font-size:12px}}
  .chart-box{position:relative;height:250px}
  .table-scroll{overflow:auto;max-height:560px}
  .modal-bg{position:fixed;inset:0;background:rgba(6,26,66,.55);display:none;align-items:center;justify-content:center;z-index:50;padding:20px}
  .modal-bg.show{display:flex}
  .modal{background:#fff;border-radius:20px;padding:26px;max-width:480px;width:100%;position:relative;box-shadow:0 24px 60px rgba(6,26,66,.3)}
  .modal h3{margin:0 0 6px;font-size:19px;color:var(--blue);font-family:"Instrument Sans","Inter",sans-serif}
  .modal .close{position:absolute;top:16px;right:18px;background:none;border:none;font-size:24px;color:var(--muted);cursor:pointer;padding:0;line-height:1}
  dl{display:grid;grid-template-columns:150px 1fr;gap:8px 12px;margin:18px 0 0;font-size:13px}
  dt{color:var(--muted)}dd{margin:0;font-weight:600;color:var(--text)}
  dl .sec{grid-column:1/-1;font-family:"Instrument Sans","Inter",sans-serif;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:var(--orange);margin-top:12px;padding-bottom:5px;border-bottom:1px solid var(--border)}
  dl .sec:first-child{margin-top:0}
  .modal-scroll{max-height:min(70vh,620px);overflow:auto;margin-right:-8px;padding-right:8px}
  .tab-section{display:none}
  /* Jornada (timeline no modal) */
  .journey-head{margin-top:18px;display:flex;justify-content:flex-end}
  #journey{margin-top:12px;max-height:340px;overflow:auto}
  .tl{position:relative;margin:0;padding:2px 0 2px 4px;list-style:none}
  .tl-item{position:relative;padding:0 0 14px 26px;border-left:2px solid var(--border)}
  .tl-item:last-child{border-left-color:transparent}
  .tl-dot{position:absolute;left:-7px;top:2px;width:12px;height:12px;border-radius:50%;background:var(--blue);border:2px solid #fff;box-shadow:0 0 0 1px var(--border)}
  .tl-item.k-lead .tl-dot,.tl-item.k-form .tl-dot{background:var(--orange)}
  .tl-item.k-event .tl-dot{background:var(--green)}
  .tl-time{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
  .tl-main{font-size:13px;font-weight:600;color:var(--text);margin-top:1px}
  .tl-sub{font-size:12px;color:var(--muted);word-break:break-word}
  .tl-kind{display:inline-block;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--blue);margin-right:6px}
  @media(max-width:1180px){.overview-modules{grid-template-columns:repeat(3,minmax(0,1fr))}}
  @media(max-width:980px){body{padding-left:76px}.tabs{width:76px;padding:12px 9px}.side-mark{padding:6px 4px 12px}.side-mark .brand{font-size:0}.side-mark .brand:before{content:"IC";font-size:18px}.side-mark small,.tab .txt{display:none}.tab{justify-content:center;padding:12px 8px}.tab .ico{width:28px;height:28px}.overview-grid,.lead-visual-grid,.camp-grid{grid-template-columns:1fr}.metric-strip{grid-template-columns:repeat(2,minmax(0,1fr))}.dash-hero{align-items:flex-start;flex-direction:column}.hero-meta{justify-content:flex-start}.clarity-frame-wrap{height:calc(100vh - 210px);min-height:650px}}
  @media(max-width:760px){.grid,.traffic-top,.signal-grid{grid-template-columns:1fr}.overview-modules{grid-template-columns:1fr}.wrap{padding:18px 16px}header{padding:12px 16px}.controls{width:100%}.controls select{max-width:100%}
    .am-head{display:none}.am-row{grid-template-columns:28px minmax(0,1fr) repeat(2,minmax(56px,1fr));row-gap:9px}.am-row .am-go{display:none}.am-row .am-main{grid-column:2/-1}.am-levels{width:100%}.am-level{flex:1;justify-content:center}}
</style>
</head>
<body>
<header>
  <div class="logo">Inspira<span class="o">Cred</span><small>Analytics</small></div>
  <div class="controls">
    <div class="msel" id="pageWrap">
      <button type="button" id="pageBtn" title="Filtro de página — dá para marcar mais de uma">Página: todas ▾</button>
      <div class="msel-panel" id="pagePanel" style="display:none">
        <div class="msel-actions">
          <button type="button" id="pageAll" title="Sem filtro de página">Todas</button>
          <button type="button" id="pageCapt" title="Só as páginas que capturam lead">Só captação</button>
        </div>
        <div id="pageList"></div>
        <div class="msel-apply"><small>Marque as opções</small><button type="button" data-msel-apply="page">Aplicar</button></div>
      </div>
    </div>
    <div class="msel" id="srcWrap">
      <button type="button" id="srcBtn" title="Filtro de origem — dá para marcar mais de uma. Vale para o dashboard inteiro.">Origem: Meta Ads ▾</button>
      <div class="msel-panel" id="srcPanel" style="display:none">
        <div class="msel-actions">
          <button type="button" id="srcAll" title="Sem filtro de origem">Todas</button>
          <button type="button" id="srcOnlyMeta" title="Seleciona as origens Meta do periodo">So Meta</button>
        </div>
        <div id="srcList"></div>
        <div class="msel-apply"><small>Marque as opções</small><button type="button" data-msel-apply="src">Aplicar</button></div>
      </div>
    </div>
    <select id="rangeSel"><option value="7">Últimos 7 dias</option><option value="30" selected>Últimos 30 dias</option><option value="90">Últimos 90 dias</option><option value="custom">Período personalizado…</option></select>
    <span id="customRange" style="display:none;gap:6px;align-items:center">
      <input type="date" id="dateFrom" title="Data inicial">
      <span style="color:var(--muted);font-size:12px">até</span>
      <input type="date" id="dateTo" title="Data final">
    </span>
    <button id="refresh" title="Metricas agregadas atualizadas em ate 60 segundos; lista de leads em tempo real" class="primary">Atualizar</button>
    <button id="saveFilter" title="Guardar página, origem e período como padrão deste navegador">☆ Salvar filtro</button>
    <a href="/analytics/logout" class="btn-sm" style="text-decoration:none;display:inline-flex;align-items:center">Sair</a>
    <button id="openPage" title="Abrir a página selecionada em nova aba">Abrir página ↗</button>
  </div>
</header>
<div class="tabs">
  <div class="side-mark"><div class="brand">Inspira<span>Cred</span></div><small>Analytics</small></div>
  <button class="tab" id="tabbtn-overview" onclick="showTab('overview')"><span class="ico">▦</span><span class="txt">Visão geral</span></button>
  <button class="tab" id="tabbtn-leads" onclick="showTab('leads')"><span class="ico">◉</span><span class="txt">Leads</span></button>
  <button class="tab" id="tabbtn-campaigns" onclick="showTab('campaigns')"><span class="ico">↗</span><span class="txt">Campanhas</span></button>
  <button class="tab" id="tabbtn-b2c" onclick="showTab('b2c')"><span class="ico">⇣</span><span class="txt">Funil B2C</span></button>
  <button class="tab" id="tabbtn-heatmap" onclick="showTab('heatmap')"><span class="ico">⌖</span><span class="txt">Mapa de calor</span></button>
  <button class="tab" id="tabbtn-health" onclick="showTab('health')"><span class="ico">✓</span><span class="txt">Saúde do tracking</span></button>
</div>
<div class="wrap">
  <div class="scope" id="scope"></div>

  <section class="tab-section" id="tab-b2c" style="display:none">
    <div class="dash-hero"><div><h1>Funil B2C</h1><p>Movimentações dos negócios de garantia de imóvel nas etapas do CRM no período selecionado.</p></div></div>
    <label>Período <select id="b2cRange"><option value="7">Últimos 7 dias completos</option><option value="30" selected>Últimos 30 dias completos</option></select></label>
    <p id="b2cStatus" role="status" aria-live="polite" class="hint"></p>
    <div id="b2cResult" hidden>
      <div class="kpis metric-strip" id="b2cKpis"></div>
      <div class="card">
        <div class="h2row"><h2>Etapas do CRM</h2><label>Campanha <select id="b2cCampaign"></select></label></div>
        <p class="hint">Cada negócio conta uma vez por etapa no período. A última coluna mostra, entre os que chegaram à etapa, quantos passaram antes pela coluna anterior, inclusive em meses anteriores.</p>
        <div style="overflow-x:auto"><table><thead><tr><th>Etapa</th><th>Entraram na etapa</th><th>% dos movimentados</th><th>% com passagem anterior</th></tr></thead><tbody id="b2cStages"></tbody></table></div>
      </div>
      <div class="card" style="margin-top:16px">
        <div class="h2row"><h2>Avanço por campanha</h2><label>Etapa <select id="b2cCompare"></select></label></div>
        <p class="hint">Os avanços incluem negócios captados antes do período selecionado.</p>
        <div style="overflow-x:auto"><table><thead><tr><th>Campanha</th><th>Negócios movimentados</th><th>Entraram na etapa</th><th>% dos movimentados</th><th>% com passagem anterior</th></tr></thead><tbody id="b2cCampaignRows"></tbody></table></div>
      </div>
    </div>
  </section>

  <section class="tab-section" id="tab-overview">
    <div class="dash-hero">
      <div>
        <span class="dash-eyebrow">Dashboard</span>
        <h1>Olá, InspiraCred 👋</h1>
        <p>Acompanhe leads, conversões e qualidade do funil em uma visão executiva.</p>
      </div>
      <div class="hero-meta" id="overviewMeta"></div>
    </div>
    <div class="kpis metric-strip" id="kpis"></div>
    <div class="overview-modules" id="overviewModules"></div>
    <div class="overview-grid">
      <div class="overview-stack">
        <div class="card">
          <div class="h2row"><h2>Desempenho ao longo do tempo</h2><span class="hint">visitantes x leads</span></div>
          <div class="chart-box chart-tall"><canvas id="dailyChart"></canvas></div>
        </div>
        <div class="card">
          <div class="h2row"><h2>Sinais de conversão</h2><span class="hint">leitura executiva do funil</span></div>
          <div id="overviewEvents"></div>
        </div>
      </div>
      <div class="overview-side">
        <div class="card"><h2>Funil de conversão</h2><div id="funnel"></div><p class="hint" id="funnelNote" style="display:none;margin:10px 0 0;line-height:1.5"></p></div>
        <div class="card donut-card">
          <div class="h2row"><h2>Campanhas que mais trazem lead</h2><span class="hint" id="topCampHint"></span></div>
          <div class="donut-wrap"><canvas id="campMixChart"></canvas></div>
          <div id="overviewTopCamps"></div>
        </div>
      </div>
    </div>
  </section>

  <section class="tab-section" id="tab-leads">
    <div class="kpis" id="leadKpis"></div>
    <div class="card">
      <div class="h2row"><h2 id="leadsTitle">Mesa de leads</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn-sm" id="criteriaBtn">? Critérios de qualificação</button>
          <button class="btn-sm" id="csvBtn">Baixar CSV</button>
        </div>
      </div>
      <div class="filterbar">
        <label style="display:flex;align-items:center;gap:8px">Filtrar por classificação
          <span class="msel" id="kindWrap">
            <button type="button" id="kindBtn" title="Classificação do lead — dá para marcar mais de uma">Classificação: todas ▾</button>
            <span class="msel-panel" id="kindPanel" style="display:none">
              <span class="msel-actions">
                <button type="button" id="kindAll" title="Sem filtro de classificação">Todas</button>
                <button type="button" id="kindConv" title="Classificações comerciais qualificadas no sistema interno">Só qualificados</button>
              </span>
              <span id="kindList"></span>
              <span class="msel-apply"><small>Marque as opções</small><button type="button" data-msel-apply="kind">Aplicar</button></span>
            </span>
          </span>
        </label>
        <div class="filter-note">A tabela junta todos os leads capturados. A classificação é calculada na Cloudflare: faixa mínima gera Lead; faixa superior gera Lead e LeadQualificado.</div>
      </div>
      <div class="table-scroll"><div id="leads"></div></div>
    </div>
    <div class="lead-visual-grid" style="margin-top:18px">
      <div class="card donut-card">
        <div class="h2row"><h2>Leads por tipo</h2><span class="hint" id="leadTypeHint"></span></div>
        <div class="donut-wrap"><canvas id="leadTypeChart"></canvas></div>
        <div class="legend-list" id="leadTypeLegend"></div>
      </div>
      <div class="card">
        <div class="h2row"><h2>Entrega por destino</h2><span class="hint">RD, Meta Lead e LeadQualificado</span></div>
        <div id="leadDeliveryBars"></div>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>Vendas do CRM</h2><span class="hint">Projeto Piloto → Crédito Liberado → Meta Purchase</span></div>
      <div class="kpis" id="salesKpis"></div>
      <div id="salesRecent"></div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>Eventos enviados / registrados</h2><span class="hint">apoio técnico do período</span></div>
      <div class="kpis" id="eventKpis"></div>
      <div id="eventSummary"></div>
    </div>
  </section>

  <section class="tab-section" id="tab-campaigns">
    <div class="kpis metric-strip" id="campKpis"></div>
    <div class="camp-grid">
      <div class="card">
        <div class="h2row"><h2 id="campChartTitle">Visitas e leads por dia</h2><span class="hint" id="campChartHint"></span></div>
        <div class="chart-box chart-tall"><canvas id="campChart"></canvas></div>
      </div>
      <div class="card donut-card">
        <div class="h2row"><h2>Mix de origem</h2><span class="hint" id="campSourceHint"></span></div>
        <div class="donut-wrap"><canvas id="campSourceChart"></canvas></div>
        <div class="legend-list" id="campSourceLegend"></div>
      </div>
    </div>
    <div class="am-bar">
      <div class="am-crumb" id="campCrumb"></div>
      <div class="am-levels">
        <button class="am-level" id="lvl-campaign" onclick="setCampLevel('campaign')">Campanhas <b id="lvlnCampaign">0</b></button>
        <button class="am-level" id="lvl-adset" onclick="setCampLevel('adset')">Conjuntos <b id="lvlnAdset">0</b></button>
        <button class="am-level" id="lvl-ad" onclick="setCampLevel('ad')">Anúncios <b id="lvlnAd">0</b></button>
      </div>
    </div>
    <div class="card">
      <div class="h2row"><h2 id="campRowsTitle">Campanhas</h2><span class="hint" id="campRowsHint"></span></div>
      <div class="am-head"><span></span><span>Nome</span><span>Leads</span><span>Conversão</span><span>Gasto</span><span>CPL</span><span>Crédito total</span><span>Crédito médio</span><span>Qualificados</span><span>Taxa qualif.</span><span></span></div>
      <div id="campRows"></div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>Público dos leads</h2><span class="hint" id="campAudienceHint"></span></div>
      <div class="aud-grid" id="campAudience"></div>
      <p class="hint" style="display:block;margin:14px 0 0;line-height:1.5">Gasto, cliques e impressões vêm da Meta quando os secrets estão configurados. O público acima segue sendo o público real dos <b>nossos</b> leads, medido no nosso banco.</p>
    </div>
    <div class="traffic-top" style="margin-top:18px">
      <div class="card">
        <div class="h2row"><h2>Origem dos leads</h2><span class="hint" id="sourcesHint"></span></div>
        <div id="sourcesList"></div>
      </div>
      <div class="card">
        <div class="h2row"><h2>Tráfego por página</h2><span class="hint">acessos do período</span></div>
        <div id="pagesSummary"></div>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>Cliques por página</h2><span class="hint">os elementos mais clicados em cada página</span></div>
      <div class="pages" id="pages"></div>
    </div>
  </section>

  <section class="tab-section" id="tab-heatmap">
    <div class="dash-hero clarity-hero">
      <div>
        <span class="dash-eyebrow">Microsoft Clarity</span>
        <h1>Mapa de calor e comportamento</h1>
        <p>Dashboard, gravações, mapas de calor e insights do projeto oficial da InspiraCred.</p>
      </div>
      <div class="clarity-actions">
        <a class="clarity-open" href="https://clarity.microsoft.com/projects/view/zf3gn4v6p5/heatmaps" target="_blank" rel="noopener noreferrer">Abrir no Microsoft Clarity ↗</a>
      </div>
    </div>
    <div class="clarity-meta" aria-label="Projeto conectado">
      <span><b>Projeto</b> InspiraCred</span>
      <span><b>ID</b> zf3gn4v6p5</span>
      <span><b>Domínio principal</b> nova.inspiracred.com.br</span>
    </div>
    <div class="card clarity-frame-card">
      <div class="clarity-frame-wrap">
        <div class="clarity-loading" id="clarityLoading">Carregando o Microsoft Clarity…</div>
        <iframe id="clarityFrame"
          title="Microsoft Clarity — projeto InspiraCred"
          data-src="https://clarity.microsoft.com/embed?project=zf3gn4v6p5&amp;lang=pt-br&amp;iframeRedirect=heatmaps"
          sandbox="allow-modals allow-forms allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-storage-access-by-user-activation"
          referrerpolicy="strict-origin-when-cross-origin"
          allow="clipboard-read; clipboard-write"
          loading="eager"></iframe>
      </div>
    </div>
    <div class="clarity-note"><b>Acesso seguro:</b> o conteúdo acima é servido pela Microsoft e exige login de uma conta com acesso ao projeto. A sessão não é copiada nem compartilhada pelo dashboard da InspiraCred. Se o navegador bloquear cookies de terceiros, use “Abrir no Microsoft Clarity”.</div>
  </section>

  <section class="tab-section" id="tab-health">
    <div class="dash-hero">
      <div>
        <h1 id="healthVerdict">Saúde do rastreamento</h1>
        <p id="healthSummary">Quanto dos seus leads chega inteiro no Meta e no RD.</p>
      </div>
      <div class="hero-meta" id="healthMeta"></div>
    </div>
    <div class="gauge-grid" id="healthGauges"></div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>O que está acontecendo</h2><span class="hint">tradução dos números acima</span></div>
      <div class="signal-grid" id="healthSignals"></div>
    </div>
    <div class="traffic-top" style="margin-top:18px">
      <div class="card">
        <div class="h2row"><h2>De onde veio o identificador do Meta</h2><span class="hint">quem salvou o cookie</span></div>
        <div id="healthFbp"></div>
      </div>
      <div class="card">
        <div class="h2row"><h2>Navegador dos leads</h2><span class="hint">onde eles preencheram</span></div>
        <div id="healthBrowser"></div>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="h2row"><h2>Robôs barrados</h2><span class="hint">crawlers que NÃO foram enviados à CAPI</span></div>
      <div id="healthBots"></div>
    </div>
  </section>
</div>

<div class="modal-bg" id="criteriaModal">
  <div class="modal" style="max-width:560px">
    <button class="close" id="criteriaClose">&times;</button>
    <h3>Critérios de qualificação</h3>
    <div class="chip">as mesmas regras do site e do servidor</div>
    <div class="modal-scroll" id="criteriaBody"></div>
  </div>
</div>

<div class="modal-bg" id="leadModal">
  <div class="modal">
    <button class="close" id="modalClose">&times;</button>
    <h3 id="modalName">Lead</h3>
    <div class="chip" id="modalDate"></div>
    <div class="modal-scroll">
      <dl id="modalBody"></dl>
      <div class="journey-head"><button class="btn-sm" id="journeyBtn">Ver jornada ↓</button></div>
      <div id="journey"></div>
    </div>
  </div>
</div>

<script>
var dailyChart=null, sourceChart=null, leadTypeChart=null, lastLeads=[], lastAllLeads=[], activeTab="overview";
var PAGE_LABELS={landing_page:"Simulação",home_institucional:"Site institucional",home_equity_lp:"Home Equity",home_equity_form:"Typeform",contador_aquisicao_lp:"Contadores — Aquisição",parceiros_lp:"Programa de parceiros",link_bio:"Link na bio",obrigado_simulacao:"Obrigado · Simulação",obrigado_home_equity:"Obrigado · Home Equity",obrigado_formulario:"Obrigado · Typeform",obrigado_auto:"Obrigado · Auto",obrigado_nao_elegivel:"Obrigado · Não elegível",obrigado_home:"Obrigado · Site institucional",obrigado_home_nao_elegivel:"Obrigado · Site institucional não elegível",other:"Outras"};
var LEAD_KIND_LABELS={home_equity:"Lead",institucional:"Lead site institucional",home_equity_mql:"MQL",baixo_valor:"Lead desqualificado",auto:"Lead automotivo",descarte:"Banco de dados (sem imóvel/veículo)",rural:"Imóvel rural",parceiro:"Cadastro de parceiro"};
var PAGE_URLS={obrigado_home:"https://nova.inspiracred.com.br/obrigado/home/",obrigado_home_nao_elegivel:"https://nova.inspiracred.com.br/obrigado/home-nao-elegivel/",landing_page:"https://nova.inspiracred.com.br/",home_institucional:"https://nova.inspiracred.com.br/home/",home_equity_lp:"https://nova.inspiracred.com.br/homeequity/",home_equity_form:"https://nova.inspiracred.com.br/formulario/",contador_aquisicao_lp:"https://nova.inspiracred.com.br/contadores/",parceiros_lp:"https://nova.inspiracred.com.br/parceiros/",link_bio:"https://links.inspiracred.com.br/",obrigado_simulacao:"https://nova.inspiracred.com.br/obrigado/simulacao/",obrigado_home_equity:"https://nova.inspiracred.com.br/obrigado/home-equity/",obrigado_formulario:"https://nova.inspiracred.com.br/obrigado/formulario/",obrigado_auto:"https://nova.inspiracred.com.br/obrigado/auto/",obrigado_nao_elegivel:"https://nova.inspiracred.com.br/obrigado/nao-elegivel/"};
var CHART_PALETTE=["#f97316","#0b2d72","#10b981","#f59e0b","#3b82f6","#8b5cf6","#ec4899"];
var META_SOURCES=["meta_ads","fb","ig","facebook","instagram"];
function isMetaSourceValue(v){return META_SOURCES.indexOf(String(v||"").toLowerCase())>-1||/meta|facebook|instagram/i.test(String(v||""));}
function sourceLabel(v){var s=String(v||"");var m={meta_ads:"Meta Ads",fb:"Facebook",ig:"Instagram",facebook:"Facebook",instagram:"Instagram",direto:"Direto"};return m[s]||s;}
function selectedLooksMeta(list){return list&&list.length&&list.every(isMetaSourceValue);}
function metaSourceValues(){var opts=(MSEL.src&&MSEL.src.opts)||[];var vals=opts.map(function(o){return o.value}).filter(isMetaSourceValue);return vals.length?vals:META_SOURCES.slice();}
function sourceSelectionLabel(list){if(!list||!list.length)return "todas as origens";if(selectedLooksMeta(list))return "Meta";return list.map(function(v){return sourceLabel(v)}).join(", ");}
function pretty(n){return (n==null||n===""?"-":String(n))}
function label(p){return PAGE_LABELS[p]||p}
function daysAgo(n){return new Date(Date.now()-n*864e5).toISOString().slice(0,10)}
function brl(v){if(v==null)return"-";return "R$ "+Number(v).toLocaleString("pt-BR")}
function brlKpi(v){
  if(v==null||v==="")return {short:"-",full:"-"};
  v=Number(v||0);
  var full=brl(v);
  var abs=Math.abs(v), short=full;
  if(abs>=1e9)short="R$ "+(v/1e9).toLocaleString("pt-BR",{maximumFractionDigits:2})+" bi";
  else if(abs>=1e6)short="R$ "+(v/1e6).toLocaleString("pt-BR",{maximumFractionDigits:2})+" mi";
  else if(abs>=1e3)short="R$ "+(v/1e3).toLocaleString("pt-BR",{maximumFractionDigits:1})+" mil";
  return {short:short,full:full};
}
function pct(a,b){return b?Math.round((a/b)*100):0}
/* ---- Filtro multi-seleção (genérico) ----
   Um só componente serve origem, página e classificação. O estado de cada filtro é
   uma LISTA de valores; lista vazia = TODAS as opções (sem filtro). Vai pro servidor
   como "chave=a,b,c" e o params() do backend quebra na vírgula e monta um IN.
   Só aplica QUANDO O PAINEL FECHA e se a seleção mudou — aplicar a cada checkbox
   faria 3 rodadas de request só pra marcar 3 opções.
   ⚠️ Este bloco vive dentro do DASHBOARD_HTML, que é template string: nada de crase
   nem de cifrão-chave nos comentários, senão a string termina no meio. */
var MSEL={};
function mselInit(id,cfg){
  MSEL[id]={sel:(cfg.inicial||[]).slice(),opts:cfg.opts||[],rotulo:cfg.rotulo,
            vazio:cfg.vazio||"todas",onApply:cfg.onApply,snap:null,fixo:!!cfg.fixo};
  var btn=document.getElementById(id+"Btn"), pan=document.getElementById(id+"Panel");
  if(!btn||!pan)return;
  btn.addEventListener("click",function(e){e.stopPropagation();mselToggle(id);});
  pan.addEventListener("click",function(e){e.stopPropagation();});
  mselLabel(id);
}
function mselList(id){return (MSEL[id]&&MSEL[id].sel||[]).slice()}
function mselValue(id){var s=mselList(id);return s.length?s.join(","):"all"}
function mselSet(id,lista){var m=MSEL[id];if(!m)return;m.sel=(lista||[]).slice();mselLabel(id);mselRender(id);}
// opts = [{value,label,n}] — n é opcional (contagem exibida à direita)
function mselSetOptions(id,opts){
  var m=MSEL[id]; if(!m)return;
  m.opts=opts||[];
  // descarta o que foi marcado mas sumiu do período: senão o filtro zera tudo em
  // silêncio e parece que o dashboard quebrou
  if(!m.fixo){
    var validos={}; m.opts.forEach(function(o){validos[o.value]=1});
    m.sel=m.sel.filter(function(v){return validos[v]});
  }
  mselLabel(id); mselRender(id);
}
function mselLabel(id){
  var m=MSEL[id], b=document.getElementById(id+"Btn"); if(!m||!b)return;
  var n=m.sel.length, txt;
  if(n===0)txt=m.vazio;
  else if(n===1){var o=m.opts.filter(function(x){return x.value===m.sel[0]})[0];txt=o?o.label:m.sel[0];}
  else if(id==="src"&&selectedLooksMeta(m.sel))txt="Meta";
  else txt=n+" selecionadas";
  b.textContent=m.rotulo+": "+txt+" ▾";
  b.title=n?(m.rotulo+": "+m.sel.join(", ")):("Sem filtro de "+m.rotulo.toLowerCase());
}
function mselRender(id){
  var m=MSEL[id], box=document.getElementById(id+"List"); if(!m||!box)return;
  if(!m.opts.length){box.innerHTML='<div class="msel-empty">Nada no período.</div>';return;}
  box.innerHTML=m.opts.map(function(o){
    var on=m.sel.indexOf(o.value)>-1;
    return '<label class="msel-opt"><input type="checkbox" value="'+esc(o.value)+'"'+(on?" checked":"")+'>'+
      '<span>'+esc(o.label)+'</span>'+(o.n!=null?'<span class="n">'+o.n+'</span>':'')+'</label>';
  }).join("");
  box.querySelectorAll("input").forEach(function(cb){
    cb.addEventListener("change",function(){
      var i=m.sel.indexOf(cb.value);
      if(cb.checked&&i<0)m.sel.push(cb.value); else if(!cb.checked&&i>-1)m.sel.splice(i,1);
      mselLabel(id);
    });
  });
}
function mselToggle(id,open){
  var m=MSEL[id]; if(!m)return;
  var p=document.getElementById(id+"Panel"), b=document.getElementById(id+"Btn");
  if(!p||!b)return;
  var aberto=p.style.display!=="none";
  if(open===undefined)open=!aberto;
  if(open===aberto)return;
  p.style.display=open?"":"none";
  b.classList.toggle("on",open);
  if(open){m.snap=mselValue(id);mselRender(id);}
  else if(m.snap!==null&&m.snap!==mselValue(id)&&m.onApply)m.onApply();
}
function mselCloseAll(){Object.keys(MSEL).forEach(function(id){mselToggle(id,false)});}

/* Atalhos de cada filtro (origem/página/classificação): sempre uma lista de valores. */
function mselAtalho(id,lista){mselSet(id,lista);mselToggle(id,false);}

function currentPage(){return mselValue("page")}
function currentPageList(){return mselList("page")}
function currentSrcList(){return mselList("src")}
function currentSrc(){return mselValue("src")}
function badge(s){if(s==="ok")return '<span class="pill ok">entregue</span>';if(s==="nao_aplicavel")return '<span class="pill wait">não se aplica</span>';if(s==="nao_enviado")return '<span class="pill wait">não enviado</span>';if(s==="bot_skip")return '<span class="pill wait">robô barrado</span>';if(s==null||s==="")return '<span class="pill wait">pendente</span>';return '<span class="pill err">'+pretty(s)+'</span>';}

function showTab(name){
  activeTab=name;
  ["overview","leads","campaigns","b2c","heatmap","health"].forEach(function(t){
    document.getElementById("tab-"+t).style.display=(t===name)?"block":"none";
    document.getElementById("tabbtn-"+t).classList.toggle("active",t===name);
  });
  var leavingB2C=document.body.classList.contains("view-b2c")&&name!=="b2c";
  document.body.classList.toggle("view-b2c",name==="b2c");
  if(leavingB2C)loadAll();
  if(name==="b2c")loadB2CFunnel(false);
  if(name==="heatmap")loadClarityEmbed();
  setTimeout(function(){if(dailyChart){try{dailyChart.resize()}catch(e){}}},30);
}

function loadClarityEmbed(){
  var frame=document.getElementById("clarityFrame");
  if(!frame||frame.getAttribute("src"))return;
  var loading=document.getElementById("clarityLoading");
  frame.addEventListener("load",function(){if(loading)loading.classList.add("is-ready");},{once:true});
  frame.setAttribute("src",frame.getAttribute("data-src"));
}

function setLoading(on){var b=document.getElementById("refresh");b.disabled=on;b.textContent=on?"Atualizando…":"Atualizar";}
// "Abrir página ↗" só faz sentido quando UMA página está selecionada.
function updateOpenBtn(){
  var b=document.getElementById("openPage"), l=currentPageList();
  b.style.display=(l.length===1&&PAGE_URLS[l[0]])?"":"none";
}
/* Período: 7/30/90 dias ou intervalo escolhido à mão. Devolve {start,end,rotulo}. */
function currentRange(){
  var v=document.getElementById("rangeSel").value;
  if(v==="custom"){
    var de=document.getElementById("dateFrom").value, ate=document.getElementById("dateTo").value;
    var hoje=new Date().toISOString().slice(0,10);
    if(!de&&!ate)return {start:daysAgo(29),end:hoje,rotulo:"últimos 30 dias"};
    if(!de)de=ate; if(!ate)ate=hoje;
    if(de>ate){var t=de;de=ate;ate=t;}   // datas invertidas: corrige em vez de zerar tudo
    return {start:de,end:ate,rotulo:de+" a "+ate};
  }
  return {start:daysAgo(parseInt(v)-1),end:new Date().toISOString().slice(0,10),rotulo:"últimos "+v+" dias"};
}

var b2cLoad=null, b2cSnapshot=null, b2cData=null;
function b2cPercent(n,d){return d?(100*n/d).toLocaleString("pt-BR",{minimumFractionDigits:1,maximumFractionDigits:1})+"%":"—";}
function b2cSum(groups,length){
  return groups.reduce(function(acc,row){
    acc.entered+=row.entered;
    acc.moved+=row.moved;
    row.reached.forEach(function(n,i){acc.reached[i]+=n;acc.fromPrevious[i]+=row.fromPrevious[i];});
    return acc;
  },{entered:0,moved:0,reached:Array(length).fill(0),fromPrevious:Array(length).fill(0)});
}
function b2cStageIndex(stages,label){
  return stages.findIndex(function(stage){
    return stage.name.normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase().trim().startsWith(label);
  });
}
async function loadB2CFunnel(force){
  if(b2cLoad)return;
  if(b2cSnapshot&&!force){showB2CWindow();return;}
  var status=document.getElementById("b2cStatus");
  status.textContent="Carregando resumo do CRM…";
  b2cLoad=fetch("${API}/b2c-funnel",{cache:"no-store"}).then(async function(response){
    var data=await response.json();
    if(!response.ok)throw Error(data.error);
    b2cSnapshot=data;
    showB2CWindow();
  }).catch(function(error){
    var message=error.message==="b2c_snapshot_pending"
      ?"O primeiro resumo do CRM ainda está sendo preparado."
      :"Não foi possível carregar o resumo do CRM. Tente novamente.";
    if(b2cSnapshot){
      showB2CWindow();
      status.textContent+=" · "+message;
    }else{
      status.textContent=message;
    }
  }).finally(function(){b2cLoad=null;});
}
function showB2CWindow(){
  if(!b2cSnapshot)return;
  var days=document.getElementById("b2cRange").value;
  var period=b2cSnapshot.windows[days], stages=b2cSnapshot.stages;
  b2cData={stages:stages,groups:period.groups};
  var campaign=document.getElementById("b2cCampaign"), compare=document.getElementById("b2cCompare");
  var previousCampaign=period.groups.findIndex(function(row){return row.name===campaign.dataset.selected;});
  var previousStage=stages.findIndex(function(stage){return stage.id===compare.dataset.selected;});
  campaign.innerHTML='<option value="">Todas as campanhas</option>'+period.groups.map(function(row,i){
    return '<option value="'+i+'">'+esc(row.name)+'</option>';
  }).join("");
  campaign.value=previousCampaign>=0?String(previousCampaign):"";
  compare.innerHTML=stages.map(function(stage,i){
    return '<option value="'+i+'">'+esc(stage.name)+'</option>';
  }).join("");
  compare.value=String(previousStage>=0?previousStage:Math.max(0,b2cStageIndex(stages,"analise inicial")));
  var date=function(value){return value.split("-").reverse().join("/");};
  var refreshed=new Date(b2cSnapshot.generatedAt).toLocaleString("pt-BR",{timeZone:"America/Sao_Paulo"});
  document.getElementById("b2cStatus").textContent=date(period.start)+" a "+date(period.end)+
    " · Atualizado em "+refreshed+" (Brasília)";
  document.getElementById("b2cResult").hidden=false;
  renderB2CFunnel();
}
function renderB2CFunnel(){
  if(!b2cData)return;
  var select=document.getElementById("b2cCampaign"), stages=b2cData.stages, groups=b2cData.groups;
  var selected=select.value===""?null:groups[Number(select.value)];
  select.dataset.selected=selected?selected.name:"";
  var data=selected||b2cSum(groups,stages.length), base=data.moved;
  var stageCount=function(label){return data.reached[b2cStageIndex(stages,label)];};
  document.getElementById("b2cKpis").innerHTML=[["Negócios novos",data.entered],
    ["Reuniões agendadas",stageCount("reuniao agendada")],["Análise inicial",stageCount("analise inicial")],
    ["Crédito liberado",stageCount("credito liberado")]].map(function(item){
    return '<div class="kpi"><div class="label">'+item[0]+'</div><div class="val">'+(item[1]==null?"—":pretty(item[1]))+'</div></div>';
  }).join("");
  document.getElementById("b2cStages").innerHTML=stages.map(function(stage,i){
    var reached=data.reached[i],previous=data.fromPrevious[i];
    return '<tr><td>'+esc(stage.name)+'<div class="b2c-meter" aria-hidden="true"><span style="width:'+(base?100*reached/base:0)+'%"></span></div></td><td>'+pretty(reached)+'</td><td>'+b2cPercent(reached,base)+'</td><td>'+(i&&reached?b2cPercent(previous,reached)+' <small>('+pretty(previous)+'/'+pretty(reached)+')</small>':"—")+'</td></tr>';
  }).join("");
  var compare=document.getElementById("b2cCompare"), stage=Number(compare.value);
  compare.dataset.selected=stages[stage].id;
  document.getElementById("b2cCampaignRows").innerHTML=groups.slice().sort(function(a,b){
    return b.reached[stage]-a.reached[stage]||b.moved-a.moved;
  }).map(function(row){
    var n=row.moved;
    var reached=row.reached[stage], previous=row.fromPrevious[stage];
    return '<tr><td>'+esc(row.name)+'</td><td>'+pretty(n)+'</td><td>'+pretty(reached)+'</td><td>'+b2cPercent(reached,n)+
      '</td><td>'+(stage?b2cPercent(previous,reached):"—")+'</td></tr>';
  }).join("")||'<tr><td colspan="5">Nenhum negócio B2C no período.</td></tr>';
}

function loadAll(){
  if(activeTab==="b2c"){loadB2CFunnel(false);return;}
  var r=currentRange();
  var page=currentPage(), pages=currentPageList();
  var src=currentSrc();
  var pageQ=(page&&page!=="all")?"&page="+encodeURIComponent(page):"";
  // o filtro global vai pro servidor em tudo que TEM origem gravada (leads/sessões).
  // /campaigns fica de fora de propósito: é dele que sai a lista de origens do seletor.
  var srcQ=(src&&src!=="all")?"&src="+encodeURIComponent(src):"";
  var qs="?start="+r.start+"&end="+r.end;
  updateOpenBtn();
  setLoading(true);
  var pgTxt=pages.length===0?"Todas as paginas":pages.length===1?label(pages[0]):pages.length+" paginas";
  var srcTxt=src==="all"?"todas as origens":sourceSelectionLabel(currentSrcList());
  var scopeTxt="Exibindo: <b>"+pgTxt+"</b> - "+r.rotulo+" - <b>"+esc(srcTxt)+"</b>";
  document.getElementById("scope").innerHTML=scopeTxt+' - <span style="color:var(--muted)">carregando...</span>';
  var p1=fetch("${API}/overview"+qs+pageQ+srcQ+"&_="+Date.now()).then(function(r){return r.json()}).then(function(d){render(d);renderTraffic(d);});
  // Origem é um filtro global: a aba Leads precisa respeitar o mesmo recorte das
  // métricas e campanhas. Sem isso, o botão dizia "dashboard inteiro", mas a tabela
  // continuava misturando tráfego pago e orgânico.
  var p2=fetch("${API}/leads"+qs+"&limit=5000"+pageQ+srcQ+"&_="+Date.now()).then(function(r){return r.json()}).then(renderLeads);
  var p3=fetch("${API}/campaigns"+qs+pageQ+"&_="+Date.now()).then(function(r){return r.json()}).then(renderCampaigns);
  var p4=fetch("${API}/sales"+qs+"&_="+Date.now()).then(function(r){return r.json()}).then(renderSales);
  var p5=fetch("${API}/health"+qs+pageQ+srcQ+"&_="+Date.now()).then(function(r){return r.json()}).then(renderHealth);
  if(hmPageLoaded)loadPageMap(); // mantém o mapa da página em sincronia com o período
  Promise.all([p1,p2,p3,p4,p5]).then(function(){
    document.getElementById("scope").innerHTML=scopeTxt+' · <span style="color:var(--green-ink)">atualizado às '+new Date().toLocaleTimeString("pt-BR")+'</span>';
  }).catch(function(e){console.error(e);document.getElementById("scope").innerHTML=scopeTxt+' · <span style="color:var(--red-ink)">erro ao carregar</span>';})
  .then(function(){setLoading(false);});
}

function render(d){
  var t=d.totals||{}, r=d.rates||{};
  var kinds=d.lead_kind_summary||[], byKind={};
  kinds.forEach(function(k){byKind[k.kind]=k;});
  var mql=(byKind.home_equity_mql&&byKind.home_equity_mql.n)||0;
  var desq=((byKind.baixo_valor&&byKind.baixo_valor.n)||0)+((byKind.descarte&&byKind.descarte.n)||0)+((byKind.rural&&byKind.rural.n)||0);
  var qualifRate=pct(mql,t.leads||0), desqRate=pct(desq,t.leads||0);
  document.getElementById("overviewMeta").innerHTML='<span class="chip">'+(d.page==="all"?"Todas as paginas":label(d.page||"all"))+'</span><span class="chip">'+(d.range?d.range.start+" -> "+d.range.end:"periodo atual")+'</span>';
  var filtrado=d.src&&d.src!=="all";
  var kpis=[
    [d.visits_from_sessions?"Visitas (sessoes)":"Visitas",pretty(t.visitors),t.sim_start!=null?pct(t.sim_start,t.visitors)+"% iniciaram simulacao":"no recorte atual"],
    ["Simulacoes iniciadas",t.sim_start!=null?pretty(t.sim_start):"-",t.sim_start!=null?"evento real do formulario":"origem ainda nao gravada"],
    ["Taxa de conversao",(r.visitor_to_lead||0)+"%",pretty(t.leads)+" leads / "+pretty(t.visitors)+" visitas"],
    ["Leads",pretty(t.leads),"captados no periodo"],
    ["Leads qualificados",pretty(mql),qualifRate+"% dos leads"],
    ["Desqualificacao",desqRate+"%",pretty(desq)+" leads desqualificados"]
  ];
  document.getElementById("kpis").innerHTML=kpis.map(function(k){return '<div class="kpi"><div class="label">'+k[0]+'</div><div class="val">'+k[1]+'</div><div class="sub"><b>'+k[2]+'</b></div></div>'}).join("");
  renderOverviewModules(d);
  renderFunnel([[filtrado?"Visitas da origem":"Visitas",t.visitors],["Simulacao iniciada",t.sim_start||0],["Leads",t.leads,pretty(mql)+" qualificados"]]);
  var fn=document.getElementById("funnelNote");
  if(fn){
    fn.innerHTML=filtrado
      ? 'Filtrado por <b>'+esc(sourceSelectionLabel(d.src||[]))+'</b>. Visitas vem da sessao do servidor; simulacao iniciada e medida no evento do formulario'+
        (d.events_src_since?' desde <b>'+d.events_src_since.split("-").reverse().join("/")+'</b>':' a partir do ultimo deploy')+
        ' - antes disso ela nao aparece neste recorte.'
      : '';
    fn.style.display=filtrado?"block":"none";
  }
  renderEventSummary(d);
  renderOverviewTopCamps();
  var dl=d.daily||[]; drawLine("dailyChart",dl.map(function(x){return x.d.slice(5)}),dl.map(function(x){return x.v}),dl.map(function(x){return x.l||0}));
}

function renderOverviewModules(d){
  var box=document.getElementById("overviewModules");
  if(box){box.style.display="none";box.innerHTML="";}
}

function eventLabel(name){
  var m={
    simulation_start:"Simulação iniciada",
    simulation_complete:"Simulação concluída",
    section_view:"Seção visualizada",
    scroll_depth:"Profundidade de scroll",
    CompleteRegistration:"CompleteRegistration",
    Lead:"Lead"
  };
  return m[name]||name;
}

function signalCards(rows,max){
  max=max||Math.max.apply(null,rows.map(function(x){return x.n||0}).concat([1]));
  return '<div class="signal-grid">'+rows.map(function(x){
    var w=Math.max(4,Math.round((x.n||0)/max*100));
    return '<div class="signal-card '+(x.hot?'hot':'')+'">'+
      '<div class="top"><span class="name">'+esc(x.name)+'</span><span class="num">'+(x.disp!=null?esc(x.disp):pretty(x.n))+'</span></div>'+
      '<div class="sub">'+x.sub+'</div>'+
      '<div class="meter"><span style="width:'+w+'%"></span></div>'+
    '</div>';
  }).join("")+'</div>';
}

function renderEventSummary(d){
  var rows=d.events_summary||[];
  var kinds=d.lead_kind_summary||[];
  var byKind={};
  kinds.forEach(function(k){byKind[k.kind]=k;});
  var leadOk=kinds.reduce(function(a,k){return a+(k.kind==="home_equity"||k.kind==="home_equity_mql"?Number(k.meta_ok||0):0)},0);
  var internalMql=(byKind.home_equity_mql&&Number(byKind.home_equity_mql.n||0))||0;
  var qualifiedOk=(byKind.home_equity_mql&&Number(byKind.home_equity_mql.meta_ok||0))||0;
  var rdOk=kinds.reduce(function(a,k){return a+Number(k.rd_ok||0)},0);
  var metaEligible=kinds.reduce(function(a,k){return a+(k.kind==="home_equity"||k.kind==="home_equity_mql"?Number(k.n||0):0)},0);
  var metaPending=Math.max(0,metaEligible-leadOk);
  var kpis=[
    ["Meta Lead",pretty(leadOk),"eventos com entrega CAPI ok"],
    ["Meta LeadQualificado",pretty(qualifiedOk),"faixa superior com recibo CAPI ok"],
    ["Classificação MQL",pretty(internalMql),"faixa superior no D1, RD e Meta"],
    ["RD Station",pretty(rdOk),"leads enviados ao CRM"],
    ["Meta pendente/falha",pretty(metaPending),"sem recibo agregado confirmado"]
  ];
  document.getElementById("eventKpis").innerHTML=kpis.map(function(k){return '<div class="kpi"><div class="label">'+k[0]+'</div><div class="val">'+k[1]+'</div><div class="sub"><b>'+k[2]+'</b></div></div>'}).join("");
  var t=d.totals||{};
  var desq=((byKind.baixo_valor&&byKind.baixo_valor.n)||0)+((byKind.descarte&&byKind.descarte.n)||0)+((byKind.rural&&byKind.rural.n)||0);
  var signalRows=[
    {name:"Simulacoes iniciadas",n:t.sim_start||0,sub:pct(t.sim_start||0,t.visitors||0)+"% das visitas comecaram a simulacao",hot:true},
    {name:"Leads captados",n:t.leads||0,sub:pct(t.leads||0,t.visitors||0)+"% das visitas viraram lead",hot:true},
    {name:"Leads qualificados",n:internalMql,sub:pct(internalMql,t.leads||0)+"% classificados internamente como MQL"},
    {name:"Desqualificados",n:desq,sub:pct(desq,t.leads||0)+"% dos leads fora do perfil"}
  ];
  document.getElementById("overviewEvents").innerHTML=signalCards(signalRows);
  var leadRows=kinds.map(function(k){
    return {name:LEAD_KIND_LABELS[k.kind]||k.kind,n:k.n||0,sessions:k.rd_ok||0,type:"Conversão"};
  });
  var eventRows=rows.slice(0,8).map(function(e){return {name:eventLabel(e.event_name),n:e.n||0,sessions:e.sessions||0,type:e.event_type||"Evento"};});
  var all=leadRows.concat(eventRows);
  if(!all.length){
    document.getElementById("eventSummary").innerHTML='<div class="empty">Nenhum evento registrado no período.</div>';
    return;
  }
  var max=Math.max.apply(null,all.map(function(x){return x.n||0}).concat([1]));
  document.getElementById("eventSummary").innerHTML='<table class="sumtable"><thead><tr><th>Evento / conversão</th><th style="text-align:left">Tipo</th><th>Qtd.</th><th>Sessões / RD</th></tr></thead><tbody>'+
    all.map(function(x){return '<tr><td>'+esc(x.name)+'</td><td style="text-align:left;font-weight:500;color:var(--muted)">'+esc(x.type)+'</td><td class="num">'+pretty(x.n)+'</td><td class="num">'+pretty(x.sessions)+'</td></tr>';}).join("")+
    '</tbody></table>';
}

function renderSales(d){
  var k=document.getElementById("salesKpis"), recent=document.getElementById("salesRecent");
  if(!k||!recent)return;
  if(!d||d.pendente){
    k.innerHTML="";
    recent.innerHTML='<div class="empty">O histórico de vendas do RD ainda não está disponível neste ambiente.</div>';
    return;
  }
  var t=d.totals||{};
  var cards=[
    ["Crédito liberado",pretty(t.vendas||0),"vendas reconhecidas no Projeto Piloto"],
    ["Meta Purchase",pretty(t.meta_purchase_ok||0),"eventos aceitos pela Conversions API"],
    ["Vendas casadas",pretty(t.vendas_casadas||0),"ligadas ao lead original no D1"],
    ["Purchase pendente",pretty(t.meta_purchase_pendente||0),"sem envio, sem casamento ou com falha"]
  ];
  k.innerHTML=cards.map(function(x){return '<div class="kpi"><div class="label">'+x[0]+'</div><div class="val">'+x[1]+'</div><div class="sub"><b>'+x[2]+'</b></div></div>'}).join("");
  var rows=(d.recent||[]).filter(function(x){return Number(x.won)===1}).slice(0,10);
  if(!rows.length){recent.innerHTML='<div class="empty">Nenhum Crédito Liberado registrado no período.</div>';return;}
  var statusName=function(s){return s==="ok"?"Purchase entregue":s==="ignored_ineligible_lead"?"Lead não elegível":s==="no_matched_lead"?"Sem casamento no D1":s||"Pendente";};
  recent.innerHTML='<table class="sumtable"><thead><tr><th>Data</th><th style="text-align:left">Etapa</th><th style="text-align:left">Meta</th></tr></thead><tbody>'+rows.map(function(x){return '<tr><td>'+esc(x.received_at||"—")+'</td><td style="text-align:left">'+esc(x.stage||"—")+'</td><td style="text-align:left">'+esc(statusName(x.meta_status))+'</td></tr>';}).join("")+'</tbody></table>';
}

function eventBars(rows,max,emptyMsg){
  rows=rows||[];
  if(!rows.length)return '<div class="empty">'+emptyMsg+'</div>';
  max=max||Math.max.apply(null,rows.map(function(x){return x.n||0}).concat([1]));
  return '<div class="event-bars">'+rows.map(function(x){
    var w=Math.max(5,Math.round((x.n||0)/max*100));
    return '<div class="event-bar"><span class="name" title="'+esc(x.name)+'">'+esc(x.name)+'</span><span class="count">'+pretty(x.n)+'</span><span class="track"><span class="fill" style="width:'+w+'%"></span></span></div>';
  }).join("")+'</div>';
}

/* Antes aqui morava um donut de "atribuição" que, na prática, só dizia quanto era
   "direto" — não ajudava a decidir nada e ninguém entendia o nome. Trocado pelo
   ranking das CAMPANHAS que mais trazem lead, com conversão e crédito. Os dados vêm
   do /api/campaigns (mesmo carregamento da aba Campanhas), por isso o renderCampaigns
   chama esta função de novo quando os dados chegam. */
function renderOverviewTopCamps(){
  var box=document.getElementById("overviewTopCamps");
  var hint=document.getElementById("topCampHint");
  if(!box)return;
  if(!campData||!campData.rows){box.innerHTML='<div class="empty">Carregando campanhas…</div>';return;}
  var map={},visits={};
  campData.rows.forEach(function(r){
    map[r.camp]=map[r.camp]||{leads:0,mql:0,valor:0};
    map[r.camp].leads+=Number(r.leads||0);
    map[r.camp].mql+=Number(r.mql||0);
    map[r.camp].valor+=Number(r.valor||0);
  });
  (campData.visits||[]).forEach(function(r){ visits[r.camp]=(visits[r.camp]||0)+Number(r.n||0); });
  var keys=Object.keys(map).sort(function(a,b){return map[b].leads-map[a].leads}).slice(0,5);
  var totalLeads=Object.keys(map).reduce(function(a,k){return a+map[k].leads},0);
  hint.textContent=totalLeads?(totalLeads+" leads no período"):"";
  if(!keys.length){box.innerHTML='<div class="empty">Nenhum lead com campanha identificada no período.</div>';return;}
  // rosca com a fatia de cada campanha + legenda com leads e conversão
  var nomeCamp=function(k){return (k==="(sem campanha)")?"Sem campanha (direto/orgânico)":k;};
  drawDonut("campMixChart",keys.map(nomeCamp),keys.map(function(k){return map[k].leads}));
  box.innerHTML='<div class="legend-list">'+keys.map(function(k,i){
    var m=map[k], v=visits[k]||0;
    return '<div class="legend-item">'+
      '<span class="legend-dot" style="background:'+CHART_PALETTE[i%CHART_PALETTE.length]+'"></span>'+
      '<span class="name" title="'+esc(nomeCamp(k))+'">'+esc(nomeCamp(k))+'</span>'+
      '<span class="num">'+m.leads+' · '+pct(m.leads,totalLeads)+'%'+(v?' <small style="color:var(--muted)">('+pct(m.leads,v)+'% conv.)</small>':'')+'</span>'+
    '</div>';
  }).join("")+'</div>'+
  '<button class="btn-sm" style="margin-top:10px" onclick="showTab(&quot;campaigns&quot;)">Ver todas as campanhas →</button>';
}

function renderOverviewSources(rows){
  rows=rows||[];
  var hint=document.getElementById("overviewSourcesHint");
  var legend=document.getElementById("overviewSourcesLegend");
  if(!hint||!legend)return;
  var total=rows.reduce(function(a,x){return a+(x.n||0)},0);
  var direct=rows.reduce(function(a,x){return a+((!x.source||x.source==="direto")?Number(x.n||0):0)},0);
  var withUtm=Math.max(0,total-direct);
  hint.textContent=total?(total+(total===1?" lead":" leads")+" · "+pct(direct,total)+"% sem UTM"):"";
  if(!rows.length){
    legend.innerHTML='<div class="empty">Nenhuma fonte de lead no período.</div>';
    drawDonut("sourceChart",[],[]);
    return;
  }
  var sourceName=function(s){return (!s||s==="direto")?"Sem UTM / direto":s;};
  var labels=rows.slice(0,6).map(function(x){return sourceName(x.source)});
  var vals=rows.slice(0,6).map(function(x){return x.n||0});
  drawDonut("sourceChart",labels,vals);
  var list=rows.slice(0,6).map(function(x,i){
    var color=CHART_PALETTE[i%CHART_PALETTE.length];
    var nm=sourceName(x.source);
    return '<div class="legend-item"><span class="legend-dot" style="background:'+color+'"></span><span class="name" title="'+esc(nm)+'">'+esc(nm)+'</span><span class="num">'+pretty(x.n)+' · '+pct(x.n,total)+'%</span></div>';
  }).join("");
  legend.innerHTML=list+
    '<div class="source-mix">'+
      '<div class="mini"><span>Com UTM</span><strong>'+pretty(withUtm)+'</strong><small>'+pct(withUtm,total)+'% rastreado por campanha</small></div>'+
      '<div class="mini"><span>Sem UTM</span><strong>'+pretty(direct)+'</strong><small>'+pct(direct,total)+'% entra como direto</small></div>'+
    '</div>'+
    (direct?'<div class="source-note"><b>Direto</b> não é uma campanha. É lead sem <b>utm_source</b> identificado — normalmente link sem UTM, acesso digitado, WhatsApp/Instagram sem parâmetro ou navegador escondendo a origem.</div>':'');
}

/* Funil de conversão com silhueta real: cada etapa é um trapézio que vai da própria
   largura até a largura da etapa seguinte, então as bordas se encontram e formam um
   funil contínuo. Nome e números ficam FORA da forma (nunca são cortados pelo clip). */
function renderFunnel(steps){
  var max=Math.max(1, steps[0][1]||0);
  var pctW=function(v){return Math.max(7, (v||0)/max*100);};
  document.getElementById("funnel").innerHTML=steps.map(function(s,i){
    var last=(i===steps.length-1);
    var wTop=pctW(s[1]), wBot=pctW(last?s[1]:steps[i+1][1]);
    var clip='polygon('+((100-wTop)/2).toFixed(2)+'% 0%,'+((100+wTop)/2).toFixed(2)+'% 0%,'+
             ((100+wBot)/2).toFixed(2)+'% 100%,'+((100-wBot)/2).toFixed(2)+'% 100%)';
    var prev=i>0?steps[i-1][1]:0;
    var conv=s[2]||(i>0?(prev?Math.round(((s[1]||0)/prev)*100)+"% do passo anterior":"—"):"base do funil");
    return '<div class="fn-row'+(last?' last':'')+'">'+
      '<div class="fn-name">'+s[0]+'</div>'+
      '<div class="fn-shape"><span class="tz" style="clip-path:'+clip+'"></span></div>'+
      '<div class="fn-stats"><span class="n">'+pretty(s[1])+'</span><span class="c">'+conv+'</span></div>'+
    '</div>';
  }).join("");
}

/* ---- Saúde do tracking (Fase B): resgate ITP, bots, cobertura de PII ---- */
/* ---- Saúde do tracking: medidores em vez de parede de número ----
   Cada anel responde UMA pergunta em português e já vem com o veredito (bom/atenção/
   ruim), pra não precisar saber o que é ITP ou Advanced Matching pra usar a aba. */
function gaugeCard(title,valuePct,inner,desc,verdictTxt,verdict){
  var color=verdict==="good"?"#10b981":(verdict==="warn"?"#f59e0b":"#ef4444");
  var deg=Math.max(0,Math.min(100,valuePct))*3.6;
  return '<div class="gauge">'+
    '<div class="ring" style="background:conic-gradient('+color+' '+deg+'deg,#eef0f3 0)">'+
      '<i><b>'+valuePct+'%</b><small>'+esc(inner)+'</small></i></div>'+
    '<h3>'+esc(title)+'</h3><p>'+desc+'</p>'+
    '<span class="verdict '+verdict+'">'+esc(verdictTxt)+'</span>'+
  '</div>';
}
function verdictOf(v,good,warn){return v>=good?"good":(v>=warn?"warn":"bad");}

function renderHealth(d){
  var t=(d&&d.totals)||{}, total=t.total||0;
  var g=document.getElementById("healthGauges"), sig=document.getElementById("healthSignals");
  var fbp=document.getElementById("healthFbp"), br=document.getElementById("healthBrowser"), bots=document.getElementById("healthBots");
  if(d&&d.pendente){
    document.getElementById("healthVerdict").textContent="Painel aguardando a migration 0008";
    document.getElementById("healthSummary").textContent="Rode o SQL 0008 no Console do D1 para ligar o diagnóstico de rastreamento.";
    g.innerHTML=''; sig.innerHTML=''; fbp.innerHTML=br.innerHTML=bots.innerHTML='';
    return;
  }
  // Rural e desqualificado ficam fora da Meta por regra; bots são barrados somente
  // quando a classificação seria elegível.
  var metaSkip=t.meta_skip||0, metaBot=t.meta_bot||0, metaNa=t.meta_na||0;
  var elegiveis=Math.max(0, total-metaBot-metaNa);
  var entrega=elegiveis?pct(t.meta_ok,elegiveis):100;
  var pii=Math.round((pct(t.com_email,total)+pct(t.com_telefone,total)+pct(t.com_nome,total))/3);
  var atrib=pct(t.com_fbclid,total);
  var limpo=total?100-pct(t.bots,total):100;

  var vEnt=verdictOf(entrega,85,60), vPii=verdictOf(pii,80,55), vAtr=verdictOf(atrib,50,20), vLimpo=verdictOf(limpo,95,85);
  var piores=[vEnt,vPii,vAtr,vLimpo];
  var geral=piores.indexOf("bad")>=0?"bad":(piores.indexOf("warn")>=0?"warn":"good");
  document.getElementById("healthVerdict").textContent=
    geral==="good"?"Rastreamento saudável":(geral==="warn"?"Rastreamento funcionando, com pontos de atenção":"Rastreamento com problema");
  document.getElementById("healthSummary").textContent=
    "De "+total+" lead"+(total===1?"":"s")+" no período, "+pretty(elegiveis)+" tiveram envio elegível para a Meta e "+
    pretty(t.meta_ok)+" tiveram recibo agregado confirmado pela CAPI. "+pretty(metaNa)+" não se aplicam por classificação e "+pretty(metaSkip)+" são legado sem envio.";
  document.getElementById("healthMeta").innerHTML=
    '<span class="chip">'+(d.page==="all"?"Todas as páginas":label(d.page||"all"))+'</span>'+
    '<span class="chip">'+(d.range?d.range.start+" → "+d.range.end:"")+'</span>';

  g.innerHTML=
    gaugeCard("Entrega no Meta",entrega,"dos elegíveis",
      "Dos leads válidos, tirando apenas robôs, quantos tiveram recibo agregado compatível na CAPI.",
      vEnt==="good"?"Entregando bem":(vEnt==="warn"?"Perdendo alguns":"Muita perda"),vEnt)+
    gaugeCard("Dados para casar a pessoa",pii,"de cobertura",
      "Média de e-mail, telefone e nome enviados. Quanto mais completo, maior a chance da Meta reconhecer quem é e dar o crédito da venda ao anúncio certo.",
      vPii==="good"?"Boa qualidade":(vPii==="warn"?"Dá pra melhorar":"Cobertura baixa"),vPii)+
    gaugeCard("Origem identificada",atrib,"com clique",
      "Leads que chegaram com o identificador de clique do anúncio (fbclid). Sem ele a Meta não sabe qual anúncio trouxe a pessoa.",
      vAtr==="good"?"Atribuição forte":(vAtr==="warn"?"Parcial":"Pouca atribuição"),vAtr)+
    gaugeCard("Tráfego limpo",limpo,"humanos",
      "Parte dos leads que veio de gente de verdade. Os robôs identificados são bloqueados antes da CAPI.",
      vLimpo==="good"?"Sem poluição":(vLimpo==="warn"?"Alguns robôs":"Muito robô"),vLimpo);

  sig.innerHTML=signalCards([
    {name:"Resgatados pelo cookie",n:t.itp_recuperado||0,sub:"leads que o Safari/ITP teria feito perder a origem e o nosso cookie de servidor salvou",hot:true},
    {name:"Robôs barrados",n:t.bots||0,sub:"crawlers bloqueados antes de virarem conversão falsa na CAPI"},
    {name:"Legado sem envio",n:metaSkip,sub:"registros antigos anteriores à regra atual de Lead não selecionado"},
    {name:"Sem cookie do Meta",n:t.sem_cookie_meta||0,sub:"navegador chegou sem cookie do Pixel no envio (bloqueador ou navegação privada)"},
    {name:"Entregues no Meta",n:t.meta_ok||0,sub:"eventos aceitos pela CAPI no período",hot:true}
  ],Math.max(total,1));

  fbp.innerHTML=kvBars(d.by_fbp_source, total, "Sem dados no período.");
  br.innerHTML=kvBars(d.by_browser, total, "Sem dados no período.");
  bots.innerHTML=kvBars(d.by_bot, total, "Nenhum robô registrado no período.");
}
// adapta [{k,n}] pro barList({lbl,val,sub,w})
function kvBars(rows, total, emptyMsg){
  rows=rows||[];
  if(!rows.length)return '<div class="empty">'+emptyMsg+'</div>';
  var max=Math.max.apply(null,rows.map(function(x){return x.n||0}).concat([1]));
  return barList(rows.map(function(x){
    return {lbl:x.k, val:x.n, sub:total?pct(x.n,total)+"%":"", w:max?x.n/max:0};
  }));
}

/* ---- Campanhas: navegação campanha > conjunto > anúncio, no espírito do
   Gerenciador de Anúncios do Meta (as UTMs dos anúncios carregam exatamente esses
   3 níveis: utm_campaign / utm_medium / utm_content). A API manda as combinações
   cruas; a agregação por nível é feita aqui, então trocar de nível é instantâneo. */
var campData=null, campChart=null, campSourceChart=null;
var campLevel="campaign", campSel={camp:null,med:null};
// Filtro de ORIGEM (utm_source) — GLOBAL: sai do seletor do cabeçalho e vale pro
// dashboard inteiro. Já abre em "meta_ads" (é onde o cliente investe); trocar pra
// "todas" mostra tudo, inclusive o lixo de teste (teste-claude, codex-teste…).
var campSrc=META_SOURCES.slice();   // lista vazia = todas as origens (espelha o filtro global)
var LEVEL_NAME={campaign:"Campanhas",adset:"Conjuntos de anúncios",ad:"Anúncios"};
var LEVEL_ONE={campaign:"campanha",adset:"conjunto",ad:"anúncio"};

function brlShort(v){
  v=Number(v||0);
  if(v>=1e6)return "R$ "+(v/1e6).toFixed(v>=1e7?0:1).replace(".",",")+" mi";
  if(v>=1e3)return "R$ "+Math.round(v/1e3)+" mil";
  return "R$ "+Math.trunc(v);
}
function brlExact(v){
  v=Number(v||0);
  if(!isFinite(v))v=0;
  return "R$ "+v.toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2});
}
function brlMetric(v){
  v=Number(v||0);
  if(v>=1000)return brlShort(v);
  return brlExact(v);
}
function campKeyOf(r,level){return level==="campaign"?r.camp:(level==="adset"?r.med:r.cont);}
function campSrcOk(r){ return !campSrc.length||campSrc.indexOf(r.src)>-1; }
function campInScope(r,level){
  if(!campSrcOk(r))return false;
  if(campSel.camp&&r.camp!==campSel.camp)return false;
  if(level==="ad"&&campSel.med&&r.med!==campSel.med)return false;
  return true;
}
function campAggregate(level){
  var map={};
  ((campData&&campData.rows)||[]).forEach(function(r){
    if(!campInScope(r,level))return;
    var k=campKeyOf(r,level);
    if(!map[k])map[k]={k:k,leads:0,mql:0,desq:0,creditN:0,valor:0,srcs:{},kids:{}};
    var m=map[k];
    m.leads+=Number(r.leads||0); m.mql+=Number(r.mql||0);
    m.desq+=Number(r.desq||0);   m.creditN+=Number(r.credit_n||0);
    m.valor+=Number(r.valor||0);
    m.srcs[r.src]=1;
    m.kids[level==="campaign"?r.med:r.cont]=1;
  });
  return Object.keys(map).map(function(k){
    var m=map[k]; m.srcList=Object.keys(m.srcs); m.kidsN=Object.keys(m.kids).length; return m;
  }).sort(function(a,b){return b.leads-a.leads});
}
function campVisitsMap(level){
  var map={};
  ((campData&&campData.visits)||[]).forEach(function(r){
    if(!campInScope(r,level))return;
    map[campKeyOf(r,level)]=(map[campKeyOf(r,level)]||0)+Number(r.n||0);
  });
  return map;
}
function campMetaApplies(){
  if(!campSrc.length)return true;
  return campSrc.some(isMetaSourceValue);
}
function metaKeyOf(r,level){return level==="campaign"?(r.campaign_name||"(sem campanha)"):(level==="adset"?(r.adset_name||"(sem conjunto)"):(r.ad_name||"(sem criativo)"));}
function metaInScope(r,level){
  if(!campMetaApplies())return false;
  if(campSel.camp&&(r.campaign_name||"(sem campanha)")!==campSel.camp)return false;
  if(level==="ad"&&campSel.med&&(r.adset_name||"(sem conjunto)")!==campSel.med)return false;
  return true;
}
function campMetaMap(level){
  var map={};
  ((campData&&campData.meta_insights)||[]).forEach(function(r){
    if(!metaInScope(r,level))return;
    var k=metaKeyOf(r,level);
    if(!map[k])map[k]={spend:0,impressions:0,reach:0,clicks:0,link_clicks:0,meta_leads:0,kids:{}};
    var m=map[k];
    m.spend+=Number(r.spend||0); m.impressions+=Number(r.impressions||0); m.reach+=Number(r.reach||0);
    m.clicks+=Number(r.clicks||0); m.link_clicks+=Number(r.link_clicks||0); m.meta_leads+=Number(r.meta_leads||0);
    m.kids[level==="campaign"?(r.adset_name||"(sem conjunto)"):(r.ad_name||"(sem criativo)")]=1;
  });
  Object.keys(map).forEach(function(k){map[k].kidsN=Object.keys(map[k].kids).length;});
  return map;
}
function campMetaTotals(matchedOnly){
  var t={spend:0,impressions:0,reach:0,clicks:0,link_clicks:0,meta_leads:0,campaigns:0};
  if(!campMetaApplies())return t;
  var siteCamps={};
  ((campData&&campData.rows)||[]).forEach(function(r){ if(campSrcOk(r))siteCamps[r.camp]=1; });
  var seen={};
  ((campData&&campData.meta_insights)||[]).forEach(function(r){
    var camp=r.campaign_name||"(sem campanha)";
    if(matchedOnly&&!siteCamps[camp])return;
    t.spend+=Number(r.spend||0); t.impressions+=Number(r.impressions||0); t.reach+=Number(r.reach||0);
    t.clicks+=Number(r.clicks||0); t.link_clicks+=Number(r.link_clicks||0); t.meta_leads+=Number(r.meta_leads||0);
    if(!seen[camp]){seen[camp]=1;t.campaigns++;}
  });
  return t;
}
function metaMoney(v){v=Number(v||0);return v?brlMetric(v):"—";}
function campCount(level){
  var seen={},n=0;
  ((campData&&campData.rows)||[]).forEach(function(r){
    if(!campInScope(r,level))return;
    var k=campKeyOf(r,level);
    if(!seen[k]){seen[k]=1;n++;}
  });
  var meta=campMetaMap(level);
  Object.keys(meta).forEach(function(k){
    if(!seen[k]){seen[k]=1;n++;}
  });
  return n;
}
function setCampLevel(level){ campLevel=level; renderCampScope(); }
function campDrill(level,key){
  if(level==="campaign"){campSel.camp=key;campSel.med=null;campLevel="adset";}
  else if(level==="adset"){campSel.med=key;campLevel="ad";}
  renderCampScope();
}
function campReset(to){
  if(to==="all"){campSel.camp=null;campSel.med=null;campLevel="campaign";}
  else if(to==="camp"){campSel.med=null;campLevel="adset";}
  renderCampScope();
}

function renderCampaigns(d){
  campData=d||{};
  campSrc=currentSrcList(); // o filtro é global: vem do cabeçalho
  // se a seleção antiga sumiu do novo período, volta pro topo em vez de mostrar vazio
  var rows=campData.rows||[];
  var hasCamp=!campSel.camp||rows.some(function(r){return r.camp===campSel.camp});
  var hasMed=!campSel.med||rows.some(function(r){return r.camp===campSel.camp&&r.med===campSel.med});
  if(!hasCamp){campSel.camp=null;campSel.med=null;campLevel="campaign";}
  else if(!hasMed){campSel.med=null;if(campLevel==="ad")campLevel="adset";}

  campFillSrcOptions();
  // KPIs saem das linhas FILTRADAS (não do total do servidor), senão o filtro de
  // origem mostraria um número em cima e outro embaixo.
  var t={total:0,com_utm:0,valor:0,mql:0};
  rows.filter(campSrcOk).forEach(function(r){
    t.total+=Number(r.leads||0); t.mql+=Number(r.mql||0); t.valor+=Number(r.valor||0);
    if(r.src&&r.src!=="direto")t.com_utm+=Number(r.leads||0);
  });
  var visitsTotal=(campData.visits||[]).filter(campSrcOk).reduce(function(a,x){return a+Number(x.n||0)},0);
  var mt=campMetaTotals(false);
  var metaOk=!!campData.meta_insights_ok;
  var metaSub=metaOk?(pretty(mt.impressions)+" impressoes Meta"):(campData.ads_api?("erro: "+(campData.meta_error||"Meta")):"secret pendente");
  var kpis=[
    ["Leads do site",pretty(t.total),pretty(t.com_utm)+" vieram de campanha"],
    ["Resultados Meta",pretty(mt.meta_leads),"coluna Resultados da Meta"],
    ["CPL Meta",(mt.spend&&mt.meta_leads)?brlMetric(mt.spend/mt.meta_leads):"—","gasto / resultados Meta"],
    ["Gasto Meta",metaMoney(mt.spend),metaSub],
    ["Campanhas Meta",pretty(mt.campaigns),"com entrega no periodo"],
    ["Qualificados",pretty(t.mql),pct(t.mql,t.total)+"% dos leads do site"]
  ];
  document.getElementById("campKpis").innerHTML=kpis.map(function(k){
    return '<div class="kpi"><div class="label">'+k[0]+'</div><div class="val">'+k[1]+'</div><div class="sub"><b>'+k[2]+'</b></div></div>';
  }).join("");
  renderCampScope();
  renderOverviewTopCamps(); // a visão geral usa os mesmos dados
}

function renderCampScope(){
  if(!campData)return;
  ["campaign","adset","ad"].forEach(function(l){
    var btn=document.getElementById("lvl-"+l);
    if(btn)btn.classList.toggle("active",l===campLevel);
  });
  document.getElementById("lvlnCampaign").textContent=campCount("campaign");
  document.getElementById("lvlnAdset").textContent=campCount("adset");
  document.getElementById("lvlnAd").textContent=campCount("ad");

  // Trilha (breadcrumb): mostra onde você está e deixa voltar um nível por vez.
  var crumb='<button onclick="campReset(\\'all\\')">Todas as campanhas</button>';
  if(campSel.camp){
    crumb+='<span class="sep">›</span>';
    crumb+=campSel.med?'<button onclick="campReset(\\'camp\\')">'+esc(campSel.camp)+'</button>'
                      :'<span class="now" title="'+esc(campSel.camp)+'">'+esc(campSel.camp)+'</span>';
  }
  if(campSel.med){crumb+='<span class="sep">›</span><span class="now" title="'+esc(campSel.med)+'">'+esc(campSel.med)+'</span>';}
  document.getElementById("campCrumb").innerHTML=crumb;

  renderCampRows();
  renderCampChart();
  renderCampSources();
  renderCampAudience();
}

function renderCampRows(){
  var level=campLevel;
  var rows=campAggregate(level), visits=campVisitsMap(level), meta=campMetaMap(level);
  var box=document.getElementById("campRows");
  document.getElementById("campRowsTitle").textContent=LEVEL_NAME[level];
  var byKey={}; rows.forEach(function(r){byKey[r.k]=r;});
  Object.keys(meta).forEach(function(k){
    if(!byKey[k]){
      byKey[k]={k:k,leads:0,mql:0,desq:0,valor:0,srcList:["Meta API"],kidsN:meta[k].kidsN||0,metaOnly:true};
      rows.push(byKey[k]);
    }
  });
  rows.sort(function(a,b){
    var am=(meta[a.k]&&meta[a.k].meta_leads)||0, bm=(meta[b.k]&&meta[b.k].meta_leads)||0;
    var as=am||Number(a.leads||0), bs=bm||Number(b.leads||0);
    return (bs-as)||((meta[b.k]&&meta[b.k].spend||0)-(meta[a.k]&&meta[a.k].spend||0));
  });
  var totalLeads=rows.reduce(function(a,x){return a+x.leads},0);
  var scopeTxt=campSel.med?("conjunto "+campSel.med):(campSel.camp?("campanha "+campSel.camp):"todo o período");
  var metaTxt=campData.meta_insights_ok?"Meta Ads conectado":(campData.ads_api?("Meta: "+(campData.meta_error||"erro")):"Meta Ads pendente");
  document.getElementById("campRowsHint").textContent=rows.length+" "+(rows.length===1?LEVEL_ONE[level]:LEVEL_ONE[level]+"s")+" · "+scopeTxt+" · "+metaTxt;
  if(!rows.length){
    box.innerHTML='<div class="empty">Nenhum '+LEVEL_ONE[level]+' com dado neste recorte.'+
      (level==="ad"?' Os anúncios só aparecem quando o link do Meta manda <b>utm_content</b> com o nome do criativo.':'')+'</div>';
    return;
  }
  var max=Math.max.apply(null,rows.map(function(x){return Math.max(Number(x.leads||0),Number((meta[x.k]&&meta[x.k].meta_leads)||0));}).concat([1]));
  var drillable=level!=="ad";
  box.innerHTML=rows.map(function(r,i){
    var v=visits[r.k]||0, mt=meta[r.k]||{};
    var metaResults=Number(mt.meta_leads||0);
    var shownLeads=metaResults||Number(r.leads||0);
    var leadLabel=metaResults?"result.":"leads";
    var conv=v?pct(r.leads,v)+"%":"—";
    var spend=Number(mt.spend||0);
    var cpl=(spend&&shownLeads)?brlMetric(spend/shownLeads):"—";
    var avgCredit=r.creditN?brlShort(Number(r.valor||0)/r.creditN):"—";
    var qualifiedCount=r.leads?pretty(r.mql):"—";
    var qualifiedRate=r.leads?pct(r.mql,r.leads)+"%":"—";
    var kidsTxt=level==="campaign"?(r.kidsN+" conjunto"+(r.kidsN===1?"":"s")):(level==="adset"?(r.kidsN+" anúncio"+(r.kidsN===1?"":"s")):"");
    var tags='<span class="am-tag">'+esc((r.srcList||[]).slice(0,2).join(" · "))+'</span>'+
             (kidsTxt?'<span class="am-tag">'+kidsTxt+'</span>':'')+
             (v?'<span class="am-tag">'+v+' visitas</span>':'')+
             (mt.clicks?'<span class="am-tag">'+pretty(mt.clicks)+' cliques Meta</span>':'')+
             (metaResults&&r.leads&&metaResults!==r.leads?'<span class="am-tag">'+pretty(r.leads)+' leads site</span>':'')+
             (r.metaOnly?'<span class="am-tag">sem lead no site</span>':'');
    return '<button class="am-row'+(drillable?'':' is-flat')+'"'+(drillable?' onclick="campDrill(\\''+level+'\\',this.dataset.k)"':'')+
      ' data-k="'+esc(r.k)+'">'+
      '<span class="am-rank">'+(i+1)+'</span>'+
      '<span class="am-main">'+
        '<span class="am-name" title="'+esc(r.k)+'">'+esc(r.k)+'</span>'+
        '<span class="am-tags">'+tags+'</span>'+
        '<span class="am-track"><span style="width:'+Math.max(4,Math.round(shownLeads/max*100))+'%"></span></span>'+
      '</span>'+
      '<span class="am-metric"><b>'+shownLeads+'</b><small>'+leadLabel+'</small></span>'+
      '<span class="am-metric'+(v?' hot':'')+'"><b>'+conv+'</b><small>conversão</small></span>'+
      '<span class="am-metric"><b>'+metaMoney(spend)+'</b><small>gasto</small></span>'+
      '<span class="am-metric"><b>'+cpl+'</b><small>CPL</small></span>'+
      '<span class="am-metric"><b>'+brlShort(r.valor)+'</b><small>crédito total</small></span>'+
      '<span class="am-metric"><b>'+avgCredit+'</b><small>crédito médio</small></span>'+
      '<span class="am-metric"><b>'+qualifiedCount+'</b><small>qualificados</small></span>'+
      '<span class="am-metric"><b>'+qualifiedRate+'</b><small>taxa qualif.</small></span>'+
      '<span class="am-go">'+(drillable?'›':'')+'</span>'+
    '</button>';
  }).join("")+(totalLeads?'':'');
}

/* Alimenta o seletor GLOBAL de origem do cabeçalho com as origens que existem de fato
   no período (com a contagem de leads ao lado). O /api/campaigns é o único endpoint que
   volta SEM o filtro aplicado — de propósito: é dele que sai a lista de opções. */
function campFillSrcOptions(){
  if(!campData)return;
  var by={};
  (campData.rows||[]).forEach(function(r){ by[r.src]=(by[r.src]||0)+Number(r.leads||0); });
  (campData.visits||[]).forEach(function(r){ if(by[r.src]===undefined)by[r.src]=0; });
  META_SOURCES.forEach(function(s){if(by[s]===undefined)by[s]=0;}); // sempre ofertar o padrao Meta do painel
  var opts=Object.keys(by).sort(function(a,b){return by[b]-by[a]})
    .map(function(k){return {value:k,label:sourceLabel(k),n:by[k]}});
  mselSetOptions("src",opts);
  campSrc=currentSrcList();
}

function renderCampChart(){
  var byDay={};
  ((campData&&campData.daily)||[]).forEach(function(r){
    if(!campSrcOk(r))return;
    if(campSel.camp&&r.camp!==campSel.camp)return;
    byDay[r.d]=byDay[r.d]||{l:0,v:0}; byDay[r.d].l+=Number(r.n||0);
  });
  ((campData&&campData.daily_visits)||[]).forEach(function(r){
    if(!campSrcOk(r))return;
    if(campSel.camp&&r.camp!==campSel.camp)return;
    byDay[r.d]=byDay[r.d]||{l:0,v:0}; byDay[r.d].v+=Number(r.n||0);
  });
  var days=Object.keys(byDay).sort();
  var ctx=document.getElementById("campChart");
  if(campChart){campChart.destroy();campChart=null;}
  document.getElementById("campChartTitle").textContent=campSel.med?("Conjunto: "+campSel.med):(campSel.camp?("Campanha: "+campSel.camp):"Visitas e leads por dia");
  var since=(campData&&campData.visits_since)||null;
  document.getElementById("campChartHint").textContent=since?("visitas contadas desde "+since.split("-").reverse().join("/")):"";
  if(!days.length){
    ctx.parentNode.innerHTML='<div class="empty">Sem movimento no período.</div>';
    return;
  }
  campChart=new Chart(ctx,{type:"line",data:{labels:days.map(function(d){return d.slice(5)}),datasets:[
    {label:"Visitas",data:days.map(function(d){return byDay[d].v}),borderColor:"rgba(11,45,114,.32)",backgroundColor:"rgba(11,45,114,.06)",fill:true,tension:.38,pointRadius:0,borderWidth:3},
    {label:"Leads",data:days.map(function(d){return byDay[d].l}),borderColor:"#f97316",backgroundColor:"rgba(249,115,22,.10)",fill:false,tension:.38,pointRadius:2,pointBackgroundColor:"#f97316",borderWidth:3}
  ]},options:{maintainAspectRatio:false,interaction:{intersect:false,mode:"index"},plugins:{legend:{display:true,position:"bottom",labels:{boxWidth:22,usePointStyle:true,pointStyle:"line",color:"#6b7280",font:{family:"Inter",size:12,weight:"600"}}}},scales:{x:{ticks:{color:"#9ca3af"},grid:{display:false}},y:{beginAtZero:true,ticks:{color:"#9ca3af"},grid:{color:"#eef0f3"}}}}});
}

function renderCampSources(){
  var map={};
  ((campData&&campData.rows)||[]).forEach(function(r){
    if(!campSrcOk(r))return;
    if(campSel.camp&&r.camp!==campSel.camp)return;
    if(campSel.med&&r.med!==campSel.med)return;
    var k=(!r.src||r.src==="direto")?"Sem UTM / direto":r.src;
    map[k]=(map[k]||0)+Number(r.leads||0);
  });
  var keys=Object.keys(map).sort(function(a,b){return map[b]-map[a]}).slice(0,6);
  var total=keys.reduce(function(a,k){return a+map[k]},0);
  document.getElementById("campSourceHint").textContent=total?(total+(total===1?" lead":" leads")):"";
  var ctx=document.getElementById("campSourceChart");
  if(campSourceChart){campSourceChart.destroy();campSourceChart=null;}
  var legend=document.getElementById("campSourceLegend");
  if(!keys.length){legend.innerHTML='<div class="empty">Sem leads neste recorte.</div>';return;}
  campSourceChart=new Chart(ctx,{type:"doughnut",data:{labels:keys,datasets:[{data:keys.map(function(k){return map[k]}),backgroundColor:CHART_PALETTE,borderColor:"#fff",borderWidth:4,hoverOffset:4}]},options:{maintainAspectRatio:false,cutout:"66%",plugins:{legend:{display:false},tooltip:{callbacks:{label:function(c){return " "+c.label+": "+c.raw+" ("+pct(c.raw,total)+"%)";}}}}}});
  legend.innerHTML=keys.map(function(k,i){
    return '<div class="legend-item"><span class="legend-dot" style="background:'+CHART_PALETTE[i%CHART_PALETTE.length]+'"></span>'+
      '<span class="name" title="'+esc(k)+'">'+esc(k)+'</span><span class="num">'+map[k]+' · '+pct(map[k],total)+'%</span></div>';
  }).join("");
}

/* Público POSSÍVEL: o que sabemos dos nossos próprios leads (dispositivo, navegador,
   cidade, faixa de crédito, tipo de imóvel). Idade/gênero do Meta exigiriam ads_read. */
function renderCampAudience(){
  var box=document.getElementById("campAudience");
  var dims={};
  ((campData&&campData.audience)||[]).forEach(function(r){
    if(!campSrcOk(r))return;
    if(campSel.camp&&r.camp!==campSel.camp)return;
    dims[r.dim]=dims[r.dim]||{};
    dims[r.dim][r.k]=(dims[r.dim][r.k]||0)+Number(r.n||0);
  });
  var names=Object.keys(dims);
  document.getElementById("campAudienceHint").textContent=campSel.camp?("campanha "+campSel.camp):"todos os leads do período";
  if(!names.length){
    box.innerHTML='<div class="empty">Sem dados de público no período. Dispositivo e navegador só existem para leads capturados depois de 22/07/2026; cidade só vem do formulário completo.</div>';
    return;
  }
  box.innerHTML=names.map(function(dim){
    var m=dims[dim];
    var keys=Object.keys(m).sort(function(a,b){return m[b]-m[a]}).slice(0,5);
    var total=Object.keys(m).reduce(function(a,k){return a+m[k]},0);
    var max=Math.max.apply(null,keys.map(function(k){return m[k]}).concat([1]));
    return '<div class="aud-card"><h3>'+esc(dim)+'</h3>'+
      barList(keys.map(function(k){return {lbl:k,val:m[k],sub:pct(m[k],total)+"%",w:m[k]/max};}))+
    '</div>';
  }).join("");
}

function renderTraffic(d){
  renderSources(d.sources||[]);
  renderPagesSummary(d.pages||[]);
  renderClicksByPage(d.pages||[], d.clicks||[]);
}

// lista de barras ranqueadas: rows = [{lbl, val, sub, w(0..1)}]; a 1ª barra ganha o acento laranja
function barList(rows){
  return '<div class="bars">'+rows.map(function(r,i){
    var w=Math.max(4,Math.round((r.w||0)*100));
    return '<div class="bar-row'+(i===0?' top':'')+'"><span class="fill" style="width:'+w+'%"></span>'+
      '<span class="lbl" title="'+esc(r.lbl)+'">'+esc(r.lbl)+'</span>'+
      '<span class="val">'+r.val+(r.sub?'<small>'+r.sub+'</small>':'')+'</span></div>';
  }).join("")+'</div>';
}
function pageLink(pn){return PAGE_URLS[pn]?' <a href="'+PAGE_URLS[pn]+'" target="_blank" rel="noopener" title="Abrir esta página" style="color:var(--orange);text-decoration:none">↗</a>':'';}

function renderSources(so){
  var hint=document.getElementById("sourcesHint"), box=document.getElementById("sourcesList");
  if(!so.length){box.innerHTML='<div class="empty">Nenhum lead com origem no período.</div>';hint.textContent="";return}
  var total=so.reduce(function(a,x){return a+(x.n||0)},0);
  var max=Math.max.apply(null,so.map(function(x){return x.n||0}));
  hint.textContent=total+(total===1?" lead":" leads");
  box.innerHTML=barList(so.map(function(x){return {lbl:x.source||"direto",val:x.n,sub:total?Math.round(x.n/total*100)+"%":"",w:max?x.n/max:0};}));
}

function renderPagesSummary(pages){
  var box=document.getElementById("pagesSummary");
  if(!pages.length){box.innerHTML='<div class="empty">Sem acessos no período.</div>';return}
  var html='<table class="sumtable"><thead><tr><th>Página</th><th>Views</th><th>Únicos</th><th>Forms</th></tr></thead><tbody>';
  pages.forEach(function(p){
    html+='<tr><td>'+label(p.page_name)+pageLink(p.page_name)+'</td><td class="num">'+p.views+'</td><td class="num">'+p.uniques+'</td><td class="num">'+p.forms+'</td></tr>';
  });
  box.innerHTML=html+'</tbody></table>';
}

function renderClicksByPage(pages,clicks){
  var box=document.getElementById("pages");
  if(!pages.length){box.innerHTML='<div class="empty">Sem dados ainda. Assim que houver acessos, aparece aqui.</div>';return}
  box.innerHTML=pages.map(function(p){
    var rows=clicks.filter(function(c){return c.page_name===p.page_name}).slice(0,6);
    var head='<div class="head"><span class="pname">'+label(p.page_name)+pageLink(p.page_name)+'</span><span class="pstats">'+p.views+' views · '+p.uniques+' únicos</span></div>';
    if(!rows.length)return '<div class="pagecard">'+head+'<div class="empty" style="padding:12px 0">Sem cliques registrados.</div></div>';
    var max=Math.max.apply(null,rows.map(function(c){return c.clicks}));
    return '<div class="pagecard">'+head+barList(rows.map(function(c){return {lbl:(c.element_text||c.element_id||"(sem identificação)"),val:c.clicks,sub:"",w:max?c.clicks/max:0};}))+'</div>';
  }).join("");
}

function currentLeadFilter(){return mselValue("kind")}
// Origem do lead na tabela: utm_source cru (fb, ig, meta_ads...) ou "Orgânico / direto"
// quando chegou sem UTM (link na bio, Google, digitou o endereço...).
function origemCell(l){
  var s=String(l.utm_source||"").trim();
  if(!s)return '<span class="pill wait" title="Chegou sem UTM: orgânico, link direto ou indicação">Orgânico / direto</span>';
  return '<span class="pill '+(isMetaSourceValue(s)?'blue':'wait')+'">'+esc(s)+'</span>';
}
// Filtro de classificação: lista vazia = todas. Filtra no cliente (a tabela já veio).
function leadMatchesFilter(l){
  var lista=mselList("kind");
  if(!lista.length)return true;
  return lista.indexOf(l.lead_kind||"sem_classificacao")>-1;
}
/* Escala de cor da classificação, do melhor pro pior (pedido do cliente 28/07/2026 —
   antes o qualificado era LARANJA, que lê como alerta/negativo):
     verde = Lead qualificado (o melhor) · azul = Lead / Lead automotivo (normal)
     vermelho = Lead desqualificado · cinza = banco de dados (sem imóvel nem veículo) */
function leadKindPill(k){
  var lb=LEAD_KIND_LABELS[k]||pretty(k);
  var cls=k==="home_equity_mql"?"green":(k==="home_equity"||k==="auto"||k==="institucional"?"blue":(k==="baixo_valor"||k==="rural"?"err":"wait"));
  return '<span class="pill '+cls+'">'+esc(lb)+'</span>';
}
function leadHasMetaLead(l){
  return l.meta_status==="ok";
}
function eventDot(label,state,title){
  var ok={sent:1,skip:1,err:1,bot:1,off:1};
  var cls=ok[state]?state:"off";
  return '<span class="event-dot '+cls+'"'+(title?' title="'+esc(title)+'"':'')+'>'+label+'</span>';
}
/* Traduz o status cru gravado no D1 pro selo colorido. Cada cor tem UM significado:
   verde = recibo agregado compatível · laranja = legado sem envio · roxo = robô barrado
   antes da CAPI · vermelho = FALHA de verdade (a API recusou/deu erro) ·
   cinza = não se aplica a este tipo de lead. O status cru vai no title (hover). */
function statusDot(label,status,applies,skipWhy){
  if(!applies)return eventDot(label,"off","Não se aplica a este tipo de lead");
  if(status==="ok")return eventDot(label,"sent","Entregue com sucesso");
  if(status==="nao_aplicavel")return eventDot(label,"off",skipWhy||"Não enviado por regra de classificação");
  if(status==="nao_enviado")return eventDot(label,"skip",skipWhy||"Registro legado sem envio");
  if(status==="bot_skip")return eventDot(label,"bot","Acesso identificado como robô — não enviado de propósito");
  if(status==null||status==="")return eventDot(label,"off",skipWhy||"Sem registro de envio");
  return eventDot(label,"err","Falha no envio — resposta da API: "+status);
}
function leadEventDot(l,type){
  var kind=l.lead_kind||"";
  if(type==="rd"){
    return statusDot("RD",l.rd_status,true);
  }
  if(type==="lead"){
    var leadApplies=kind==="home_equity"||kind==="home_equity_mql"||
      (kind==="parceiro"&&l.source==="parceiros_lp"&&l.meta_status!=null&&l.meta_status!=="nao_aplicavel");
    return statusDot("Lead",l.meta_status,leadApplies,"Não atingiu a faixa mínima ou não se aplica à régua financeira");
  }
  if(type==="qualified"){
    return statusDot("LeadQualificado",l.meta_status,kind==="home_equity_mql","Somente a faixa superior recebe este evento");
  }
  return eventDot(type,"off");
}
function eventLegend(){
  return '<div class="event-legend">'+
    eventDot("entregue","sent","Chegou no destino")+
    eventDot("legado sem envio","skip","Registro anterior à regra atual de Lead não selecionado")+
    eventDot("robô barrado","bot","Crawler detectado — bloqueado antes da CAPI")+
    eventDot("falha no envio","err","A API respondeu com erro — vale investigar")+
    eventDot("não se aplica","off","Esse envio não existe para este tipo de lead")+
  '</div>';
}
/* Critérios de qualificação — os MESMOS números do formulário, da landing, da Home
   Equity e do servidor. Ficam escritos na tela pra ninguém precisar adivinhar por que
   um lead entrou como qualificado ou não. Se a regra mudar no código, muda aqui. */
var MIN_IMOVEL=400000, MIN_CREDITO=200000, MQL_IMOVEL=700000, MQL_CREDITO=350000;
function valorCell(v,minimo,kind){
  if(v==null||v==="")return '<span class="val-na">—</span>';
  // automóvel, rural, descarte e site institucional não são avaliados pela régua do imóvel: mostra neutro
  if(kind==="auto"||kind==="rural"||kind==="descarte"||kind==="institucional")return '<span class="val-na">'+brl(v)+'</span>';
  var ok=Number(v)>=minimo;
  return '<span class="val-'+(ok?'ok':'no')+'" title="'+(ok?'atende ao mínimo de ':'abaixo do mínimo de ')+brl(minimo)+'">'+brl(v)+'</span>';
}
function openCriteria(){
  document.getElementById("criteriaBody").innerHTML=criteriaBox();
  document.getElementById("criteriaModal").classList.add("show");
}
function criteriaBox(){
  return '<div class="criteria" style="margin:0">'+
    '<b>Classificação comercial e evento Meta</b>'+
    '<ul>'+
      '<li>Rural, descarte ou abaixo da faixa mínima → completo no D1/RD e <b>sem evento Meta</b>.</li>'+
      '<li>Imóvel a partir de '+brl(MIN_IMOVEL)+' <b>E</b> crédito a partir de '+brl(MIN_CREDITO)+' → evento <b>Lead</b>.</li>'+
      '<li>Imóvel a partir de '+brl(MQL_IMOVEL)+' <b>E</b> crédito a partir de '+brl(MQL_CREDITO)+' → eventos <b>Lead</b> e <b>LeadQualificado</b>.</li>'+
    '</ul>'+
    '<small>A Cloudflare usa as condições apenas para decidir o nome do evento. Valores, faixas e motivo da classificação não entram no payload da Meta.</small>'+
  '</div>';
}
function pageLeadLink(source){
  var u=PAGE_URLS[source], txt=label(source);
  return u?'<a class="page-chip" href="'+u+'" target="_blank" rel="noopener">'+esc(txt)+' ↗</a>':'<span class="page-chip">'+esc(txt)+'</span>';
}
function renderLeads(d){
  if(d) lastAllLeads=d.leads||[];
  var filter=currentLeadFilter();
  lastLeads=lastAllLeads.filter(leadMatchesFilter);
  var n=lastLeads.length, totalAll=lastAllLeads.length;
  var kinds=mselList("kind");
  var filterLabel=kinds.length?kinds.map(function(k){return LEAD_KIND_LABELS[k]||k}).join(", "):"Todas";
  document.getElementById("leadsTitle").textContent="Leads ("+n+(filter==="all"?"":" de "+totalAll)+") · todas as origens"+(totalAll>=5000?" · mostrando os 5.000 mais recentes do período":"");
  var totalCredit=0, rdOk=0, metaOk=0, metaEligible=0;
  lastLeads.forEach(function(l){
    totalCredit+=Number(l.credit_value||0);
    if(l.rd_status==="ok")rdOk++;
    if(l.lead_kind==="home_equity"||l.lead_kind==="home_equity_mql"){
      metaEligible++;
      if(l.meta_status==="ok")metaOk++;
    }
  });
  var totalCreditKpi=brlKpi(totalCredit), ticketKpi=n?brlKpi(Math.round(totalCredit/n)):{short:"-",full:"-"};
  var lk=[
    ["Filtro ativo",filterLabel,pretty(n)+" registro(s)"],
    ["Valor total solicitado",totalCreditKpi.short,"em cr&eacute;dito",totalCreditKpi.full],
    ["Ticket m&eacute;dio",ticketKpi.short,"por lead",ticketKpi.full],
    ["Entrega RD Station",rdOk+"/"+n,pct(rdOk,n)+"% no CRM"],
    ["Entrega Meta CAPI",metaOk+"/"+metaEligible,pct(metaOk,metaEligible)+"% dos eventos elegíveis"]
  ];
  document.getElementById("leadKpis").innerHTML=lk.map(function(k){
    var title=k[3]?(' title="'+esc(k[3])+'"'):"";
    return '<div class="kpi"><div class="label">'+k[0]+'</div><div class="val"'+title+'>'+k[1]+'</div><div class="sub">'+k[2]+'</div></div>';
  }).join("");
  renderLeadVisuals(lastLeads);
  if(!n){document.getElementById("leads").innerHTML='<div class="empty">Nenhum lead para este filtro.</div>';return}
  var html=eventLegend();
  html+='<table><thead><tr><th>Data</th><th>Nome</th><th>Classificação</th><th>Página</th><th>Origem</th><th>Imóvel</th><th>Crédito</th><th>RD</th><th>Meta Lead</th><th>Meta LeadQualificado</th><th></th></tr></thead><tbody>';
  lastLeads.forEach(function(l,i){
    html+='<tr><td>'+(l.created_at||"").slice(0,16)+'</td>'+
      '<td><button class="lead-name-btn" onclick="showLead('+i+')">'+esc(l.name||"Lead sem nome")+'</button><div class="hint">'+esc(l.phone||"")+'</div></td>'+
      '<td>'+leadKindPill(l.lead_kind)+'</td><td>'+pageLeadLink(l.source)+'</td><td>'+origemCell(l)+'</td>'+
      '<td>'+valorCell(l.property_value,MIN_IMOVEL,l.lead_kind)+'</td>'+
      '<td>'+valorCell(l.credit_value,MIN_CREDITO,l.lead_kind)+'</td>'+
      '<td>'+leadEventDot(l,"rd")+'</td><td>'+leadEventDot(l,"lead")+'</td><td>'+leadEventDot(l,"qualified")+'</td>'+
      '<td><button class="btn-sm" onclick="showLead('+i+')">Ver ficha</button></td></tr>';
  });
  document.getElementById("leads").innerHTML=html+'</tbody></table>';
}

function renderLeadVisuals(rows){
  rows=rows||[];
  var counts={}, rd=0, metaLead=0, metaQualified=0, metaEligible=0;
  rows.forEach(function(l){
    var k=l.lead_kind||"sem_classificacao";
    counts[k]=(counts[k]||0)+1;
    if(l.rd_status==="ok")rd++;
    if(k==="home_equity"||k==="home_equity_mql"){
      metaEligible++;
      if(leadHasMetaLead(l))metaLead++;
    }
    if(k==="home_equity_mql"&&leadHasMetaLead(l))metaQualified++;
  });
  var keys=Object.keys(counts).sort(function(a,b){return counts[b]-counts[a];});
  var labels=keys.map(function(k){return LEAD_KIND_LABELS[k]||k});
  var vals=keys.map(function(k){return counts[k]});
  var total=rows.length;
  document.getElementById("leadTypeHint").textContent=total?(total+(total===1?" lead":" leads")):"";
  drawDonut("leadTypeChart",labels,vals);
  document.getElementById("leadTypeLegend").innerHTML=keys.length?keys.map(function(k,i){
    var color=CHART_PALETTE[i%CHART_PALETTE.length];
    return '<div class="legend-item"><span class="legend-dot" style="background:'+color+'"></span><span class="name">'+esc(LEAD_KIND_LABELS[k]||k)+'</span><span class="num">'+counts[k]+' · '+pct(counts[k],total)+'%</span></div>';
  }).join(""):'<div class="empty">Nenhum lead para este filtro.</div>';
  document.getElementById("leadDeliveryBars").innerHTML=eventBars([
    {name:"RD Station",n:rd},
    {name:"Meta Lead",n:metaLead},
    {name:"Meta LeadQualificado",n:metaQualified},
    {name:"Meta pendente/falha",n:Math.max(0,metaEligible-metaLead)}
  ], Math.max(total,1), "Nenhum lead para este filtro.");
}

function showLead(i,list){
  var l=(list||lastLeads)[i]; if(!l)return;
  document.getElementById("modalName").textContent=l.name||"Lead sem nome";
  document.getElementById("modalDate").textContent=(l.created_at||"").slice(0,16);
  // Ficha em seções: row(label,val) sempre mostra; opt(label,val) só se tiver valor
  // (evita parede de "-" nos formulários que não coletam aquele campo).
  var h="";
  function row(lb,v){h+='<dt>'+lb+'</dt><dd>'+v+'</dd>';}
  function opt(lb,v){if(v!=null&&v!=="")h+='<dt>'+lb+'</dt><dd>'+esc(v)+'</dd>';}
  function sec(t){h+='<div class="sec">'+t+'</div>';}
  sec("Contato");
  row("Telefone",pretty(l.phone)); row("E-mail",pretty(l.email)); opt("Cidade",l.city);
  if(l.source==="parceiros_lp")opt("Área de atuação",l.partner_role);
  opt("Classificação",l.lead_kind?(LEAD_KIND_LABELS[l.lead_kind]||l.lead_kind):null);
  var isAutoLead=l.lead_kind==="auto";
  sec("Bem & simulação");
  row("Tipo de bem",isAutoLead?"Automóvel":"Imóvel");
  if(!isAutoLead) row("Tipo de imóvel",pretty(l.property_type));
  // mesmo código de cor da tabela: verde atende ao mínimo, vermelho está abaixo
  opt(isAutoLead?"Valor do automóvel":"Valor do imóvel",l.property_value?valorCell(l.property_value,MIN_IMOVEL,l.lead_kind):null);
  row("Crédito desejado",valorCell(l.credit_value,MIN_CREDITO,l.lead_kind));
  opt("Faixa de crédito",l.faixa_credito);
  opt("Imóvel quitado?",l.imovel_quitado);
  opt(isAutoLead?"Situação do automóvel":"Situação do imóvel",l.situacao_imovel);
  opt("Documentação ok?",l.documentacao_ok);
  opt("Possui imóvel?",l.possui_imovel);
  opt("Possui matrícula?",l.possui_matricula);
  opt("Saldo devedor",l.saldo_devedor?brl(l.saldo_devedor):null);
  sec("Origem & campanha");
  row("Origem (página)",pageLeadLink(l.source));
  row("Origem (utm_source)",pretty(l.utm_source));
  row("Mídia (utm_medium)",pretty(l.utm_medium));
  row("Campanha (utm_campaign)",pretty(l.utm_campaign));
  row("Criativo (utm_content)",pretty(l.utm_content));
  opt("Termo (utm_term)",l.utm_term);
  opt("Meta Campaign ID",l.meta_campaign_id);
  opt("Meta Ad Set ID",l.meta_adset_id);
  opt("Meta Ad ID",l.meta_ad_id);
  sec("Entrega");
  // Todas as classificações seguem para o RD; a Meta depende da faixa financeira.
  row("RD Station", badge(l.rd_status));
  row("Meta CAPI",badge(l.meta_status));
  if(l.fbp_source||l.fbc_source) row("Origem fbp/fbc", pretty(l.fbp_source)+" / "+pretty(l.fbc_source));
  // Indicação derivada do recibo agregado do lote; não é aceite individual por ID.
  var evs=l.meta_events||[];
  if(evs.length){
    row("Eventos disparados", evs.map(function(e){
      return '<span class="pill blue" style="margin:0 4px 4px 0"'+(e.at?' title="'+esc(e.at.slice(11,16))+'"':'')+'>'+esc(e.name)+'</span>';
    }).join(""));
  }else{
    var semEvento="nenhum recibo agregado confirmado";
    row("Eventos disparados",'<span class="pill wait">'+semEvento+'</span>');
  }
  document.getElementById("modalBody").innerHTML=h;
  var jb=document.getElementById("journeyBtn");
  document.getElementById("journey").innerHTML="";
  if(l.session_id){jb.style.display="";jb.disabled=false;jb.textContent="Ver jornada ↓";jb.onclick=function(){loadJourney(l.session_id)};}
  else{jb.style.display="none";}
  document.getElementById("leadModal").classList.add("show");
}
function closeModal(){document.getElementById("leadModal").classList.remove("show")}

/* ---- Jornada do lead (timeline) ---- */
var JK={page_view:"Página",click:"Clique",event:"Evento",form:"Formulário",lead:"Lead"};
function jTime(t){return (t||"").slice(11,16)}
function jDate(t){return (t||"").slice(0,10)}
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function jLine(it){
  var main="", sub="";
  if(it.kind==="page_view"){main="Viu "+label(it.page_name);sub=esc(it.b||it.a||"");}
  else if(it.kind==="click"){main="Clicou "+esc(it.b||it.a||"algo");sub=esc(it.c||"");}
  else if(it.kind==="event"){var nm=it.a||"evento";main=(nm==="simulation_start"?"Iniciou simulação":nm==="simulation_complete"?"Concluiu simulação":esc(nm));var pr="";try{pr=it.b&&it.b!=="{}"?JSON.stringify(JSON.parse(it.b)):"";}catch(e){pr=esc(it.b||"")}sub=pr;}
  else if(it.kind==="form"){main="Enviou formulário "+esc(it.a||"");sub=(it.b==="1"||it.b===1)?"sucesso":"falha";}
  return '<li class="tl-item k-'+it.kind+'"><span class="tl-dot"></span>'+
    '<div class="tl-time">'+jTime(it.t)+'</div>'+
    '<div class="tl-main"><span class="tl-kind">'+(JK[it.kind]||it.kind)+'</span>'+main+'</div>'+
    (sub?'<div class="tl-sub">'+sub+'</div>':'')+'</li>';
}
function loadJourney(sid){
  var box=document.getElementById("journey");
  var jb=document.getElementById("journeyBtn");
  jb.disabled=true;jb.textContent="Carregando…";
  box.innerHTML='<div class="empty">Montando a linha do tempo…</div>';
  fetch("${API}/journey?session_id="+encodeURIComponent(sid)+"&_="+Date.now()).then(function(r){return r.json()}).then(function(d){
    jb.style.display="none";
    var tl=d.timeline||[];
    if(!tl.length){box.innerHTML='<div class="empty">Sem eventos registrados para esta sessão.</div>';return}
    var out='', lastDate='';
    tl.forEach(function(it){var dt=jDate(it.t);if(dt!==lastDate){out+='<div class="tl-time" style="margin:8px 0 4px;font-weight:700;color:var(--blue)">'+dt+'</div>';lastDate=dt;}out+=jLine(it);});
    box.innerHTML='<ul class="tl">'+out+'</ul>';
  }).catch(function(e){console.error(e);jb.disabled=false;jb.textContent="Ver jornada ↓";box.innerHTML='<div class="empty">Erro ao carregar a jornada.</div>';});
}

var CSV_COLS=["created_at","name","phone","email","lead_kind","property_type","property_value","credit_value","faixa_credito","imovel_quitado","situacao_imovel","documentacao_ok","possui_imovel","possui_matricula","saldo_devedor","city","source","utm_source","utm_medium","utm_campaign","utm_content","utm_term","meta_campaign_id","meta_adset_id","meta_ad_id","rd_status","meta_status"];
function downloadCSV(rows,cols,filename){
  if(!rows.length){alert("Sem leads para exportar.");return}
  var head=cols.join(",");
  var lines=rows.map(function(l){return cols.map(function(c){var v=l[c]==null?"":String(l[c]).replace(/"/g,'""');return '"'+v+'"'}).join(",")});
  var csv=head+"\\n"+lines.join("\\n");
  var url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
  var a=document.createElement("a"); a.href=url; a.download=filename; a.click();
  URL.revokeObjectURL(url);
}
function exportCSV(){
  downloadCSV(lastLeads,CSV_COLS,"leads-"+currentPage()+"-"+currentLeadFilter()+"-"+new Date().toISOString().slice(0,10)+".csv");
}

function drawLine(id,labels,visitors,leads){
  var ctx=document.getElementById(id);
  if(dailyChart)dailyChart.destroy();
  dailyChart=new Chart(ctx,{type:"line",data:{labels:labels,datasets:[
    {label:"Visitas",data:visitors,borderColor:"rgba(11,45,114,.32)",backgroundColor:"rgba(11,45,114,.06)",fill:true,tension:.38,pointRadius:0,borderWidth:3},
    {label:"Leads",data:leads||[],borderColor:"#f97316",backgroundColor:"rgba(249,115,22,.10)",fill:false,tension:.38,pointRadius:2,pointBackgroundColor:"#f97316",borderWidth:3}
  ]},options:{maintainAspectRatio:false,interaction:{intersect:false,mode:"index"},plugins:{legend:{display:true,position:"bottom",labels:{boxWidth:22,usePointStyle:true,pointStyle:"line",color:"#6b7280",font:{family:"Inter",size:12,weight:"600"}}}},scales:{x:{ticks:{color:"#9ca3af"},grid:{display:false}},y:{beginAtZero:true,ticks:{color:"#9ca3af"},grid:{color:"#eef0f3"}}}}})
}
// cada canvas guarda a própria instância do Chart (senão um destrói o gráfico do outro)
var donutCharts={};
function drawDonut(id,labels,data){
  var ctx=document.getElementById(id);
  if(!ctx)return;
  if(donutCharts[id]){try{donutCharts[id].destroy()}catch(e){}}
  donutCharts[id]=new Chart(ctx,{type:"doughnut",data:{labels:labels,datasets:[{data:data,backgroundColor:CHART_PALETTE,borderColor:"#fff",borderWidth:4,hoverOffset:4}]},options:{maintainAspectRatio:false,cutout:"66%",plugins:{legend:{display:false},tooltip:{callbacks:{label:function(c){var total=(c.dataset.data||[]).reduce(function(a,n){return a+Number(n||0)},0);return " "+c.label+": "+c.raw+" ("+pct(c.raw,total)+"%)";}}}}}});
}

/* ---- Mapa de calor ---- */
// Paths same-origin (as 3 páginas existem no projeto Pages inspira-cred) → dá pra
// medir a altura real do iframe sem esbarrar em CORS.
var HM_PATHS={link_bio:"/links/",landing_page:"/",home_institucional:"/home/",home_equity_lp:"/homeequity/",home_equity_form:"/formulario/"};
var hmRamp=null;
function heatRamp(){
  if(hmRamp)return hmRamp;
  var c=document.createElement("canvas");c.width=256;c.height=1;var g=c.getContext("2d");
  var grd=g.createLinearGradient(0,0,256,0);
  grd.addColorStop(0.0,"#0b2d72");grd.addColorStop(0.35,"#22d3ee");grd.addColorStop(0.55,"#10b981");
  grd.addColorStop(0.75,"#f59e0b");grd.addColorStop(1.0,"#ef4444");
  g.fillStyle=grd;g.fillRect(0,0,256,1);
  hmRamp=g.getImageData(0,0,256,1).data;return hmRamp;
}
// Estado do render: viewport FIXO (vh/svh estável dentro do iframe) + scroll externo
// controla qual "fatia" da página aparece. Isso evita (1) o feedback de vh que estoura
// a altura, (2) canvas gigante acima do limite do navegador, (3) travar com backdrop-filter.
var hmLast=null, hmH0=0, hmW=390, hmVH=812, hmObs=null, hmTick=false;
// dimensões de render representativas por device (largura do iframe + altura de viewport
// pra vh/svh ficar estável). Os DADOS já vêm filtrados por device pela API (bucket de vw).
function hmDeviceDims(dev){
  if(dev==="desktop")return {w:1280,vh:800};
  if(dev==="tablet")return {w:768,vh:1024};
  return {w:390,vh:812}; // mobile
}

/* O canvas é a MESMA superfície pros modos visuais; o que muda é o que ele pinta:
   manchas de clique (clicks) ou faixa de profundidade (depth). Nos modos elementos e
   etapas o canvas fica limpo e quem fala são as etiquetas ancoradas nos elementos. */
function drawSlice(){
  hmTick=false;
  if(!hmH0)return;
  var vp=document.getElementById("hmViewport");
  var fr=document.getElementById("hmFrame");
  var st=vp.scrollTop;
  try{ if(fr.contentWindow) fr.contentWindow.scrollTo(0, st); }catch(e){}
  var cv=document.getElementById("hmCanvas");
  if(cv.width!==hmW||cv.height!==hmVH){cv.width=hmW;cv.height=hmVH;}
  var ctx=cv.getContext("2d");ctx.clearRect(0,0,hmW,hmVH);
  if(hmMode==="clicks")drawClickHeat(ctx,st);
  else if(hmMode==="depth")drawDepthOverlay(ctx,st);
  positionBadges(st);
}

function drawClickHeat(ctx,st){
  if(!hmLast)return;
  var radius=hmW>=1000?30:22;
  var pts=hmLast.points||[], any=false;
  pts.forEach(function(p){
    var yy=p.y_pct*hmH0 - st;            // posição no viewport atual
    if(yy<-radius||yy>hmVH+radius)return;
    var x=p.x_pct*hmW;any=true;
    var g=ctx.createRadialGradient(x,yy,0,x,yy,radius);
    g.addColorStop(0,"rgba(0,0,0,0.18)");g.addColorStop(1,"rgba(0,0,0,0)");
    ctx.fillStyle=g;ctx.beginPath();ctx.arc(x,yy,radius,0,6.2832);ctx.fill();
  });
  if(!any)return;
  var img=ctx.getImageData(0,0,hmW,hmVH),d=img.data,ramp=heatRamp();
  for(var i=0;i<d.length;i+=4){var a=d[i+3];if(!a)continue;var idx=(a>255?255:a)*4;d[i]=ramp[idx];d[i+1]=ramp[idx+1];d[i+2]=ramp[idx+2];d[i+3]=Math.min(200,a+40);}
  ctx.putImageData(img,0,0);
}

/* Profundidade PINTADA NA PÁGINA (estilo Clarity): cada faixa horizontal recebe a cor
   correspondente ao % de gente que chegou até ali — quente em cima (todo mundo viu),
   esfriando pro azul conforme menos gente desce. Entre os marcos 25/50/75/100 a gente
   interpola, e desenha a linha de cada marco com o número real por cima. */
function depthReachAt(frac){
  var d=hmPageData, s=(d&&d.sessions)||0;
  if(!s)return 0;
  var m=scrollReach(d);
  var stops=[[0,1],[0.25,m[25]/s],[0.5,m[50]/s],[0.75,m[75]/s],[1,m[100]/s]];
  if(frac<=0)return stops[0][1];
  for(var i=1;i<stops.length;i++){
    if(frac<=stops[i][0]){
      var a=stops[i-1],b=stops[i];
      var t=(frac-a[0])/((b[0]-a[0])||1);
      return a[1]+(b[1]-a[1])*t;
    }
  }
  return stops[stops.length-1][1];
}
function rampColor(v,alpha){
  var ramp=heatRamp();
  var idx=Math.max(0,Math.min(255,Math.round(v*255)))*4;
  return "rgba("+ramp[idx]+","+ramp[idx+1]+","+ramp[idx+2]+","+alpha+")";
}
function drawDepthOverlay(ctx,st){
  var d=hmPageData, s=(d&&d.sessions)||0;
  if(!s){
    ctx.fillStyle="rgba(11,45,114,.06)";ctx.fillRect(0,0,hmW,hmVH);
    return;
  }
  var STEP=6;
  for(var y=0;y<hmVH;y+=STEP){
    var frac=(st+y)/hmH0;
    if(frac>1)frac=1;
    ctx.fillStyle=rampColor(depthReachAt(frac),.42);
    ctx.fillRect(0,y,hmW,STEP);
  }
  // marcos com o número real
  var m=scrollReach(d);
  [[0.25,m[25]],[0.5,m[50]],[0.75,m[75]],[1,m[100]]].forEach(function(mk){
    var y=mk[0]*hmH0-st;
    if(y<12||y>hmVH-2)return;
    ctx.strokeStyle="rgba(255,255,255,.85)";ctx.lineWidth=2;
    ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(hmW,y);ctx.stroke();
    var txt=Math.round(mk[0]*100)+"% da página · "+Math.round(mk[1]/s*100)+"% das pessoas chegaram aqui";
    ctx.font="700 12px Inter, sans-serif";
    var w=ctx.measureText(txt).width+16;
    ctx.fillStyle="rgba(6,26,66,.86)";
    roundRect(ctx,8,y-24,w,20,7);ctx.fill();
    ctx.fillStyle="#fff";ctx.fillText(txt,16,y-10);
  });
}
function roundRect(ctx,x,y,w,h,r){
  ctx.beginPath();
  ctx.moveTo(x+r,y);ctx.arcTo(x+w,y,x+w,y+h,r);ctx.arcTo(x+w,y+h,x,y+h,r);
  ctx.arcTo(x,y+h,x,y,r);ctx.arcTo(x,y,x+w,y,r);ctx.closePath();
}

/* ---- Etiquetas ancoradas nos elementos reais da página ----
   Acha o elemento dentro do iframe (por id, senão pelo texto do botão/link), guarda a
   posição no documento e desenha uma pílula com a contagem. Clicar abre o balão com o
   detalhe. É isto que responde "quantos cliques esse botão levou?" na própria página. */
var hmBadgeList=[], hmPop=null;
function hmFindEl(doc,row){
  if(row.id){ var byId=null; try{byId=doc.getElementById(row.id);}catch(e){} if(byId)return byId; }
  var txt=String(row.k||"").trim().toLowerCase();
  if(!txt||txt.charAt(0)==="(")return null;
  var cands=doc.querySelectorAll("a,button,[role=button],input[type=submit]");
  for(var i=0;i<cands.length;i++){
    var t=(cands[i].textContent||cands[i].value||"").trim().toLowerCase();
    if(!t)continue;
    if(t===txt||t.indexOf(txt)===0||txt.indexOf(t)===0)return cands[i];
  }
  return null;
}
function badgeRows(){
  if(!hmPageData)return [];
  if(hmMode==="steps"){
    var st=hmStepList[hmStepIdx];
    if(!st)return [];
    return (hmPageData.choices||[]).filter(function(c){return c.step_id===st.id&&c.k})
      .map(function(c){return {k:c.k,id:"",n:c.n,s:null,tipo:"resposta"};});
  }
  return (hmPageData.elements||[]).slice(0,14);
}
function computeBadges(){
  hmBadgeList=[];
  closeHmPop();
  var box=document.getElementById("hmBadges");
  if(!box)return;
  if(hmMode!=="elements"&&hmMode!=="steps"){box.innerHTML="";return;}
  var fr=document.getElementById("hmFrame"), doc=null, win=null;
  try{doc=fr.contentDocument;win=fr.contentWindow;}catch(e){}
  if(!doc){box.innerHTML="";return;}
  var rows=badgeRows(), max=Math.max.apply(null,rows.map(function(r){return r.n||0}).concat([1]));
  rows.forEach(function(r,i){
    var el=hmFindEl(doc,r);
    if(!el)return;
    var rect=el.getBoundingClientRect();
    if(!rect.width&&!rect.height)return;
    hmBadgeList.push({
      x:rect.left+(win.scrollX||0)+rect.width-6,
      y:rect.top+(win.scrollY||0)+8,
      n:r.n,label:r.k,sub:r.s,tipo:r.tipo,hot:(r.n||0)>=max*0.5,i:i
    });
  });
  box.innerHTML=hmBadgeList.map(function(b,i){
    var unidade=(b.tipo==="resposta"?"escolha":"clique")+(b.n===1?"":"s");
    return '<button class="hm-badge'+(b.hot?'':' cool')+'" data-i="'+i+'" title="'+esc(b.label)+' — '+b.n+' '+unidade+'">'+b.n+'</button>';
  }).join("");
  [].forEach.call(box.querySelectorAll(".hm-badge"),function(el){
    el.addEventListener("click",function(e){e.stopPropagation();openHmPop(Number(el.dataset.i));});
  });
  positionBadges(document.getElementById("hmViewport").scrollTop);
}
function positionBadges(st){
  var box=document.getElementById("hmBadges");
  if(!box)return;
  var els=box.querySelectorAll(".hm-badge");
  for(var i=0;i<els.length;i++){
    var b=hmBadgeList[Number(els[i].dataset.i)];
    if(!b)continue;
    var y=b.y-st;
    if(y<-20||y>hmVH+20){els[i].style.display="none";continue;}
    els[i].style.display="";
    els[i].style.left=Math.max(18,Math.min(hmW-18,b.x))+"px";
    els[i].style.top=y+"px";
  }
  if(hmPop)positionHmPop(st);
}
function openHmPop(i){
  var b=hmBadgeList[i];
  if(!b)return;
  closeHmPop();
  var box=document.getElementById("hmBadges");
  var el=document.createElement("div");
  el.className="hm-pop";
  el.innerHTML='<span class="x">&times;</span><b>'+esc(b.label)+'</b>'+
    '<span class="n">'+b.n+'</span> '+(b.tipo==="resposta"?"escolhas":"cliques")+
    (b.sub!=null?'<div style="margin-top:6px">'+b.sub+' sessões diferentes</div>':'')+
    (b.tipo&&b.tipo!=="resposta"?'<div style="margin-top:4px">tipo: '+esc(b.tipo)+'</div>':'');
  el.addEventListener("click",function(e){e.stopPropagation();if(e.target.className==="x")closeHmPop();});
  box.appendChild(el);
  hmPop={el:el,b:b};
  positionHmPop(document.getElementById("hmViewport").scrollTop);
}
function positionHmPop(st){
  if(!hmPop)return;
  var w=hmPop.el.offsetWidth||190, h=hmPop.el.offsetHeight||90;
  var x=Math.max(6,Math.min(hmW-w-6,hmPop.b.x-w/2));
  var y=hmPop.b.y-st+14;
  if(y+h>hmVH-6)y=Math.max(6,hmPop.b.y-st-h-14);
  hmPop.el.style.left=x+"px";hmPop.el.style.top=y+"px";
}
function closeHmPop(){ if(hmPop){try{hmPop.el.remove()}catch(e){} hmPop=null;} }
function measureAndLayout(){
  var fr=document.getElementById("hmFrame");
  var H0=0;
  try{H0=fr.contentDocument.documentElement.scrollHeight||fr.contentDocument.body.scrollHeight;}catch(e){H0=0;}
  if(!H0){document.getElementById("hmNote").innerHTML='<span style="color:var(--red-ink)">Não consegui medir a página (CORS). Abra o dashboard em nova.inspiracred.com.br (mesma origem das páginas).</span>';return;}
  hmH0=H0;
  document.getElementById("hmInner").style.height=H0+"px";
  var vp=document.getElementById("hmViewport");
  vp.style.height=Math.min(hmVH,H0)+"px";
  drawSlice();
  computeBadges();
  detectSteps();
}
function loadHeatmap(){
  var page=document.getElementById("hmPageSel").value;
  var dev=document.getElementById("hmDevice").value;
  var dims=hmDeviceDims(dev), W=dims.w;
  var per=currentRange();
  var fr=document.getElementById("hmFrame"), cv=document.getElementById("hmCanvas");
  hmW=W; hmVH=dims.vh; hmH0=0;
  if(hmObs){try{hmObs.disconnect()}catch(e){}hmObs=null;}
  document.getElementById("hmNote").textContent="Carregando página e cliques…";
  // dimensiona o palco fixo (W × VH); vh dentro do iframe fica preso a VH.
  var vp=document.getElementById("hmViewport"), sticky=document.getElementById("hmSticky");
  vp.style.width=W+"px"; vp.scrollTop=0;
  sticky.style.width=W+"px"; sticky.style.height=hmVH+"px";
  cv.width=W; cv.height=hmVH; cv.getContext("2d").clearRect(0,0,W,hmVH);
  document.getElementById("hmInner").style.height=hmVH+"px";
  fr.src=location.origin+(HM_PATHS[page]||"/");
  var qs="?page="+encodeURIComponent(page)+"&device="+dev+"&start="+per.start+"&end="+per.end;
  var pdata=fetch("${API}/heatmap"+qs+"&_="+Date.now()).then(function(r){return r.json()});
  var pframe=new Promise(function(res){fr.onload=function(){res();};});
  Promise.all([pdataGuard(pdata),pframe]).then(function(r){
    hmLast=r[0]||{points:[],count:0,page:page,range:{start:"",end:""}};
    hmStageNote();
    try{
      var doc=fr.contentDocument;
      if(doc){
        // força imagens lazy (same-origin) → altura estabiliza sem depender de scroll
        doc.querySelectorAll('img[loading="lazy"]').forEach(function(im){im.loading="eager";});
        // esconde a barra do iframe (o scroll é controlado pelo viewport externo via scrollTo)
        if(!doc.getElementById("__ic_hm_style")){var st=doc.createElement("style");st.id="__ic_hm_style";st.textContent="html{scrollbar-width:none}html::-webkit-scrollbar,body::-webkit-scrollbar{width:0;height:0;display:none}";(doc.head||doc.documentElement).appendChild(st);}
      }
      if(doc&&"ResizeObserver"in window){hmObs=new ResizeObserver(function(){measureAndLayout();});hmObs.observe(doc.documentElement);}
    }catch(e){}
    measureAndLayout();
    [200,700,1600].forEach(function(ms){setTimeout(measureAndLayout,ms);});
  });
}
function pdataGuard(p){return p.then(function(d){return d}).catch(function(){return null});}

/* ---- Mapa de calor: os outros 3 modos ----
   Tudo sai do /api/pagemap, que lê o que já gravamos: evento scroll_depth (marcos
   25/50/75/100), section_view (blocos com data-section), tabela clicks (elementos)
   e os eventos form_step/form_step_choice do formulário multi-step. */
var hmMode="clicks", hmPageData=null, hmPageLoaded="";
var HM_VIEWS=["clicks","depth","elements","steps"];
var hmStepList=[], hmStepIdx=0;
var HM_TITLE={
  clicks:["Onde as pessoas clicam","quanto mais quente, mais toques naquele ponto"],
  depth:["Até onde a página é vista","a cor esfria conforme menos gente chega"],
  elements:["O que foi clicado","clique numa etiqueta para ver o detalhe"],
  steps:["Etapa por etapa","navegue pelas perguntas e veja o que respondem"]
};
var HM_PANEL={
  clicks:["Elementos mais clicados","o mesmo dado, em lista"],
  depth:["Quem chega em cada trecho","marcos e seções lidas"],
  elements:["Ranking de cliques","botões e links da página"],
  steps:["Funil pergunta a pergunta","onde as pessoas desistem"]
};

function setHmMode(mode){
  hmMode=mode;
  ["clicks","depth","elements","steps"].forEach(function(m){
    var b=document.getElementById("hmmode-"+m);
    if(b)b.classList.toggle("active",m===mode);
  });
  document.getElementById("hmStageTitle").textContent=HM_TITLE[mode][0];
  document.getElementById("hmStageHint").textContent=HM_TITLE[mode][1];
  document.getElementById("hmPanelTitle").textContent=HM_PANEL[mode][0];
  document.getElementById("hmPanelHint").textContent=HM_PANEL[mode][1];
  var pageNow=document.getElementById("hmPageSel").value;
  if(hmPageLoaded!==pageNow)loadPageMap();
  if(!hmH0)loadHeatmap(); else {drawSlice();computeBadges();}
  renderHmPanel(); hmStageNote(); hmLegend();
}

// Nota acima do palco: muda com o modo, sempre dizendo de onde vem o número.
function hmStageNote(){
  var el=document.getElementById("hmNote");
  if(!el)return;
  var d=hmPageData||{}, page=document.getElementById("hmPageSel").value;
  var dev=document.getElementById("hmDevice").value;
  var DEVN={mobile:"Mobile",tablet:"Tablet",desktop:"Desktop"};
  if(hmMode==="clicks"){
    var bd=(hmLast&&hmLast.by_device)||{mobile:0,tablet:0,desktop:0};
    el.innerHTML='<b>'+((hmLast&&hmLast.count)||0)+'</b> toques em <b>'+label(page)+'</b> · '+(DEVN[dev]||dev)+
      ' <span style="color:var(--muted)">(no período: mobile '+bd.mobile+' · tablet '+bd.tablet+' · desktop '+bd.desktop+')</span>';
  }else if(hmMode==="depth"){
    el.innerHTML='Faixa colorida por cima da página: <b>quente</b> onde quase todo mundo chegou, <b>azul</b> onde quase ninguém desceu. '+
      'Base: <b>'+((d.sessions)||0)+'</b> sessões · rolagem média <b>'+(d.sessions?avgDepth(d):0)+'%</b>.';
  }else if(hmMode==="elements"){
    el.innerHTML='As etiquetas laranja/azul ficam em cima dos botões e links reais. <b>Clique numa etiqueta</b> para ver quantos cliques e quantas sessões.';
  }else{
    el.innerHTML=hmStepList.length
      ? 'Escolha a etapa acima: a página abaixo pula para aquela pergunta e as etiquetas mostram <b>quantas pessoas escolheram cada resposta</b>.'
      : 'Esta página não tem etapas — é uma página única. Use os outros modos.';
  }
}
function hmLegend(){
  var el=document.getElementById("hmLegend");
  if(!el)return;
  if(hmMode==="clicks"||hmMode==="depth"){
    var txt=hmMode==="clicks"?["poucos cliques","muitos cliques"]:["quase ninguém chegou","todo mundo viu"];
    el.style.display="";
    el.innerHTML='<span>'+txt[0]+'</span>'+
      '<span class="ramp" style="background:linear-gradient(90deg,#0b2d72,#22d3ee,#10b981,#f59e0b,#ef4444)"></span>'+
      '<span>'+txt[1]+'</span>';
  }else{ el.style.display="none"; el.innerHTML=""; }
}

/* Páginas com etapas (hoje o formulário) expõem window.inspiraFormPreview no iframe.
   Se existir, montamos a barra de etapas — ela vale pra TODOS os modos, pra dar pra
   ver clique, profundidade e respostas em cada pergunta. */
function detectSteps(){
  var bar=document.getElementById("hmSteps");
  var fr=document.getElementById("hmFrame"), api=null;
  try{ api=fr.contentWindow&&fr.contentWindow.inspiraFormPreview; }catch(e){}
  if(!api||!api.steps){ hmStepList=[]; bar.innerHTML=""; bar.style.display="none"; return; }
  try{ hmStepList=api.steps()||[]; }catch(e){ hmStepList=[]; }
  if(!hmStepList.length){ bar.innerHTML=""; bar.style.display="none"; return; }
  if(hmStepIdx>hmStepList.length-1)hmStepIdx=0;
  bar.style.display="";
  bar.innerHTML='<span class="am-tag" style="align-self:center">Etapas</span>'+hmStepList.map(function(s,i){
    return '<button class="hm-step-btn'+(i===hmStepIdx?' active':'')+'" data-i="'+i+'" title="'+esc(s.title||s.id)+'">'+(i+1)+'. '+esc(s.title||s.id)+'</button>';
  }).join("");
  [].forEach.call(bar.querySelectorAll(".hm-step-btn"),function(b){
    b.addEventListener("click",function(){ goHmStep(Number(b.dataset.i)); });
  });
}
function goHmStep(i){
  hmStepIdx=i;
  var fr=document.getElementById("hmFrame");
  try{ fr.contentWindow.inspiraFormPreview.goTo(i); }catch(e){}
  var bar=document.getElementById("hmSteps");
  [].forEach.call(bar.querySelectorAll(".hm-step-btn"),function(b){
    b.classList.toggle("active",Number(b.dataset.i)===i);
  });
  setTimeout(function(){ measureAndLayout(); computeBadges(); renderHmPanel(); },90);
}

function renderHmPanel(){
  var box=document.getElementById("hmPanel");
  if(!box)return;
  var d=hmPageData;
  if(!d){box.innerHTML='<div class="empty">Clique em <b>Carregar</b> para trazer os dados desta página.</div>';return;}
  if(hmMode==="depth"){ box.innerHTML=depthPanelHTML(d); return; }
  if(hmMode==="steps"){ box.innerHTML=stepsPanelHTML(d); return; }
  box.innerHTML=elementsPanelHTML(d);
}

function loadPageMap(){
  var page=document.getElementById("hmPageSel").value;
  var r=currentRange();
  var qs="?page="+encodeURIComponent(page)+"&start="+r.start+"&end="+r.end;
  document.getElementById("hmKpis").innerHTML='<div class="kpi"><div class="label">Carregando…</div><div class="val">—</div><div class="sub"></div></div>';
  fetch("${API}/pagemap"+qs+"&_="+Date.now()).then(function(r){return r.json()}).then(function(d){
    hmPageData=d; hmPageLoaded=page;
    renderPageMapKpis(d); renderHmPanel(); hmStageNote(); hmLegend();
    drawSlice(); computeBadges();
  }).catch(function(){
    document.getElementById("hmKpis").innerHTML='<div class="kpi"><div class="label">Erro</div><div class="val">—</div><div class="sub">não consegui carregar</div></div>';
  });
}

function scrollReach(d){
  var m={25:0,50:0,75:0,100:0};
  (d.scroll||[]).forEach(function(r){ if(m[r.pct]!==undefined)m[r.pct]=Number(r.n||0); });
  return m;
}
function avgDepth(d){
  // aproximação honesta: cada pessoa conta pelo marco MAIS FUNDO que atingiu.
  var m=scrollReach(d), s=d.sessions||0;
  if(!s)return 0;
  var only25=Math.max(0,m[25]-m[50]), only50=Math.max(0,m[50]-m[75]), only75=Math.max(0,m[75]-m[100]);
  var nunca=Math.max(0,s-m[25]);
  var soma=nunca*12+only25*37+only50*62+only75*87+m[100]*100;
  return Math.round(soma/s);
}

function renderPageMapKpis(d){
  var m=scrollReach(d), s=d.sessions||0;
  var clicks=(d.elements||[]).reduce(function(a,x){return a+Number(x.n||0)},0);
  var steps=(d.steps||[]).length;
  var leadN=(d.leads&&d.leads.sessions)||0, leadTotal=(d.leads&&d.leads.total)||0;
  var kpis=[
    ["Sessões na página",pretty(s),pretty(d.views)+" acessos"],
    ["Rolagem média",s?avgDepth(d)+"%":"—","da altura da página"],
    ["Chegaram ao fim",s?pct(m[100],s)+"%":"—",pretty(m[100])+" pessoas"],
    ["Cliques registrados",pretty(clicks),(d.elements||[]).length+" elementos diferentes"],
    [steps?"Etapas medidas":"Seções lidas",steps?String(steps):String((d.sections||[]).length),steps?"perguntas do formulário":"blocos com data-section"],
    // Leads da página: denominador é a sessão (mesma base dos outros cards), não o envio,
    // pra ler direto como taxa de conversão. Quando alguém envia mais de uma vez, o total
    // de envios aparece no rodapé do card.
    ["Enviaram o formulário",pretty(leadN),s?pct(leadN,s)+"% das sessões na página":pretty(leadTotal)+" envios"]
  ];
  document.getElementById("hmKpis").innerHTML=kpis.map(function(k){
    return '<div class="kpi"><div class="label">'+k[0]+'</div><div class="val">'+k[1]+'</div><div class="sub"><b>'+k[2]+'</b></div></div>';
  }).join("");
}

function depthPanelHTML(d){
  var s=d.sessions||0, m=scrollReach(d);
  if(!s)return '<div class="empty">Sem acessos nesta página no período.</div>';
  var bands=[
    ["Primeira dobra (topo)",s,"todo mundo que abriu a página"],
    ["Passou de 25%",m[25],"rolou para além do início"],
    ["Chegou na metade",m[50],"metade da página"],
    ["Chegou em 75%",m[75],"trecho final"],
    ["Chegou ao fim",m[100],"viu o rodapé"]
  ];
  var html='<div class="depth-scale">'+bands.map(function(b){
    var p=pct(b[1],s);
    // a barra de fundo É o dado: quanto mais larga e quente, mais gente chegou ali
    var color=p>=70?"#10b981":(p>=40?"#f59e0b":"#ef4444");
    return '<div class="depth-band">'+
      '<span class="bg" style="background:linear-gradient(90deg,'+color+' '+p+'%,transparent '+p+'%)"></span>'+
      '<span class="row"><span class="who">'+esc(b[0])+'</span><span class="pc">'+p+'%</span></span>'+
      '<div class="sub">'+pretty(b[1])+' de '+s+' sessões · '+esc(b[2])+'</div>'+
    '</div>';
  }).join("")+'</div>';
  var perdaTopo=100-pct(m[25],s);
  html+='<div class="fold-note"><b>Leitura rápida:</b> '+perdaTopo+'% das pessoas não passam do topo — '+
    'é o trecho que precisa segurar a atenção. Rolagem média: <b>'+avgDepth(d)+'%</b> da altura total.</div>';
  var secs=(d.sections||[]).filter(function(r){return r.k});
  html+='<div class="h2row" style="margin-top:18px"><h2>Seções realmente lidas</h2><span class="hint">bloco a bloco</span></div>';
  if(!secs.length)html+='<div class="empty">Esta página não tem blocos marcados com <b>data-section</b>.</div>';
  else{
    var mx=Math.max.apply(null,secs.map(function(r){return r.n}).concat([1]));
    html+=barList(secs.map(function(r){return {lbl:r.k,val:r.n,sub:s?pct(r.n,s)+"%":"",w:r.n/mx};}));
  }
  return html;
}

function elementsPanelHTML(d){
  var rows=d.elements||[];
  if(!rows.length)return '<div class="empty">Nenhum clique registrado nesta página no período.</div>';
  var total=rows.reduce(function(a,r){return a+Number(r.n||0)},0);
  var max=Math.max.apply(null,rows.map(function(r){return r.n}).concat([1]));
  return '<div class="hint" style="display:block;margin:0 0 12px">'+total+' cliques em '+rows.length+' elementos · o rótulo é o texto do botão/link</div>'+
    barList(rows.map(function(r){
      var extra=(r.tipo?r.tipo:(r.id?"#"+r.id:""));
      return {lbl:r.k+(extra?"  ("+extra+")":""),val:r.n,sub:r.s+" sessões",w:r.n/max};
    }));
}

function stepsPanelHTML(d){
  var steps=(d.steps||[]).filter(function(r){return r.k});
  if(!steps.length){
    return '<div class="empty">'+((d.page==="home_equity_form")
      ? 'Ainda sem dados de etapa. O rastreio pergunta a pergunta entrou agora — os números aparecem conforme as pessoas usarem o formulário.'
      : 'Esta página não tem etapas: é uma página única, sem perguntas em sequência. Use os outros modos.')+'</div>';
  }
  var first=Number(steps[0].n||0);
  var html=steps.map(function(st,i){
    var n=Number(st.n||0);
    var prev=i?Number(steps[i-1].n||0):n;
    var drop=prev?Math.max(0,prev-n):0;
    return '<div class="step-row">'+
      '<span class="step-n">'+(i+1)+'</span>'+
      '<span><span class="step-q" title="'+esc(st.title||st.k)+'">'+esc(st.title||st.k)+'</span>'+
        '<span class="step-bar"><span style="width:'+Math.max(3,pct(n,first||1))+'%"></span></span>'+
        (drop?'<div class="step-drop">−'+drop+' pessoa'+(drop===1?'':'s')+' desistiram aqui ('+pct(drop,prev)+'%)</div>':'')+
      '</span>'+
      '<span class="step-side"><b>'+n+'</b><small>'+pct(n,first||1)+'% do início</small></span>'+
    '</div>';
  }).join("");

  var byStep={};
  (d.choices||[]).forEach(function(c){ if(!c.k)return; (byStep[c.step_id]=byStep[c.step_id]||[]).push(c); });
  var keys=steps.map(function(s){return s.k}).filter(function(k){return byStep[k]});
  html+='<div class="h2row" style="margin-top:18px"><h2>Respostas escolhidas</h2><span class="hint">o que respondem em cada pergunta</span></div>';
  if(!keys.length){ html+='<div class="empty">Ainda sem respostas registradas neste período.</div>'; return html; }
  html+=keys.map(function(k){
    var st=steps.filter(function(s){return s.k===k})[0]||{};
    var list=byStep[k].sort(function(a,b){return b.n-a.n});
    var tot=list.reduce(function(a,c){return a+Number(c.n||0)},0);
    return '<div style="margin-bottom:14px">'+
      '<div class="step-q" title="'+esc(st.title||k)+'">'+esc(st.title||k)+'</div>'+
      '<div class="choice-chips">'+list.map(function(c){
        return '<span class="choice-chip">'+esc(c.k)+' <b>'+c.n+'</b> <small>('+pct(c.n,tot)+'%)</small></span>';
      }).join("")+'</div>'+
    '</div>';
  }).join("");
  return html;
}

/* ---- Monta os três filtros multi-seleção ----
   Origem: as opções vêm de /api/campaigns (campFillSrcOptions). Página e classificação
   têm lista fixa, então já nascem prontas. */
mselInit("src",{rotulo:"Origem",inicial:META_SOURCES.slice(),vazio:"todas",onApply:function(){
  campSel={camp:null,med:null}; campLevel="campaign"; // troca de origem reinicia a navegação
  syncSaveBtn(); loadAll();
}});
var PAGE_OPTS=[
  {value:"landing_page",label:"Simulação"},
  {value:"home_equity_lp",label:"Home Equity"},
  {value:"home_equity_form",label:"Typeform"},
  {value:"home_institucional",label:"Site institucional"},
  {value:"link_bio",label:"Link na bio"},
  {value:"obrigado_simulacao",label:"Obrigado · Simulação"},
  {value:"obrigado_home_equity",label:"Obrigado · Home Equity"},
  {value:"obrigado_formulario",label:"Obrigado · Formulário"},
  {value:"obrigado_auto",label:"Obrigado · Auto"},
  {value:"obrigado_nao_elegivel",label:"Obrigado · Não elegível"},
  {value:"obrigado_home",label:"Obrigado · Site institucional"},
  {value:"obrigado_home_nao_elegivel",label:"Obrigado · Site institucional não elegível"}
];
mselInit("page",{rotulo:"Página",inicial:[],vazio:"todas",fixo:true,onApply:function(){syncSaveBtn();loadAll();}});
mselSetOptions("page",PAGE_OPTS);
var KIND_OPTS=[
  {value:"home_equity_mql",label:"MQL"},
  {value:"home_equity",label:"Lead"},
  {value:"auto",label:"Lead automotivo"},
  {value:"institucional",label:"Lead site institucional"},
  {value:"baixo_valor",label:"Lead desqualificado"},
  {value:"rural",label:"Imóvel rural"},
  {value:"descarte",label:"Sem imóvel/veículo"}
];
// a classificação filtra no cliente: não recarrega, só redesenha a tabela
mselInit("kind",{rotulo:"Classificação",inicial:[],vazio:"todas",fixo:true,onApply:function(){renderLeads();}});
mselSetOptions("kind",KIND_OPTS);

document.getElementById("b2cRange").addEventListener("change",showB2CWindow);
document.getElementById("b2cCampaign").addEventListener("change",renderB2CFunnel);
document.getElementById("b2cCompare").addEventListener("change",renderB2CFunnel);
document.getElementById("refresh").addEventListener("click",function(){if(activeTab==="b2c")loadB2CFunnel(true);else loadAll();});
document.getElementById("rangeSel").addEventListener("change",function(){
  var custom=this.value==="custom";
  document.getElementById("customRange").style.display=custom?"inline-flex":"none";
  // ao entrar no modo personalizado, semeia com o período que estava valendo
  if(custom&&!document.getElementById("dateFrom").value){
    document.getElementById("dateFrom").value=daysAgo(29);
    document.getElementById("dateTo").value=new Date().toISOString().slice(0,10);
  }
  loadAll();
});
document.getElementById("dateFrom").addEventListener("change",loadAll);
document.getElementById("dateTo").addEventListener("change",loadAll);
document.getElementById("openPage").addEventListener("click",function(){
  var l=currentPageList(); var u=l.length===1?PAGE_URLS[l[0]]:null;
  if(u)window.open(u,"_blank","noopener");
});
document.getElementById("csvBtn").addEventListener("click",exportCSV);
document.getElementById("srcAll").addEventListener("click",function(){mselAtalho("src",[]);});
document.getElementById("srcOnlyMeta").addEventListener("click",function(){mselAtalho("src",metaSourceValues());});
document.getElementById("pageAll").addEventListener("click",function(){mselAtalho("page",[]);});
document.getElementById("pageCapt").addEventListener("click",function(){mselAtalho("page",["landing_page","home_equity_lp","home_equity_form","home_institucional"]);});
document.getElementById("kindAll").addEventListener("click",function(){mselAtalho("kind",[]);});
document.getElementById("kindConv").addEventListener("click",function(){mselAtalho("kind",["home_equity","home_equity_mql","auto","institucional"]);});
document.querySelectorAll("[data-msel-apply]").forEach(function(btn){
  btn.addEventListener("click",function(){mselToggle(btn.getAttribute("data-msel-apply"),false);});
});
// clicar fora (ou Esc) fecha os painéis — é ao fechar que o filtro é aplicado
document.addEventListener("click",mselCloseAll);
document.addEventListener("keydown",function(e){if(e.key==="Escape")mselCloseAll();});
/* ---- Filtro padrão salvo (por navegador, via localStorage) ----
   Guarda página + origem + período. Ao abrir o dashboard, se houver algo salvo, os
   seletores já vêm preenchidos com ele antes do 1º loadAll(). É por navegador porque é
   preferência de quem abre — não faz sentido gravar no servidor pra todo mundo. */
var FILTER_KEY="ic_dash_filter";
function saveFilter(){
  var f=currentFilterSnapshot();
  try{ localStorage.setItem(FILTER_KEY,JSON.stringify(f)); }catch(e){}
  var b=document.getElementById("saveFilter");
  b.textContent="★ Filtro salvo"; b.classList.add("saved");
  setTimeout(function(){ syncSaveBtn(); },1800);
}
function clearFilter(){
  try{ localStorage.removeItem(FILTER_KEY); }catch(e){}
  syncSaveBtn();
}
function readSavedFilter(){
  try{ return JSON.parse(localStorage.getItem(FILTER_KEY)||"null"); }catch(e){ return null; }
}
function currentFilterSnapshot(){
  return {page:currentPage(),src:currentSrc(),days:document.getElementById("rangeSel").value,
          de:document.getElementById("dateFrom").value,ate:document.getElementById("dateTo").value};
}
function savedFilterMatches(s){
  if(!s)return false;
  var c=currentFilterSnapshot();
  return s.page===c.page&&s.src===c.src&&String(s.days)===c.days&&
    (c.days!=="custom"||(String(s.de||"")===c.de&&String(s.ate||"")===c.ate));
}
// Reflete no botão se o filtro atual é o que está salvo (estrela cheia = salvo/igual).
function syncSaveBtn(){
  var b=document.getElementById("saveFilter"); if(!b)return;
  var s=readSavedFilter();
  var igual=savedFilterMatches(s);
  b.classList.toggle("saved",!!igual);
  b.title=igual?"Este é o filtro padrão deste navegador — clique para remover":"Guardar página, origem e período como padrão deste navegador";
  b.textContent=igual?"★ Filtro salvo":"☆ Salvar filtro";
}
// Aplica o filtro salvo no carregamento. A lista de origens só é montada depois que
// /api/campaigns responde — como o estado dos filtros são listas (e não as <option> de
// um select), basta atribuir: o painel se desenha certo quando abrir.
function txtParaLista(v){return (v==null||v==="all"||v==="")?[]:String(v).split(",").filter(Boolean)}
function applySavedFilter(){
  var s=readSavedFilter(); if(!s)return;
  var rangeSel=document.getElementById("rangeSel");
  if(s.page!=null) mselSet("page",txtParaLista(s.page));
  if(s.src!=null){ var srcs=txtParaLista(s.src); if(srcs.length===1&&srcs[0]==="meta_ads")srcs=META_SOURCES.slice(); mselSet("src",srcs); campSrc=currentSrcList(); }
  if(s.days){
    rangeSel.value=String(s.days);
    if(s.days==="custom"){
      document.getElementById("customRange").style.display="inline-flex";
      if(s.de)document.getElementById("dateFrom").value=s.de;
      if(s.ate)document.getElementById("dateTo").value=s.ate;
    }
  }
}
document.getElementById("saveFilter").addEventListener("click",function(){
  var s=readSavedFilter();
  var igual=savedFilterMatches(s);
  if(igual) clearFilter(); else saveFilter();
});
// (página e origem chamam syncSaveBtn no onApply do próprio filtro, ao fechar o painel)
document.getElementById("rangeSel").addEventListener("change",syncSaveBtn);
document.getElementById("dateFrom").addEventListener("change",syncSaveBtn);
document.getElementById("dateTo").addEventListener("change",syncSaveBtn);
// (a origem chama syncSaveBtn dentro do srcTogglePanel, ao fechar o painel)
document.getElementById("criteriaBtn").addEventListener("click",openCriteria);
document.getElementById("criteriaClose").addEventListener("click",function(){document.getElementById("criteriaModal").classList.remove("show");});
document.getElementById("criteriaModal").addEventListener("click",function(e){if(e.target.id==="criteriaModal")this.classList.remove("show");});
document.getElementById("modalClose").addEventListener("click",closeModal);
document.getElementById("leadModal").addEventListener("click",function(e){if(e.target.id==="leadModal")closeModal()});
applySavedFilter();
syncSaveBtn();
showTab("overview");
loadAll();
</script>
</body>
</html>`;
