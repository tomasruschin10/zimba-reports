// ─────────────────────────────────────────────
// Pasa los leads de la base del cliente (BigQuery) a Zambi (panel.zimba.com.ar), una vez por día.
// Cliente con alerts.leadsBigQuery + zambi.clientId en clients.json (hoy: Terres).
// Necesita ZAMBI_SYNC_TOKEN (mismo valor en GitHub y en Cloudflare → filtro).
// ─────────────────────────────────────────────
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { consulta } from "./fetchers/bigquery.js";

const ZAMBI = process.env.ZAMBI_URL || "https://panel.zimba.com.ar";
const DIAS = Number(process.env.ZAMBI_DIAS || 120);

const txt = (v) => (v == null ? "" : String(v));
const primero = (r, ...ks) => { for (const k of ks) if (r[k] != null && r[k] !== "") return r[k]; return null; };

// Etapa del CRM → etapa de Zambi (calificado = interés verdadero, agendado = reunión, visito = tasación, vendido = autorización).
function etapa(r) {
  const st = txt(primero(r, "deal_status")).toLowerCase();
  const et = txt(primero(r, "deal_etapa", "deal_stage")).toLowerCase();
  if (/won|ganad/.test(st) || /autoriz/.test(et)) return "vendido";
  if (/lost|perdid/.test(st)) return "perdido";
  if (/tasaci/.test(et)) return "visito";
  if (/reuni|agend/.test(et)) return "agendado";
  if (txt(r.tiene_deal) === "true" || et) return "calificado";
  return "nuevo";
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
  const { cols, rows } = await consulta(cfg, `SELECT * FROM \`${cfg.table}\`
    WHERE DATE(TIMESTAMP(${f})) >= DATE_SUB(CURRENT_DATE(), INTERVAL ${DIAS} DAY)`);
  console.log(`  ${cliente.slug}: ${rows.length} leads en BigQuery · columnas: ${cols.join(", ")}`);
  const idCol = ["lead_id", "id", "response_id", "form_response_id", "token", "submission_id"].find((c) => cols.includes(c));
  const contactos = rows.map((r) => {
    const key = idCol ? txt(r[idCol]) : createHash("sha1").update(cols.map((c) => txt(r[c])).filter((_, i) => !/deal|tiene_/.test(cols[i])).join("|")).digest("hex").slice(0, 24);
    const st = etapa(r);
    const extra = [primero(r, "barrio") && `Barrio: ${r.barrio}`, primero(r, "tipo_lead", "lead_type", "tipo") && `Tipo: ${primero(r, "tipo_lead", "lead_type", "tipo")}`,
      primero(r, "form_name", "formulario", "form") && `Form: ${primero(r, "form_name", "formulario", "form")}`, primero(r, "relacion_con_la_propiedad") && `Relación: ${r.relacion_con_la_propiedad}`, primero(r, "deal_etapa") && `Etapa CRM: ${r.deal_etapa}`].filter(Boolean).join(" · ");
    const ts = primero(r, f);
    return {
      key, status: st, source: canal(r, cfg),
      created_at: ts ? new Date(isNaN(ts) ? ts : Number(ts) * 1000).toISOString().replace("T", " ").slice(0, 19) : null,
      ad_id: primero(r, "ad_id"), utm_source: primero(r, "utm_source"), utm_campaign: primero(r, "utm_campaign", "campaign_name"),
      utm_content: primero(r, "ad_name", "utm_content"), interest: extra || null,
      qualified: st === "nuevo" ? undefined : st !== "perdido",
      lost_reason: st === "perdido" ? "Perdido en el CRM" : undefined,
    };
  });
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
}

const clientes = JSON.parse(await readFile(new URL("../clients.json", import.meta.url), "utf8"));
if (!process.env.ZAMBI_SYNC_TOKEN) { console.log("Sin ZAMBI_SYNC_TOKEN: no se sincroniza Zambi"); process.exit(0); }
for (const c of clientes.filter((x) => x.zambi?.clientId && x.alerts?.leadsBigQuery)) {
  try { await sincronizar(c); } catch (e) { console.error(`  ✗ ${c.slug}: ${e.message}`); }
}
