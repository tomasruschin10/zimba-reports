// ─────────────────────────────────────────────
// agente.js — agente analista de Zimba. Corre en el droplet justo después del
// build de la mañana (workflow build.yml, paso "Agente analista").
//
// Qué hace, por cada cliente:
//   1. Lee el reporte completo que dejó build.js en AGENTE_DIR (carpeta del
//      servidor, fuera de public/: nunca se publica sin cifrar).
//   2. Arma un resumen chico: últimos 7 días completos vs los 7 anteriores, por
//      cuenta y por campaña, más ayer vs el promedio. Marca solo lo que se sale
//      de lo normal (reglas fijas, sin IA).
//   3. Si hay ANTHROPIC_API_KEY, le pasa ese resumen a Claude, que devuelve el
//      estado del cliente, qué le llama la atención y qué haría (propuestas).
//      La IA NO toca ninguna campaña: solo propone. Los cambios los aprueba y
//      hace una persona.
//   4. Publica todo cifrado con AGENCIA_PASSWORD en public/data/agente.enc.json,
//      que se ve en reportes.zimba.com.ar/panel.html (misma clave que el panel
//      de agencia).
//   5. Manda un resumen corto al Slack de alertas (SLACK_WEBHOOK_URL) con el
//      link al panel.
//
// Gasto: el build corre varias veces por día, pero la IA analiza a cada cliente UNA
// vez por día, de lunes a viernes, en la primera corrida desde las 6 (hora ARG). El
// resto de las corridas actualiza los números y reusa ese análisis (ia.json, en el
// servidor). El resumen de Slack también sale una sola vez, en esa corrida.
//
// Uso:  node src/agente.js            → corrida normal
//       node src/agente.js --dry      → no manda Slack (sí genera el panel)
//       node src/agente.js --sin-ia   → solo reglas fijas, sin llamar a Claude
// ─────────────────────────────────────────────

import { readFile, writeFile, mkdir, readdir, copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public");
const TZ = "America/Argentina/Buenos_Aires";
const ARGS = new Set(process.argv.slice(2));
const DRY = ARGS.has("--dry");
const SIN_IA = ARGS.has("--sin-ia");
const DIR = process.env.AGENTE_DIR || join(homedir(), ".zimba-agente", "reportes");
const HIST = join(dirname(DIR), "historial");
const IA_FILE = join(dirname(DIR), "ia.json");  // último análisis de cada cliente + control de gasto
const HORA_IA = 6;         // desde qué hora ARG puede correr la IA
const MAX_LLAMADAS = 2;    // tope de llamadas a Claude por cliente y por día (la segunda es el reintento)
const MAX_DIAS_IA = 4;     // un análisis más viejo que esto no se reusa (cubre fin de semana y un feriado)
const MODEL = process.env.AGENTE_MODEL || "claude-sonnet-5-5";
// El repo es público y los logs de Actions también: ahí no se escribe cómo viene cada cliente.
const LOG_PUBLICO = !!process.env.GITHUB_ACTIONS;
const PANEL_URL = "https://reportes.zimba.com.ar/panel.html";
const REPORT_BASE = "https://reportes.zimba.com.ar";

// ── Fechas (hora Argentina) ─────────────────────────────────────────────────
const ymdTZ = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const addDays = (ymd, n) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const HOY = ymdTZ(new Date());
const AYER = addDays(HOY, -1);
const U7 = { desde: addDays(HOY, -7), hasta: AYER };              // últimos 7 días completos
const P7 = { desde: addDays(HOY, -14), hasta: addDays(HOY, -8) };  // los 7 anteriores

// ── Números ─────────────────────────────────────────────────────────────────
const vacio = () => ({ spend: 0, revenue: 0, purchases: 0, leads: 0, messages: 0, clicks: 0, impressions: 0 });
// Moneda de vista del cliente y cotización (TikTok viene en USD, Meta/Google en la moneda de la cuenta).
let VISTA = "ARS", RATE = 1;
const MONEY = new Set(["spend", "revenue"]);
function sumar(acc, r) {
  const f = r.cur === "USD" && VISTA !== "USD" ? RATE : r.cur !== "USD" && VISTA === "USD" && RATE > 0 ? 1 / RATE : 1;
  for (const k of Object.keys(acc)) acc[k] += (Number(r[k]) || 0) * (MONEY.has(k) ? f : 1);
  return acc;
}
const resultados = (a, modo) => (modo === "sales" ? a.purchases : a.leads + a.messages + a.purchases);
// Monto con su moneda, para que los textos no digan "gastó 1218" sin aclarar si son pesos o dólares.
const plata = (n) => `${VISTA === "USD" ? "US$ " : "$"}${Math.round(n || 0).toLocaleString("es-AR")}`;
const pct = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 100) : a > 0 ? null : 0);
const r2 = (n) => Math.round(n * 100) / 100;

