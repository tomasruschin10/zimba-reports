// ─────────────────────────────────────────────
// Pasa los leads de la base del cliente (BigQuery) a Zambi (panel.zimba.com.ar), una vez por día.
// Cliente con alerts.leadsBigQuery + zambi.clientId en clients.json (hoy: Terres).
// Necesita ZAMBI_SYNC_TOKEN (mismo valor en GitHub y en Cloudflare → filtro).
// ─────────────────────────────────────────────
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { consulta, accessToken } from "./fetchers/bigquery.js";

const ZAMBI = process.env.ZAMBI_URL || "https://panel.zimba.com.ar";
const DIAS = Number(process.env.ZAMBI_DIAS || 120);

const txt = (v) => (v == null ? "" : String(v));
const primero = (r, ...ks) => { for (const k of ks) if (r[k] != null && r[k] !== "") return r[k]; return null; };

// Etapa del CRM → etapa de Zambi (calificado = interés verdadero, agendado = reunión, visito = tasación, vendido = autorización).
function etapa(r) {
  const st = txt(primero(r, "deal_status")).toLowerCase();
  const et = txt(primero(r, "deal_etapa", "deal_stage")).toLowerCase();
  if (/won|ganad/.test(st) || /pre-closing|autoriz/.test(et)) return "vendido";       // Autorización
  if (/lost|perdid/.test(st)) return "perdido";
  if (/valor validado|ofrecimiento|tasaci/.test(et)) return "visito";                 // Tasación
  if (/reuni/.test(et)) return "agendado";                                             // Reunión
  if (/calificado|inter[eé]s confirmado|en gesti/.test(et)) return "calificado";      // Interés verdadero
  return "nuevo";                                                                      // Nuevos, Contactado, Lote recibido, En conversación…
}

function canal(r, cfg) {
  const s = `${txt(r.source)} ${txt(r.utm_source)} ${txt(r.utm_medium)}`.toLowerCase();
  if (/fbpaid|meta|facebook|instagram|ctwa/.test(s)) return "meta";
  if (/google/.test(s)) return "google";
  if (/tiktok/.test(s)) return "tiktok";
  if (/bing|microsoft/.test(s)) return "bing";
  if (/chatgpt|openai/.test(s)) return "chatgpt";
  return txt(r.source) || "otro";
}

