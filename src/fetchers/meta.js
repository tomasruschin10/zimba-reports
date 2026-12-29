// Meta Ads — insights diarios (time_increment=1) a nivel campaña y a nivel ad.
// MANTENIMIENTO: Meta rota la versión ~cada 3 meses. Cambiá META_API_VERSION.

const PURCHASE_TYPES = ["purchase", "omni_purchase", "offsite_conversion.fb_pixel_purchase"];
// Mayorista: no hay compras. Leads = conversión custom; Mensajes = conversaciones iniciadas.
const LEAD_TYPE = "offsite_conversion.custom.787145440823288";
const MSG_TYPE = "onsite_conversion.messaging_conversation_started_7d";

// ── Reintentos ──────────────────────────────────────────────────────────────
// Meta se cae sola cada tanto con errores opacos y transitorios. Sin reintentos,
// un parpadeo de 2 segundos deja al cliente sin esa cuenta hasta el próximo build.
// Códigos transitorios conocidos:
//   1   unknown error            2   service temporarily unavailable
//   4   application request limit reached
//   17  user request limit reached
//   32  page request limit       613 calls per hour exceeded
const TRANSIENT = new Set([1, 2, 4, 17, 32, 613]);

// PERO: hay subcódigos que vienen disfrazados de "transitorio" y no lo son.
// Todos significan lo mismo: "esta consulta pide demasiada data para responder
// sincrónicamente". Reintentarla es tiempo perdido — la misma consulta va a
// fallar siempre. Verificado el 19/8 en el Graph API Explorer: la cuenta
// Minorista de Chill Out a nivel ad con actions/action_values falla igual a 3
// meses que a 1 mes, mientras que sin esos dos campos responde en 3 segundos.
// Los marcamos como permanentes para cortar rápido y caer al async job.
//   1504043 / 1504044  la consulta no entra sincrónica
//   1504018            idem, pero Meta lo devuelve como "Invalid parameter"
//                      (code 100). Es el que rompía Minorista: al no estar acá,
//                      se trataba como error permanente y se perdía la cuenta.
//   1487534            límite de data por llamada (documentado por Meta)
const DEMASIADA_DATA = new Set([1504043, 1504044, 1504018, 1487534]);