function metricas(a, modo) {
  const res = resultados(a, modo);
  return {
    gasto: Math.round(a.spend),
    resultados: Math.round(res),
    costoPorResultado: res > 0 ? Math.round(a.spend / res) : null,
    ...(modo === "sales" ? { ventas: Math.round(a.revenue), roas: a.spend > 0 ? r2(a.revenue / a.spend) : null } : {}),
    ctr: a.impressions > 0 ? r2((a.clicks / a.impressions) * 100) : null,
  };
}
function comparar(u, p) {
  const out = { ...u, vsSemanaAnterior: {} };
  for (const k of ["gasto", "resultados", "costoPorResultado", "roas"]) {
    if (u[k] == null || p[k] == null) continue;
    out.vsSemanaAnterior[k] = pct(u[k], p[k]);
  }
  return out;
}
const enRango = (r, { desde, hasta }) => r.date >= desde && r.date <= hasta;

// ── Resumen de un cliente ───────────────────────────────────────────────────
// Serie diaria (30 días) y ritmo del mes, para los gráficos y objetivos del panel. No va a la IA.
function serieYMes(rep, cfg) {
  const modos = rep.accountModes || {};
  const res = (r) => ((modos[r.account] || "sales") === "sales" ? (Number(r.purchases) || 0) : (Number(r.leads) || 0) + (Number(r.messages) || 0) + (Number(r.purchases) || 0));
  const porDia = new Map();
  for (let i = 30; i >= 1; i--) porDia.set(addDays(HOY, -i), { d: addDays(HOY, -i), g: 0, r: 0, v: 0, t: 0 });
  const mesIni = `${HOY.slice(0, 7)}-01`;
  const dMes = Math.round((new Date(AYER + "T12:00:00Z") - new Date(mesIni + "T12:00:00Z")) / 864e5) + 1; // días completos del mes
  const prevIni = addDays(mesIni, -1).slice(0, 7) + "-01";
  const prevHasta = addDays(prevIni, Math.max(dMes, 1) - 1);
  const mes = { g: 0, r: 0, v: 0, t: 0 }, prev = { g: 0, r: 0, v: 0, t: 0 };
  const porCuenta = {};
  for (const r of rep.campaignRows || []) {
    const a = sumar(vacio(), r), rr = res(r);
    const x = porDia.get(r.date); if (x) { x.g += a.spend; x.r += rr; x.v += a.revenue;
      const pc = (porCuenta[r.account] ||= {}); const y = (pc[r.date] ||= { g: 0, r: 0 }); y.g += a.spend; y.r += rr; }
    const m = r.date >= mesIni && r.date <= AYER ? mes : r.date >= prevIni && r.date <= prevHasta ? prev : null;
    if (m) { m.g += a.spend; m.r += rr; m.v += a.revenue; }
  }
  for (const r of rep.tienda?.daily || []) {
    const t = Number(r.revenue ?? r.total ?? 0);
    const x = porDia.get(r.date); if (x) x.t += t;
    if (r.date >= mesIni && r.date <= AYER) mes.t += t; else if (r.date >= prevIni && r.date <= prevHasta) prev.t += t;
  }
  // Semanas (8, la última termina ayer) y KPI principal del cliente.
  const ventas = Object.values(modos).some((x) => (x || "sales") === "sales") && (rep.campaignRows || []).some((r) => (modos[r.account] || "sales") === "sales" && Number(r.revenue) > 0);
  const semanas = [];
  for (let w = 7; w >= 0; w--) semanas.push({ desde: addDays(AYER, -7 * w - 6), hasta: addDays(AYER, -7 * w), g: 0, r: 0, v: 0 });
  for (const r of rep.campaignRows || []) {
    const sw = semanas.find((x) => r.date >= x.desde && r.date <= x.hasta); if (!sw) continue;
    const a = sumar(vacio(), r); sw.g += a.spend; sw.r += res(r); sw.v += a.revenue;
  }
  const val = (w) => (ventas ? (w.g > 0 ? w.v / w.g : null) : (w.r > 0 ? w.g / w.r : null));
  const ult = semanas[7], prev4 = semanas.slice(3, 7).reduce((a, w) => ({ g: a.g + w.g, r: a.r + w.r, v: a.v + w.v }), { g: 0, r: 0, v: 0 });
  const meta = ventas ? cfg.objetivo?.roas : cfg.objetivo?.cpl;
  const kpi = { tipo: ventas ? "roas" : "cpl", nombre: ventas ? "ROAS" : "Costo por lead", volumen: ventas ? "Ventas" : "Leads",
    valor: val(ult), promedio: val(prev4), meta: meta || null, vol: Math.round(ult.r), volProm: Math.round(prev4.r / 4) };
  const red = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? Math.round(v) : v]));
  const [y, mm] = HOY.split("-").map(Number);
  const diasMes = new Date(Date.UTC(y, mm, 0)).getUTCDate();
  return {
    kpi, semanas: semanas.map((w) => ({ d: w.desde, g: Math.round(w.g), r: Math.round(w.r), v: Math.round(w.v) })),
    diario: [...porDia.values()].map(red),
    diarioCuenta: Object.fromEntries(Object.entries(porCuenta).map(([acc, m]) => [acc, [...porDia.keys()].map((d) => [Math.round(m[d]?.g || 0), Math.round(m[d]?.r || 0)])])),
    mes: { ...red(mes), dias: dMes, diasMes, prev: red(prev),
      // Objetivos reales: clients.json → "objetivo": { facturacion, resultados, inversion }.
      // (objetivoMensual era un valor de ejemplo del reporte; no se usa acá.)
      objetivo: { ok: !!cfg.objetivo, facturacion: cfg.objetivo?.facturacion || null, inversion: cfg.objetivo?.inversion || null, resultados: cfg.objetivo?.resultados || null } },
  };
}