async function sincronizar(cliente) {
  const cfg = cliente.alerts.leadsBigQuery, f = cfg.dateField || "created_time";
  // Qué otras tablas compartió el cliente en el mismo dataset (para saber qué más se puede leer).
  try {
    const [proj, ds] = cfg.table.split(".");
    const at = await accessToken();
    const t = await (await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${proj}/datasets/${ds}/tables?maxResults=100`, { headers: { Authorization: `Bearer ${at}` } })).json();
    console.log(`  tablas en ${proj}.${ds}: ${(t.tables || []).map((x) => x.tableReference.tableId).join(", ") || JSON.stringify(t.error?.message || "ninguna")}`);
  } catch (e) { console.log("  no pude listar tablas: " + e.message); }
  const { cols, rows } = await consulta(cfg, `SELECT * FROM \`${cfg.table}\`
    WHERE DATE(TIMESTAMP(${f})) >= DATE_SUB(CURRENT_DATE(), INTERVAL ${DIAS} DAY)`);
  console.log(`  ${cliente.slug}: ${rows.length} leads en BigQuery · columnas: ${cols.join(", ")}`);
  const cnt = {}; for (const r of rows) { const k = `${txt(r.deal_status) || "-"} | ${txt(r.deal_etapa) || "-"}`; cnt[k] = (cnt[k] || 0) + 1; }
  console.log("  etapas (estado | etapa: cantidad): " + Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(" ; "));
  const idCol = ["lead_id", "id", "response_id", "form_response_id", "token", "submission_id"].find((c) => cols.includes(c));
  const contactos = rows.map((r) => {
    const key = idCol ? txt(r[idCol]) : createHash("sha1").update(cols.map((c) => txt(r[c])).filter((_, i) => !/deal|tiene_|interes|lost_reason|^value$|fecha_/.test(cols[i])).join("|")).digest("hex").slice(0, 24);
    const st = etapa(r);
    const extra = [primero(r, "barrio") && `Barrio: ${r.barrio}`, primero(r, "tipo_lead", "lead_type", "tipo") && `Tipo: ${primero(r, "tipo_lead", "lead_type", "tipo")}`,
      primero(r, "form_name", "formulario", "form") && `Form: ${primero(r, "form_name", "formulario", "form")}`, primero(r, "relacion_con_la_propiedad") && `Relación: ${r.relacion_con_la_propiedad}`, primero(r, "deal_etapa") && `Etapa CRM: ${r.deal_etapa}`].filter(Boolean).join(" · ");
    const ts = primero(r, f);
    const ch = canal(r, cfg), pago = ["meta", "google", "tiktok", "bing", "chatgpt"].includes(ch);
    const camp = primero(r, "campaign_name", "utm_campaign");
    // Columnas que pidió Zimba (si no vienen, se ignoran)
    const fecha = (v) => { if (v == null || v === "") return null; const d = new Date(isNaN(v) ? v : Number(v) * 1000); return isNaN(d) ? null : d.toISOString().replace("T", " ").slice(0, 19); };
    const nom = primero(r, "nombre", "name", "full_name", "nombre_completo", "contact_name", "person_name")
      || [primero(r, "first_name", "nombre_pila"), primero(r, "last_name", "apellido")].filter(Boolean).join(" ") || null;
    const tieneInteres = "interes_terres" in r || "interes_verdadero" in r; // si el CRM tiene la columna, manda ella (vacía = sin definir)
    const it = txt(primero(r, "interes_terres", "interes_verdadero")).toLowerCase();
    const interes = /^(true|verdadero|si|sí|1)$/.test(it) ? true : /^(false|falso|no|0)$/.test(it) ? false : null;
    const valor = Number(primero(r, "valor_trato", "deal_value", "value"));
    const dates = { scheduled_at: fecha(primero(r, "fecha_reunion")), visited_at: fecha(primero(r, "fecha_tasacion")), sold_at: fecha(primero(r, "fecha_autorizacion")) };
    const hayFechas = Object.values(dates).some(Boolean);
    return {
      name: nom, deal_value: valor > 0 ? valor : undefined, dates: hayFechas ? dates : undefined,
      key, status: st, source: ch,
      created_at: ts ? new Date(isNaN(ts) ? ts : Number(ts) * 1000).toISOString().replace("T", " ").slice(0, 19) : null,
      // Google y TikTok: el "anuncio" en Zambi es la campaña (ver gasto()); Meta: el anuncio real.
      ad_id: (ch === "google" || ch === "tiktok") && camp ? `zr:${ch}:${camp}`.slice(0, 200) : primero(r, "ad_id"),
      utm_source: pago ? ch : primero(r, "utm_source"), utm_campaign: primero(r, "utm_campaign", "campaign_name"),
      utm_content: primero(r, "ad_name", "utm_content"), interest: extra || null,
      qualified: tieneInteres ? interes : ["calificado", "agendado", "visito", "vendido"].includes(st) ? true : null,
      lost_reason: st === "perdido" ? (txt(primero(r, "motivo_perdida", "lost_reason")) || "Perdido en el CRM") : undefined,
    };
  });
  // Leads de prueba (utm_source prueba-*): no se cargan y se borran de Zambi si ya estaban.
  const esPrueba = rows.map((r) => /^prueba/i.test(txt(primero(r, "utm_source"))));
  const pruebas = contactos.filter((c, i) => esPrueba[i]).map((c) => c.key);
  for (let i = contactos.length - 1; i >= 0; i--) if (esPrueba[i]) { contactos.splice(i, 1); rows.splice(i, 1); }
  let tot = { creados: 0, actualizados: 0 };
  for (let i = 0; i < contactos.length; i += 400) {
    const res = await fetch(`${ZAMBI}/api/contacts/bulk`, {
      method: "POST", headers: { authorization: `Bearer ${process.env.ZAMBI_SYNC_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ client_id: cliente.zambi.clientId, contacts: contactos.slice(i, i + 400) }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Zambi respondió ${res.status}: ${d.error || ""}`);
    tot.creados += d.creados || 0; tot.actualizados += d.actualizados || 0;
  }
  console.log(`  ✓ ${cliente.slug} → Zambi: ${tot.creados} nuevos, ${tot.actualizados} actualizados`);
  // Duplicados del 29/12: la clave vieja incluía las columnas nuevas del CRM. Se cuentan (o borran con ZAMBI_PURGE=1).
  const malas = rows.map((r) => idCol ? null : createHash("sha1").update(cols.map((c) => txt(r[c])).filter((_, i) => !/deal|tiene_/.test(cols[i])).join("|")).digest("hex").slice(0, 24))
    .filter((k, i) => k && k !== contactos[i]?.key);
  malas.push(...pruebas);
  if (malas.length) {
    const purge = process.env.ZAMBI_PURGE === "1";
    const res = await fetch(`${ZAMBI}/api/contacts/purge`, {
      method: "POST", headers: { authorization: `Bearer ${process.env.ZAMBI_SYNC_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ client_id: cliente.zambi.clientId, keys: malas, dry: !purge }),
    });
    const d = await res.json().catch(() => ({}));
    console.log(`  duplicados por clave vieja: ${d.encontrados ?? "?"} encontrados, ${d.borrados ?? 0} borrados${res.ok ? "" : " (error " + res.status + ": " + (d.error || "") + ")"}`);
  }
}

// Gasto de Google y TikTok (Zambi lee Meta por su cuenta): sale del reporte del día que arma build.js.
// Zambi guarda el gasto por anuncio; Google viene por campaña, así que cada campaña va como un "anuncio".
async function gasto(cliente) {
  const dir = process.env.AGENTE_DIR || join(homedir(), ".zimba-agente", "reportes");
  let rep; try { rep = JSON.parse(await readFile(join(dir, `${cliente.slug}.json`), "utf8")); } catch { console.log("  (sin reporte local para el gasto)"); return; }
  const src = cliente.sources || {};
  const plat = {};
  for (const g of [].concat(src.google || [])) if (g.enabled !== false) plat[g.label || "Google"] = "google";
  if (src.tiktok?.enabled) plat[src.tiktok.label || "TikTok"] = "tiktok";
  const rate = Number(cliente.usdRate) || 1;
  const filas = (rep.campaignRows || []).filter((r) => plat[r.account] && (r.spend || 0) > 0);
  const id = (r) => `zr:${plat[r.account]}:${r.campaign_name}`.slice(0, 200);
  const ads = [...new Map(filas.map((r) => [id(r), { id: id(r), client_id: cliente.zambi.clientId, platform: plat[r.account],
    campaign_name: r.campaign_name, ad_name: r.campaign_name, format: "Campaña" }])).values()];
  const spend = filas.map((r) => ({ client_id: cliente.zambi.clientId, ad_id: id(r), date: r.date,
    spend: Math.round((r.cur !== "USD" ? r.spend / rate : r.spend) * 100) / 100,
    impressions: r.impressions || 0, clicks: r.clicks || 0, platform_leads: Math.round(r.leads ?? r.purchases ?? 0) }));
  const post = async (path, body) => {
    const res = await fetch(`${ZAMBI}${path}`, { method: "POST", headers: { authorization: `Bearer ${process.env.ZAMBI_SYNC_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Zambi ${path} respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
  };
  for (let i = 0; i < ads.length; i += 90) await post("/api/ads", { ads: ads.slice(i, i + 90) });
  for (let i = 0; i < spend.length; i += 90) await post("/api/spend", { spend: spend.slice(i, i + 90) });
  const tot = spend.reduce((a, s) => a + s.spend, 0);
  console.log(`  ✓ ${cliente.slug} → Zambi gasto Google/TikTok: ${ads.length} campañas, ${spend.length} días, USD ${Math.round(tot)}`);
}

const clientes = JSON.parse(await readFile(new URL("../clients.json", import.meta.url), "utf8"));
if (!process.env.ZAMBI_SYNC_TOKEN) { console.log("Sin ZAMBI_SYNC_TOKEN: no se sincroniza Zambi"); process.exit(0); }
for (const c of clientes.filter((x) => x.zambi?.clientId && x.alerts?.leadsBigQuery)) {
  try { await sincronizar(c); } catch (e) { console.error(`  ✗ ${c.slug}: ${e.message}`); }
  try { await gasto(c); } catch (e) { console.error(`  ✗ ${c.slug} gasto: ${e.message}`); }
}