const BACKOFF_MS = [3000, 8000, 20000, 45000]; // 4 reintentos, esperas crecientes
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pide una URL y devuelve el JSON. Reintenta ante errores transitorios de Meta
// o caídas de red. Los errores permanentes (token inválido, permisos, y los
// subcódigos de "demasiada data") explotan en el acto.
async function fetchJSON(url, opciones = {}) {
  let lastErr;
  for (let intento = 0; intento <= BACKOFF_MS.length; intento++) {
    if (intento > 0) {
      const espera = BACKOFF_MS[intento - 1];
      console.warn(`    Meta reintento ${intento}/${BACKOFF_MS.length} en ${espera / 1000}s (${lastErr.message})`);
      await sleep(espera);
    }
    try {
      const res = await fetch(url, opciones);
      const body = await res.json();
      if (body.error) {
        const err = new Error(`Meta API: ${body.error.message} (code ${body.error.code}${body.error.error_subcode ? `/${body.error.error_subcode}` : ""})`);
        err.code = body.error.code;
        err.subcode = body.error.error_subcode;
        if (DEMASIADA_DATA.has(Number(err.subcode))) throw err;      // async job
        if (!TRANSIENT.has(Number(body.error.code))) throw err;      // permanente
        lastErr = err;
        continue;
      }
      return body;
    } catch (e) {
      if (DEMASIADA_DATA.has(Number(e.subcode))) throw e;
      if (e.code !== undefined && !TRANSIENT.has(Number(e.code))) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

const esDemasiadaData = (e) => DEMASIADA_DATA.has(Number(e?.subcode));

function pickAction(arr, type) {
  if (!Array.isArray(arr)) return 0;
  const h = arr.find((a) => a.action_type === type);
  return h ? Number(h.value) || 0 : 0;
}
// Leads configurables por cuenta (clients.json → meta.accounts[].leadTypes).
// Lista de grupos: cada grupo suma una vez. Un grupo puede ser un tipo o una
// lista de alternativas por prioridad (se toma la primera que aparezca), para
// no contar dos veces el mismo lead (ej. lead_grouped ya incluye leadgen.other).
// Sin leadTypes, se usa el lead de siempre (conversión custom de Mayorista).
export function pickLeads(arr, leadTypes) {
  if (!leadTypes || !leadTypes.length) return pickAction(arr, LEAD_TYPE);
  if (!Array.isArray(arr)) return 0;
  let total = 0;
  for (const g of leadTypes) {
    const alts = Array.isArray(g) ? g : [g];
    for (const t of alts) { const h = arr.find((a) => a.action_type === t); if (h) { total += Number(h.value) || 0; break; } }
  }
  return total;
}
function pickPurchase(arr) {
  if (!Array.isArray(arr)) return 0;
  for (const t of PURCHASE_TYPES) { const h = arr.find((a) => a.action_type === t); if (h) return Number(h.value) || 0; }
  return 0;
}
// Cuentas de Meta fuera del Business de Zimba (ej. Anakata): clients.json → meta[].tokenEnv con el
// nombre del secret que tiene el token del usuario del sistema de ESE Business.
const TOKENS = new Map();
export function registrarTokenMeta(adAccountId, tokenEnv) {
  if (!adAccountId || !tokenEnv) return;
  const t = process.env[tokenEnv];
  if (!t) throw new Error(`Falta el secret ${tokenEnv}`);
  TOKENS.set(String(adAccountId).replace(/^act_/, ""), t);
}
// Segunda métrica por cuenta (clients.json → meta[].msgNames, ej. Anakata: "Initiate Checkout"
// en vez de mensajes). Se resuelve por nombre de conversión personalizada al arrancar.
const MSGS = new Map();
function pickMsgs(arr, adAccountId) {
  const t = MSGS.get(String(adAccountId || "").replace(/^act_/, ""));
  return t ? pickLeads(arr, t) : pickAction(arr, MSG_TYPE);
}
// Busca las conversiones personalizadas de la cuenta por nombre y devuelve sus action_type.
export async function resolverConversiones(adAccountId, nombres) {
  if (!nombres || !nombres.length) return null;
  const { token, version } = base(adAccountId);
  const id = String(adAccountId).startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  const url = new URL(`https://graph.facebook.com/${version}/${id}/customconversions`);
  url.searchParams.set("fields", "id,name"); url.searchParams.set("limit", "200"); url.searchParams.set("access_token", token);
  const lista = await fetchAll(url.toString());
  console.log(`    conversiones personalizadas: ${lista.map((c) => c.name).join(" · ") || "ninguna"}`);
  const tipos = [];
  for (const n of nombres) {
    const hits = lista.filter((c) => String(c.name).toLowerCase().includes(String(n).toLowerCase()));
    if (!hits.length) console.warn(`    ⚠ no encontré la conversión "${n}"`);
    for (const h of hits) tipos.push(`offsite_conversion.custom.${h.id}`);
  }
  return tipos.length ? tipos : null;
}
// Embudo (clients.json → meta[].embudo, ej. Anakata): link clicks, landing page views y add to cart.
const ATCS = new Map(); const EMBUDO = new Set();
export function registrarEmbudo(adAccountId, atcTipos) { const k = String(adAccountId).replace(/^act_/, ""); EMBUDO.add(k); if (atcTipos) ATCS.set(k, atcTipos); }
function embudo(r, adAccountId) {
  const k = String(adAccountId || "").replace(/^act_/, "");
  if (!EMBUDO.has(k)) return {};
  return { linkClicks: Number(r.inline_link_clicks) || 0, lpv: pickAction(r.actions, "landing_page_view"),
    atc: pickLeads(r.actions, ATCS.get(k) || [["offsite_conversion.fb_pixel_add_to_cart", "omni_add_to_cart", "add_to_cart"]]) };
}
// Tercera conversión por cuenta (clients.json → meta[].quoteNames, ej. Anakata: "Request Quote").
const QUOTES = new Map();
export function registrarQuotes(adAccountId, tipos) { if (tipos) QUOTES.set(String(adAccountId).replace(/^act_/, ""), tipos); }
function quotesDe(r, adAccountId) {
  const t = QUOTES.get(String(adAccountId || "").replace(/^act_/, ""));
  return t ? { quotes: pickLeads(r.actions, t) } : {};
}
// Objetivo de campaña + interacciones (clients.json → meta[].objetivos, ej. Anakata: separa
// Awareness de Conversión). Solo para las cuentas que lo piden, así no cambia nada en el resto.
const OBJ = new Set();
export function registrarObjetivos(adAccountId) { OBJ.add(String(adAccountId).replace(/^act_/, "")); }
const conObj = (adAccountId) => OBJ.has(String(adAccountId || "").replace(/^act_/, ""));
function objDe(r, adAccountId) {
  if (!conObj(adAccountId)) return {};
  // Seguidores de Instagram/página: Meta los reporta con distintos nombres de acción según la versión; tomamos el mayor.
  // Seguidores de Instagram: campo propio de Meta (instagram_profile_follow); si no viene, se busca en actions.
  const igf = r.instagram_profile_follow;
  const deCampo = Array.isArray(igf) ? igf.reduce((t, a) => t + (Number(a.value) || 0), 0) : Number(igf) || 0;
  const deActions = Array.isArray(r.actions) ? Math.max(0, ...r.actions.filter((a) => /follow/i.test(a.action_type) && !/unfollow/i.test(a.action_type)).map((a) => Number(a.value) || 0)) : 0;
  const seg = Math.max(deCampo, deActions);
  // Detalle por tipo de resultado (Somos Feed): leads de formulario, conversaciones y visitas al perfil.
  const formLeads = pickLeads(r.actions, [["onsite_conversion.lead_grouped", "lead", "leadgen.other"]]);
  const convs = pickAction(r.actions, "onsite_conversion.messaging_conversation_started_7d");
  const res = Array.isArray(r.results) ? r.results : [];
  const deRes = res.filter((x) => /profile_visit/i.test(x.indicator || "")).reduce((t, x) => t + (Number((x.values || [])[0]?.value) || 0), 0);
  const deAct = Array.isArray(r.actions) ? Math.max(0, ...r.actions.filter((a) => /profile_visit/i.test(a.action_type)).map((a) => Number(a.value) || 0)) : 0;
  return { objective: r.objective || "", engagement: pickAction(r.actions, "post_engagement"), followers: seg, formLeads, convs, profileVisits: Math.max(deRes, deAct) };
}
// Alcance por ventana fija (alcance no se puede sumar por día): una consulta por ventana,
// a nivel campaña y anuncio. windows = [{key, since, until}].
export async function fetchMetaReachWindows({ adAccountId }, windows) {
  const { token, version } = base(adAccountId);
  const out = {};
  for (const w of windows) {
    const o = (out[w.key] = { campaign: {}, ad: {} });
    for (const level of ["campaign", "ad"]) {
      const rows = await insights({
        level, time_range: JSON.stringify({ since: w.since, until: w.until }),
        fields: level === "campaign" ? "campaign_name,reach,frequency" : "ad_name,reach,frequency",
        limit: "500",
      }, { token, version, adAccountId });
      for (const r of rows) {
        const k = level === "campaign" ? r.campaign_name : r.ad_name;
        const prev = o[level][k] || { reach: 0 };
        o[level][k] = { reach: prev.reach + (Number(r.reach) || 0), frequency: Number(r.frequency) || 0 };
      }
    }
  }
  return out;
}
export function registrarMsgs(adAccountId, tipos) { if (tipos) MSGS.set(String(adAccountId).replace(/^act_/, ""), tipos); }
function base(adAccountId) {
  const token = TOKENS.get(String(adAccountId || "").replace(/^act_/, "")) || process.env.META_ACCESS_TOKEN;
  const version = process.env.META_API_VERSION || "v25.0";
  if (!token) throw new Error("Falta META_ACCESS_TOKEN");
  if (!adAccountId) throw new Error("Falta adAccountId");
  return { token, version };
}
async function fetchAll(url) {
  const out = []; let next = url, guard = 0;
  while (next && guard < 200) {
    const body = await fetchJSON(next);
    if (!Array.isArray(body.data)) throw new Error("Meta API: sin 'data'");
    out.push(...body.data); next = body.paging?.next || null; guard++;
  }
  return out;
}

// ── Async insights job ──────────────────────────────────────────────────────
// El camino que Meta documenta para consultas que no entran sincrónicamente:
// 1) POST al mismo endpoint /insights → devuelve un report_run_id
// 2) se consulta ese id hasta que async_status sea "Job Completed"
// 3) se leen los resultados en /{report_run_id}/insights, paginando normal
// Tarda más que una consulta directa, pero no tiene el límite de tiempo de
// respuesta que es justo lo que nos está matando en Minorista.
const POLL_MS = 5000;          // cada cuánto preguntamos si terminó
const POLL_MAX = 120;          // 120 × 5s = 10 minutos de techo

async function insightsAsync(params, { token, version, adAccountId }) {
  const url = new URL(`https://graph.facebook.com/${version}/${adAccountId}/insights`);
  url.searchParams.set("access_token", token);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const inicio = await fetchJSON(url.toString(), { method: "POST" });
  const runId = inicio.report_run_id;
  if (!runId) throw new Error("Meta API: el async job no devolvió report_run_id");
  console.log(`    Meta: async job ${runId} lanzado (la consulta no entra sincrónica)`);

  const estadoUrl = new URL(`https://graph.facebook.com/${version}/${runId}`);
  estadoUrl.searchParams.set("access_token", token);
  estadoUrl.searchParams.set("fields", "async_status,async_percent_completion");

  for (let i = 0; i < POLL_MAX; i++) {
    await sleep(POLL_MS);
    const estado = await fetchJSON(estadoUrl.toString());
    const status = estado.async_status;
    if (status === "Job Completed") {
      const res = new URL(`https://graph.facebook.com/${version}/${runId}/insights`);
      res.searchParams.set("access_token", token);
      res.searchParams.set("limit", "500");
      const filas = await fetchAll(res.toString());
      console.log(`    Meta: async job ${runId} listo (${filas.length} filas)`);
      return filas;
    }
    if (status === "Job Failed" || status === "Job Skipped") {
      throw new Error(`Meta API: async job ${runId} terminó en "${status}"`);
    }
  }
  throw new Error(`Meta API: async job ${runId} no terminó en ${(POLL_MS * POLL_MAX) / 60000} minutos`);
}

// Trae insights: primero por la vía rápida y, si Meta dice que la consulta es
// demasiado grande, por el async job. Las cuentas que hoy andan bien (Bacan,
// Mayorista) nunca llegan al segundo camino.
// Diagnóstico (sin tokens): qué devuelve Meta por cuenta. build.js lo publica en
// data/_diag.json para poder revisar desde afuera sin acceso a los logs.
export const metaDiag = {};
function anotar(ctx, params, filas) {
  const d = (metaDiag[ctx.adAccountId] ||= { consultas: [] });
  if (d.consultas.length >= 6) return;
  const f = filas[0] || null;
  d.consultas.push({
    level: params.level, fields: params.fields, breakdowns: params.breakdowns || null,
    filas: filas.length,
    clavesPrimeraFila: f ? Object.keys(f) : [],
    muestra: f ? { spend: f.spend ?? null, impressions: f.impressions ?? null, clicks: f.clicks ?? null, date_start: f.date_start } : null,
    conGasto: filas.filter((r) => Number(r.spend) > 0).length,
  });
}
// Prueba mínima: gasto de ayer a nivel cuenta, con la respuesta cruda (sin token).
export async function metaProbe({ adAccountId }) {
  const { token, version } = base(adAccountId);
  const url = new URL(`https://graph.facebook.com/${version}/${adAccountId}/insights`);
  url.searchParams.set("access_token", token);
  url.searchParams.set("fields", "account_currency,spend,impressions,clicks");
  url.searchParams.set("date_preset", "yesterday");
  try {
    const res = await fetch(url.toString());
    return { status: res.status, body: await res.json() };
  } catch (e) {
    return { error: e.message };
  }
}
async function insights(params, ctx) {
  const url = new URL(`https://graph.facebook.com/${ctx.version}/${ctx.adAccountId}/insights`);
  url.searchParams.set("access_token", ctx.token);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let filas;
  try {
    filas = await fetchAll(url.toString());
  } catch (e) {
    if (!esDemasiadaData(e)) throw e;
    filas = await insightsAsync(params, ctx);
  }
  anotar(ctx, params, filas);
  return filas;
}

// Pide seguidores de Instagram; si Meta rechaza ese campo, repite el pedido sin él (el reporte nunca se cae por esto).
async function insightsConSeguidores(params, ctx) {
  try { return await insights(params, ctx); }
  catch (e) {
    if (params.fields.includes(",results")) {
      console.error("  ⚠ Meta no aceptó results, sigo sin visitas al perfil:", e.message);
      return insightsConSeguidores({ ...params, fields: params.fields.replace(",results", "") }, ctx);
    }
    if (!params.fields.includes(",instagram_profile_follow")) throw e;
    console.error("  ⚠ Meta no aceptó instagram_profile_follow, sigo sin seguidores:", e.message);
    return insights({ ...params, fields: params.fields.replace(",instagram_profile_follow", "") }, ctx);
  }
}

export async function fetchMetaCampaignDaily({ adAccountId, leadTypes }, since, until) {
  const { token, version } = base(adAccountId);
  const rows = await insightsConSeguidores({
    level: "campaign",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: "campaign_name,spend,impressions,clicks,inline_link_clicks,actions,action_values" + (conObj(adAccountId) ? ",objective,instagram_profile_follow,results" : ""),
    limit: "500",
  }, { token, version, adAccountId });
  if (process.env.DEBUG_ACTIONS && String(adAccountId).includes(process.env.DEBUG_ACTIONS)) {
    const tipos = {};
    for (const r of rows) for (const a of r.actions || []) tipos[a.action_type] = (tipos[a.action_type] || 0) + Number(a.value);
    console.log("  [debug actions]", JSON.stringify(tipos));
  }
  return rows.map((r) => ({
    date: r.date_start, campaign_name: r.campaign_name,
    spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
    purchases: pickPurchase(r.actions), revenue: pickPurchase(r.action_values),
    leads: pickLeads(r.actions, leadTypes), messages: pickMsgs(r.actions, adAccountId), ...embudo(r, adAccountId), ...quotesDe(r, adAccountId), ...objDe(r, adAccountId),
  }));
}

export async function fetchMetaAdDaily({ adAccountId, leadTypes }, since, until) {
  const { token, version } = base(adAccountId);
  const rows = await insightsConSeguidores({
    level: "ad",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: "ad_name,adset_name,campaign_name,spend,impressions,clicks,inline_link_clicks,actions,action_values" + (conObj(adAccountId) ? ",objective,instagram_profile_follow,results" : ""),
    limit: "500",
  }, { token, version, adAccountId });
  return rows.map((r) => ({
    date: r.date_start, ad_name: r.ad_name, adset_name: r.adset_name || "", campaign_name: r.campaign_name || "",
    spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
    purchases: pickPurchase(r.actions), revenue: pickPurchase(r.action_values),
    leads: pickLeads(r.actions, leadTypes), messages: pickMsgs(r.actions, adAccountId), ...embudo(r, adAccountId), ...quotesDe(r, adAccountId), ...objDe(r, adAccountId),
  }));
}

// Demografía: breakdown age,gender (a nivel cuenta, agregado del período).
export async function fetchMetaDemographics({ adAccountId, leadTypes }, since, until) {
  const { token, version } = base(adAccountId);
  const rows = await insights({
    level: "account",
    breakdowns: "age,gender",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: "impressions,clicks,spend,actions,action_values",
    limit: "500",
  }, { token, version, adAccountId });
  return rows.map((r) => ({
    date: r.date_start, age: r.age, gender: r.gender,
    impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
    spend: Number(r.spend) || 0, purchases: pickPurchase(r.actions), revenue: pickPurchase(r.action_values),
    leads: pickLeads(r.actions, leadTypes), messages: pickMsgs(r.actions, adAccountId), ...embudo(r, adAccountId),
  }));
}

// Dispositivo: breakdown impression_device (a nivel cuenta, agregado del período).
export async function fetchMetaDevices({ adAccountId, leadTypes }, since, until) {
  const { token, version } = base(adAccountId);
  const rows = await insights({
    level: "account",
    breakdowns: "impression_device",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: "impressions,clicks,spend,actions,action_values",
    limit: "500",
  }, { token, version, adAccountId });
  return rows.map((r) => ({
    date: r.date_start, device: r.impression_device,
    impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
    spend: Number(r.spend) || 0, purchases: pickPurchase(r.actions), revenue: pickPurchase(r.action_values),
    leads: pickLeads(r.actions, leadTypes), messages: pickMsgs(r.actions, adAccountId), ...embudo(r, adAccountId),
  }));
}

// Thumbnails: en cuentas grandes, pedir TODOS los ads con su creativo satura la
// API ("reduce the amount of data"). En vez de eso, traemos el thumbnail solo de
// los ads que tuvieron actividad en el período (los que la tabla puede mostrar).
// adNames: lista de ad_name que aparecen en insights.
export async function fetchMetaThumbnails({ adAccountId }, adNames = []) {
  const { token, version } = base(adAccountId);
  const wanted = new Set(adNames);
  const map = {};
  // Recorremos los ads de la cuenta en páginas chicas y nos quedamos solo con los
  // que están en la lista de activos. Cortamos cuando ya los encontramos a todos.
  const url = new URL(`https://graph.facebook.com/${version}/${adAccountId}/ads`);
  url.searchParams.set("access_token", token);
  url.searchParams.set("fields", "name,creative{thumbnail_url}");
  url.searchParams.set("limit", "25");
  url.searchParams.set("effective_status", JSON.stringify(["ACTIVE", "PAUSED"]));
  let next = url.toString(), guard = 0;
  while (next && guard < 400) {
    let body;
    try {
      body = await fetchJSON(next); // con reintentos
    } catch (e) { console.warn(`    thumbnails aviso: ${e.message}`); break; }
    for (const ad of body.data || []) {
      if (ad.name && ad.creative?.thumbnail_url && (wanted.size === 0 || wanted.has(ad.name))) {
        map[ad.name] = ad.creative.thumbnail_url;
      }
    }
    if (wanted.size > 0 && Object.keys(map).length >= wanted.size) break; // ya están todos
    next = body.paging?.next || null; guard++;
  }
  console.log(`    thumbnails: ${Object.keys(map).length}/${wanted.size || "?"} con miniatura`);
  return map;
}

// ── Grupos de anuncios y estado/presupuesto (opt-in por cuenta: meta.accounts[].adsets) ──
// Igual que el tablero de Predial: insights diarios por grupo, y el estado
// (activa/pausada) + presupuesto diario de campañas y grupos.
export async function fetchMetaAdsetDaily({ adAccountId, leadTypes }, since, until) {
  const { token, version } = base(adAccountId);
  const rows = await insights({
    level: "adset",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: "adset_name,campaign_name,spend,impressions,clicks,inline_link_clicks,actions,action_values",
    limit: "500",
  }, { token, version, adAccountId });
  return rows.map((r) => ({
    date: r.date_start, campaign_name: r.campaign_name, adset_name: r.adset_name,
    spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
    purchases: pickPurchase(r.actions), revenue: pickPurchase(r.action_values),
    leads: pickLeads(r.actions, leadTypes), messages: pickMsgs(r.actions, adAccountId), ...embudo(r, adAccountId),
  }));
}
export async function fetchMetaStatuses({ adAccountId }) {
  const { token, version } = base(adAccountId);
  const list = (edge, fields) => {
    const u = new URL(`https://graph.facebook.com/${version}/${adAccountId}/${edge}`);
    u.searchParams.set("access_token", token);
    u.searchParams.set("fields", fields);
    u.searchParams.set("limit", "500");
    return fetchAll(u.toString());
  };
  const [camps, adsets] = await Promise.all([
    list("campaigns", "id,name,effective_status,daily_budget"),
    list("adsets", "id,name,effective_status,daily_budget,campaign_id"),
  ]);
  const campName = new Map(camps.map((c) => [c.id, c.name]));
  // Presupuesto diario de la campaña: el propio (CBO) o la suma de sus grupos activos (ABO). Meta lo da en centavos.
  const campaigns = camps.map((c) => {
    const own = Number(c.daily_budget || 0);
    const abo = adsets.filter((a) => a.campaign_id === c.id && a.effective_status === "ACTIVE")
      .reduce((s, a) => s + Number(a.daily_budget || 0), 0);
    return { name: c.name, status: c.effective_status, budget: (own || abo) / 100 };
  });
  return {
    campaigns,
    adsets: adsets.map((a) => ({ name: a.name, campaign: campName.get(a.campaign_id) || "", status: a.effective_status, budget: Number(a.daily_budget || 0) / 100 })),
  };
}