function resumir(rep) {
  const plataforma = (acc) => (acc === "Google" || rep.accountPlatforms?.[acc] === "google" ? "Google"
    : acc === "TikTok" ? "TikTok" : acc === "Pinterest" ? "Pinterest" : "Meta");
  const cuentas = [];
  const flags = [];

  for (const acc of rep.accounts || []) {
    const modo = rep.accountModes?.[acc] || "sales";
    // Campañas de awareness / interacción (solo cuentas con objetivos en clients.json): no buscan
    // leads ni ventas, así que no cuentan para "gastó sin resultados"; van aparte, solo con su gasto.
    const AW = /AWARENESS|ENGAGEMENT|REACH|VIDEO_VIEWS/;
    const todas = (rep.campaignRows || []).filter((r) => r.account === acc);
    const resC = new Map();
    todas.forEach((r) => resC.set(r.campaign_name, (resC.get(r.campaign_name) || 0) + (r.leads || 0) + (r.messages || 0) + (r.quotes || 0) + (r.purchases || 0)));
    const esAw = (r) => r.objective && AW.test(r.objective) && !(/ENGAGEMENT/.test(r.objective) && (resC.get(r.campaign_name) || 0) >= 3);
    const filas = todas.filter((r) => !esAw(r));
    const awareness = todas.filter(esAw);
    const u = filas.filter((r) => enRango(r, U7)).reduce(sumar, vacio());
    const p = filas.filter((r) => enRango(r, P7)).reduce(sumar, vacio());
    const ayer = filas.filter((r) => r.date === AYER).reduce(sumar, vacio());
    const mu = metricas(u, modo), mp = metricas(p, modo);
    const promDiaP = p.spend / 7;

    // Campañas con gasto en los últimos 7 días, de mayor a menor.
    const camps = new Map();
    for (const r of filas) {
      if (!enRango(r, U7) && !enRango(r, P7)) continue;
      const k = r.campaign_name || "(sin nombre)";
      if (!camps.has(k)) camps.set(k, { u: vacio(), p: vacio() });
      sumar(enRango(r, U7) ? camps.get(k).u : camps.get(k).p, r);
    }
    const campanas = [...camps.entries()]
      .map(([nombre, { u: cu, p: cp }]) => ({ nombre, ...comparar(metricas(cu, modo), metricas(cp, modo)) }))
      .filter((c) => c.gasto > 0)
      .sort((a, b) => b.gasto - a.gasto)
      .slice(0, 10);

    cuentas.push({
      cuenta: acc, plataforma: plataforma(acc), modo: modo === "sales" ? "ventas" : "leads/mensajes", metrica: modo === "sales" ? "Compras" : "Leads",
      ultimos7: comparar(mu, mp), ayer: metricas(ayer, modo), campanas,
      ...(awareness.length ? { awareness: {
        nota: "Campañas de awareness/interacción: no buscan leads ni ventas, no las evalúes por resultados.",
        gastoUltimos7: Math.round(awareness.filter((r) => enRango(r, U7)).reduce(sumar, vacio()).spend),
        gastoSemanaAnterior: Math.round(awareness.filter((r) => enRango(r, P7)).reduce(sumar, vacio()).spend),
      } } : {}),
    });

    // Reglas fijas: lo obvio, sin IA.
    if (promDiaP > 0 && ayer.spend === 0) flags.push({ nivel: "urgente", texto: `${acc}: ayer no gastó nada (venía gastando ${plata(promDiaP)} por día).` });
    if (mp.gasto > 0 && mu.gasto > mp.gasto * 1.5) flags.push({ nivel: "atencion", texto: `${acc}: el gasto subió ${pct(mu.gasto, mp.gasto)}% contra la semana anterior.` });
    if (mp.costoPorResultado && mu.costoPorResultado && mu.costoPorResultado > mp.costoPorResultado * 1.4 && mu.gasto > 0)
      flags.push({ nivel: "atencion", texto: `${acc}: el costo por resultado subió ${pct(mu.costoPorResultado, mp.costoPorResultado)}% (${plata(mp.costoPorResultado)} → ${plata(mu.costoPorResultado)}).` });
    if (mu.gasto > 0 && mu.resultados === 0) flags.push({ nivel: "urgente", texto: `${acc}: gastó ${plata(mu.gasto)} en 7 días y no trajo resultados.` });
    if (modo === "sales" && mp.roas && mu.roas != null && mu.roas < mp.roas * 0.7)
      flags.push({ nivel: "atencion", texto: `${acc}: el ROAS bajó de ${mp.roas} a ${mu.roas}.` });
    const cpr = mu.costoPorResultado || mp.costoPorResultado;
    for (const c of campanas) {
      if (cpr && c.resultados === 0 && c.gasto > cpr * 2)
        flags.push({ nivel: "atencion", texto: `${acc} · «${c.nombre}»: gastó ${plata(c.gasto)} sin resultados (más del doble del costo por resultado de la cuenta).` });
    }
  }

  // Tienda (ventas reales), si está conectada.
  let tienda = null;
  if (rep.tienda?.daily?.length) {
    const t = (rng) => rep.tienda.daily.filter((r) => enRango(r, rng))
      .reduce((a, r) => ({ ordenes: a.ordenes + (r.orders || 0), facturacion: a.facturacion + (r.revenue ?? r.total ?? 0) }), { ordenes: 0, facturacion: 0 });
    const tu = t(U7), tp = t(P7);
    tienda = { ultimos7: { ...tu, facturacion: Math.round(tu.facturacion) }, semanaAnterior: { ...tp, facturacion: Math.round(tp.facturacion) },
      vsSemanaAnterior: { ordenes: pct(tu.ordenes, tp.ordenes), facturacion: pct(tu.facturacion, tp.facturacion) } };
    if (tp.ordenes >= 10 && tu.ordenes < tp.ordenes * 0.7) flags.push({ nivel: "atencion", texto: `Tienda: las órdenes cayeron ${pct(tu.ordenes, tp.ordenes)}% contra la semana anterior.` });
  }

  return {
    cliente: rep.client, slug: rep.slug, moneda: rep.monedaUnica || rep.defaultCurrency || "ARS",
    periodo: { ultimos7: U7, semanaAnterior: P7, ayer: AYER },
    cuentas, tienda,
    cambiosRecientes: (rep.cambios || []).slice(-8),
    pendientes: rep.pendientes || [],
    flags,
  };
}

// ── Claude ──────────────────────────────────────────────────────────────────
const SISTEMA = `Sos el analista de performance de Zimba, una agencia de marketing digital argentina.
Cada mañana revisás el resumen de las cuentas de un cliente y le decís al equipo qué mirar hoy.

Reglas:
- Español rioplatense, corto, concreto, sin jerga innecesaria. Cada frase con su número.
- Usá SOLO los números del resumen. Nunca inventes datos, causas que no se ven ni benchmarks.
- No confundas poco volumen con un problema: con pocos resultados (menos de ~10 por semana) un cambio de % no es concluyente; decilo.
- Los últimos 1-2 días pueden estar incompletos (conversiones que llegan tarde).
- Si hubo cambios recientes listados, tenelos en cuenta antes de concluir.
- No tocás campañas: proponés. Cada propuesta tiene que poder hacerse en Ads Manager hoy, en un paso.
- Si está todo normal, decilo y no inventes propuestas.
- Los montos siempre con moneda: "$" para pesos y "US$" para dólares (la moneda del resumen).

Respondé SOLO un JSON válido, sin texto alrededor, con esta forma:
{"estado":"ok"|"atencion"|"urgente",
 "titular":"MÁXIMO 6 palabras: EL problema que justifica el estado, con su monto y moneda (ej: \"Google: US$ 1.218 sin leads\", \"Google sin gastar ayer\", \"Voge: $145.837 sin leads\", \"Semana estable\"). NO pongas porcentajes de cambio: el panel ya muestra el costo por resultado o el ROAS contra el promedio de 4 semanas y un % distinto confunde",
 "hallazgos":["máximo 2, cada uno de máximo 10 palabras, con números"],
 "propuestas":[{"accion":"verbo + qué, máximo 8 palabras","donde":"cuenta · campaña, corto","por_que":"el dato, máximo 8 palabras","impacto":"alto"|"medio"|"bajo"}]}
Máximo 3 propuestas. Nada de frases largas: lo van a leer rápido en un panel.`;

async function analizarConClaude(resumen) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL, max_tokens: 4000, system: SISTEMA,
      messages: [{ role: "user", content: `Resumen del cliente (montos en ${resumen.moneda}):\n${JSON.stringify(resumen)}` }],
    }),
    signal: AbortSignal.timeout(120000),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Claude ${res.status}: ${body?.error?.message || JSON.stringify(body)}`);
  const texto = (body.content || []).map((c) => c.text || "").join("").trim();
  const json = texto.slice(texto.indexOf("{"), texto.lastIndexOf("}") + 1);
  const out = JSON.parse(json);
  return { ...out, uso: body.usage };
}

// ── Una vez por día ─────────────────────────────────────────────────────────
// ¿Esta corrida puede usar la IA y avisar en Slack? Lunes a viernes desde HORA_IA.
function enVentana(ahora = new Date()) {
  const hora = Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(ahora)) % 24;
  const dow = new Date(ymdTZ(ahora) + "T12:00:00Z").getUTCDay();
  return dow >= 1 && dow <= 5 && hora >= HORA_IA;
}
async function leerEstadoIA() {
  const guardado = await readFile(IA_FILE, "utf8").then(JSON.parse).catch(() => null);
  if (guardado?.clientes) return guardado;
  // Primera vez: arranca con los análisis del último historial, para no dejar el panel sin ellos.
  const est = { slackDia: null, clientes: {} };
  const ultimo = (await readdir(HIST).catch(() => [])).filter((f) => f.endsWith(".json")).sort().pop();
  const h = ultimo && await readFile(join(HIST, ultimo), "utf8").then(JSON.parse).catch(() => null);
  for (const c of h?.clientes || []) if (c.fuente === "ia") {
    const { estado, titular, hallazgos, propuestas } = c;
    const dia = c.analisisDia || h.dia;
    est.clientes[c.slug] = { dia, analisis: { estado, titular, hallazgos, propuestas }, intentos: { dia, n: 1 } };
  }
  await guardarEstadoIA(est);
  return est;
}
const guardarEstadoIA = (est) => writeFile(IA_FILE, JSON.stringify(est), "utf8");

// Sin IA (o si Claude falla): estado y hallazgos salen de las reglas fijas.
function soloReglas(resumen) {
  const f = resumen.flags;
  const estado = f.some((x) => x.nivel === "urgente") ? "urgente" : f.length ? "atencion" : "ok";
  return {
    estado,
    titular: f.length ? `${f.length} cosa${f.length > 1 ? "s" : ""} para mirar` : "Sin novedades en los últimos 7 días",
    hallazgos: f.slice(0, 5).map((x) => x.texto),
    propuestas: [],
  };
}

// ── Cifrado (igual que build.js; panel.html descifra con Web Crypto) ────────
async function encryptJSON(obj, password) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const km = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    km, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(obj)));
  const b64 = (u8) => Buffer.from(u8).toString("base64");
  return { salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}

// ── Slack ───────────────────────────────────────────────────────────────────
async function avisarSlack(clientes) {
  const hook = process.env.SLACK_WEBHOOK_URL;
  const icono = { urgente: "🔴", atencion: "🟡", ok: "🟢" };
  const orden = { urgente: 0, atencion: 1, ok: 2 };
  const lineas = [...clientes].sort((a, b) => orden[a.estado] - orden[b.estado])
    .map((c) => `${icono[c.estado] || "⚪"} *${c.nombre}*: ${c.titular}`);
  const urg = clientes.filter((c) => c.estado === "urgente").length;
  const ate = clientes.filter((c) => c.estado === "atencion").length;
  const text = `*Agente Zimba · ${HOY}* — ${urg} urgente${urg === 1 ? "" : "s"}, ${ate} para mirar\n${lineas.join("\n")}\n<${PANEL_URL}|Abrir el panel>`;
  if (!hook || DRY) { console.log(LOG_PUBLICO ? "(Slack en seco)" : `\n(Slack en seco)\n${text}`); return; }
  const res = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`Slack ${res.status}: ${await res.text()}`);
  console.log("  💬 resumen mandado a Slack");
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const clientsCfg = JSON.parse(await readFile(join(ROOT, "clients.json"), "utf8"));
  const archivos = (await readdir(DIR).catch(() => [])).filter((f) => f.endsWith(".json"));
  if (!archivos.length) throw new Error(`No hay reportes en ${DIR} (¿corrió el build con AGENTE_DIR?)`);
  const usarIA = !SIN_IA && !!process.env.ANTHROPIC_API_KEY;
  console.log(`Agente Zimba · ${HOY} · ${archivos.length} clientes · ${usarIA ? `con IA (${MODEL})` : "solo reglas fijas"}`);

  const ventana = enVentana();
  const ia = await leerEstadoIA();
  const clientes = [];
  let tokens = { input: 0, output: 0 };
  for (const cfg of clientsCfg) {
    const f = `${cfg.slug}.json`;
    if (!archivos.includes(f)) continue;
    const rep = JSON.parse(await readFile(join(DIR, f), "utf8"));
    // Solo se analiza un reporte de hoy: si el build no pudo traer al cliente, no se usan datos viejos.
    if (ymdTZ(new Date(rep.updatedAt)) !== HOY) { console.log(`  · ${cfg.slug}: reporte viejo (${rep.updatedAt}), se saltea`); continue; }
    VISTA = rep.monedaUnica || rep.defaultCurrency || "ARS"; RATE = Number(rep.usdRate) || 1;
    const resumen = resumir(rep);
    const graf = serieYMes(rep, cfg);
    let analisis, fuente = "reglas", analisisDia = HOY;
    const mem = (ia.clientes[cfg.slug] ||= {});
    if (usarIA && ventana && mem.dia !== HOY) {
      if (mem.intentos?.dia !== HOY) mem.intentos = { dia: HOY, n: 0 };
      while (mem.dia !== HOY && mem.intentos.n < MAX_LLAMADAS) {
        mem.intentos.n++;
        await guardarEstadoIA(ia); // se anota antes de llamar: aunque la corrida se corte, no se pasa del tope
        try {
          const { uso, ...a } = await analizarConClaude(resumen);
          tokens.input += uso?.input_tokens || 0; tokens.output += uso?.output_tokens || 0;
          mem.analisis = a; mem.dia = HOY;
        } catch (e) { console.error(`  ⚠ ${cfg.slug}: Claude falló (${e.message})`); }
      }
      await guardarEstadoIA(ia);
    }
    if (!SIN_IA && mem.analisis && mem.dia >= addDays(HOY, -MAX_DIAS_IA)) { analisis = mem.analisis; fuente = "ia"; analisisDia = mem.dia; }
    analisis ||= soloReglas(resumen);
    clientes.push({
      slug: cfg.slug, nombre: cfg.name, reporte: `${REPORT_BASE}/${cfg.slug}.html`, responsable: cfg.responsable || null,
      estado: ["ok", "atencion", "urgente"].includes(analisis.estado) ? analisis.estado : "atencion",
      titular: analisis.titular || "", hallazgos: analisis.hallazgos || [], propuestas: analisis.propuestas || [],
      reglas: resumen.flags, cuentas: resumen.cuentas, tienda: resumen.tienda, fuente, analisisDia, moneda: resumen.moneda, ...graf,
    });
    console.log(`  ✓ ${cfg.slug}${LOG_PUBLICO ? "" : `: ${analisis.estado} — ${analisis.titular}`} (${fuente}, ${analisisDia})`);
  }

  // Servidor de decisiones compartidas (lo instala setup-agente-server.yml).
  const api = process.env.AGENTE_API_URL || (await readFile(join(dirname(DIR), "api_url"), "utf8").catch(() => "")).trim();
  const payload = { generado: new Date().toISOString(), dia: HOY, api: api || null, periodo: { ultimos7: U7, semanaAnterior: P7 }, modelo: usarIA ? MODEL : null, clientes };
  if (usarIA) console.log(`  · tokens: ${tokens.input} de entrada, ${tokens.output} de salida`);

  // Historial en el servidor (sin cifrar, fuera de public/).
  await mkdir(HIST, { recursive: true });
  await writeFile(join(HIST, `${HOY}.json`), JSON.stringify(payload), "utf8");

  // Panel publicado (cifrado).
  const pass = process.env.AGENCIA_PASSWORD;
  if (!pass) throw new Error("Falta AGENCIA_PASSWORD: sin clave no se publica el panel");
  await mkdir(join(OUT, "data"), { recursive: true });
  await writeFile(join(OUT, "data", "agente.enc.json"), JSON.stringify(await encryptJSON(payload, pass)), "utf8");
  await copyFile(join(ROOT, "src", "panel.html"), join(OUT, "panel.html"));
  console.log(`  ✓ panel generado (${clientes.length} clientes)`);

  if (!ventana || ia.slackDia === HOY) { console.log("  · Slack: hoy no corresponde o ya se mandó"); return; }
  await avisarSlack(clientes);
  if (!DRY) { ia.slackDia = HOY; await guardarEstadoIA(ia); }
}

main().catch((e) => { console.error("Agente falló:", e.message); process.exit(1); });
