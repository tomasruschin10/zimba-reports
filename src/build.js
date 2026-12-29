// ─────────────────────────────────────────────
// build.js — corre en GitHub Actions (3×/día) y en cada push.
//
// Trae los insights diarios de Meta (campaña y ad) de un rango que cubre todas
// las vistas, y vuelca las FILAS CRUDAS al JSON. Todo el cálculo (períodos,
// cuenta, campaña, KPIs, gráficos, creatives) lo hace el dashboard en el cliente.
// Así el filtro por campaña y los períodos salen sin recompilar nada.
// ─────────────────────────────────────────────

import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { webcrypto as crypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fetchMetaCampaignDaily, fetchMetaAdDaily, fetchMetaDemographics, fetchMetaDevices, fetchMetaThumbnails, metaDiag, metaProbe, fetchMetaAdsetDaily, fetchMetaStatuses, registrarTokenMeta, resolverConversiones, registrarMsgs, registrarEmbudo, registrarQuotes, registrarObjetivos, fetchMetaReachWindows } from "./fetchers/meta.js";
import { fetchGoogleAll } from "./fetchers/google.js";
import { fetchGa4, applyGa4 } from "./fetchers/ga4.js";
import { fetchTiktokCampaignDaily, fetchTiktokAdDaily } from "./fetchers/tiktok.js";
import { fetchPinterestCampaignDaily } from "./fetchers/pinterest.js";
import { fetchTiendanube } from "./fetchers/tiendanube.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public");
const ymd = (d) => d.toISOString().slice(0, 10);

// Traemos desde el 1 del mes de hace 2 meses: cubre todas las vistas y sus
// períodos anteriores comparables (mes pasado vs antemes, últimos 30 vs 30 previos).
function fetchWindow() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  return { since: ymd(start), until: ymd(now) };
}

// Último reporte publicado de un cliente. Se usa como respaldo cuando una
// consulta pesada falla (ej. nivel anuncio de Minorista): en vez de dejar el
// reporte sin creativos, reusamos los del build anterior. Si no se puede leer,
// devuelve null y el build sigue como siempre.
const PREV_BASE = process.env.REPORTS_BASE_URL || "https://reportes.zimba.com.ar/data/";
async function loadPrev(slug) {
  try {
    const res = await fetch(`${PREV_BASE}${slug}.json?t=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
    if (res.ok) return await res.json();
  } catch {}
  // Reportes con contraseña: el anterior está publicado encriptado.
  const pass = clientPass(slug);
  if (!pass) return null;
  try {
    const res = await fetch(`${PREV_BASE}${slug}.enc.json?t=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    return await decryptJSON(await res.json(), pass);
  } catch {
    return null;
  }
}

// Contraseña del reporte de un cliente (clients.json → passwordEnv, valor en un secret).
let CLIENTS_BY_SLUG = {};
function clientPass(slug) {
  const env = CLIENTS_BY_SLUG[slug]?.passwordEnv;
  if (!env) return null;
  if (process.env[env]) return process.env[env];
  // Respaldo: contraseña guardada en el runner (~/.reporte_pass_<slug>), la crea set-report-pass.yml.
  try { return readFileSync(join(homedir(), `.reporte_pass_${slug}`), "utf8").trim() || null; } catch { return null; }
}

async function buildClient(client) {
  // Tipo de cambio por defecto del cliente (clients.json → usdRate). NO se usa
  // para convertir en el build; se guarda en el JSON como valor inicial del
  // campito del dashboard, que es donde ocurre toda la conversión.
  const usdRate = Number(client.usdRate) > 0 ? Number(client.usdRate) : 1000;
  const meta = client.sources.meta;
  const win = fetchWindow();
  // `desde` en clients.json fija un piso de historia (ej. "2026-07-01" para ver julio).
  const since = client.desde && client.desde < win.since ? client.desde : win.since;
  const until = win.until;

  const campaignRows = []; // {account, date, campaign_name, ...}
  const adRows = [];        // {account, date, campaign_name, adset_name, ad_name, ...}
  const demoRows = [];      // {account, date, age, gender, ...}
  const deviceRows = [];    // {account, date, device, ...}
  let prev; // último reporte publicado (se baja solo si hace falta)
  const adsetRows = [];       // {account, date, campaign_name, adset_name, ...} (solo cuentas con adsets:true)
  const status = {};          // {account: {campaigns:[{name,status,budget}], adsets:[...]}}
  let thumbnails = {};      // { ad_name: thumbnail_url }
  const googleConvActions = {}; // { label: [nombres de acciones de conversión] } (para revisar el mapeo)
  const reachWin = {};      // { label: { ventana: { campaign:{nombre:{reach,frequency}}, ad:{...} } } } (solo cuentas con objetivos)
  const accounts = [];
  const accountModes = {};
  const accountPlatforms = {}; // label → "google" (para reconocer cuentas de Google con cualquier nombre)

  // ── Meta (cada cuenta falla sola: si una se cae, las demás y el resto de
  //    fuentes siguen; el cliente se genera igual con lo que haya) ──
  for (const acc of meta?.accounts || []) {
    try {
      registrarTokenMeta(acc.id, acc.tokenEnv);
      if (acc.leadNames) acc.leadTypes = (await resolverConversiones(acc.id, acc.leadNames)) || acc.leadTypes;
      if (acc.msgNames || acc.msgTypes) registrarMsgs(acc.id, (await resolverConversiones(acc.id, acc.msgNames)) || acc.msgTypes);
      if (acc.embudo) registrarEmbudo(acc.id, await resolverConversiones(acc.id, acc.atcNames));
      if (acc.quoteNames || acc.quoteTypes) registrarQuotes(acc.id, (await resolverConversiones(acc.id, acc.quoteNames)) || acc.quoteTypes);
      if (acc.objetivos) registrarObjetivos(acc.id);
      // Cuenta en dólares (ej. Terres): las filas llevan cur:"USD" y el dashboard convierte al sumar.
      const curTag = acc.currency === "USD" ? { cur: "USD" } : {};
      let camps = await fetchMetaCampaignDaily({ adAccountId: acc.id, leadTypes: acc.leadTypes }, since, until);
      // Control de cordura: si Meta devuelve resultados pero gasto E impresiones en 0
      // (pasó el 21/10 con Chill Out y Terres), los datos están rotos. En vez de
      // publicar inversión 0 y ROAS infinitos, reusamos esta cuenta del reporte anterior.
      const sumImp = camps.reduce((a, r) => a + (r.impressions || 0), 0);
      const sumRes = camps.reduce((a, r) => a + (r.purchases || 0) + (r.messages || 0) + (r.leads || 0), 0);
      if (camps.length && sumImp === 0 && sumRes > 0) {
        const probe = await metaProbe({ adAccountId: acc.id });
        (metaDiag[acc.id] ||= { consultas: [] }).probe = probe;
        console.warn(`  ⚠ ${acc.label}: Meta devolvió gasto e impresiones en 0 con ${Math.round(sumRes)} resultados — uso el reporte anterior`);
        if (prev === undefined) prev = await loadPrev(client.slug);
        const viejos = (prev?.campaignRows || []).filter((r) => r.account === acc.label && r.date >= since);
        if (viejos.length && viejos.some((r) => r.impressions > 0)) {
          camps = viejos.map(({ account, cur, ...r }) => r);
          metaDiag[acc.id].respaldo = { filas: camps.length, desde: prev.updatedAt };
        } else {
          console.warn(`  ⚠ ${acc.label}: el reporte anterior tampoco tiene gasto; publico lo que vino`);
        }
      }
      for (const r of camps) campaignRows.push({ account: acc.label, ...curTag, ...r });
      accounts.push(acc.label);
      accountModes[acc.label] = acc.mode || "sales";

      // Nivel ad: es la consulta más pesada y la primera que se cae en las
      // cuentas grandes. Va en su propio try para que un fallo acá no borre la
      // cuenta entera del reporte — el resumen y las campañas ya están traídos.
      let ads = [];
      let adsDeRespaldo = false;
      try {
        ads = await fetchMetaAdDaily({ adAccountId: acc.id, leadTypes: acc.leadTypes }, since, until);
      } catch (e) {
        console.warn(`  ads ${acc.label}: ${e.message}`);
        // Respaldo: creativos de esta cuenta en el último reporte publicado.
        if (prev === undefined) prev = await loadPrev(client.slug);
        const viejos = (prev?.adRows || []).filter((r) => r.account === acc.label && r.date >= since);
        if (viejos.length) {
          ads = viejos.map(({ account, ...r }) => r);
          adsDeRespaldo = true;
          console.warn(`  ads ${acc.label}: uso ${ads.length} filas del reporte anterior (${prev.updatedAt})`);
        }
      }
      for (const r of ads) adRows.push({ account: acc.label, ...curTag, ...r });

      // Breakdowns (best-effort: si alguno falla, seguimos sin romper)
      try {
        const demo = await fetchMetaDemographics({ adAccountId: acc.id, leadTypes: acc.leadTypes }, since, until);
        for (const r of demo) demoRows.push({ account: acc.label, ...curTag, ...r });
      } catch (e) { console.warn(`  demografía ${acc.label}: ${e.message}`); }
      try {
        const dev = await fetchMetaDevices({ adAccountId: acc.id, leadTypes: acc.leadTypes }, since, until);
        for (const r of dev) deviceRows.push({ account: acc.label, ...curTag, ...r });
      } catch (e) { console.warn(`  dispositivo ${acc.label}: ${e.message}`); }
      if (acc.adsets) {
        try {
          const ar = await fetchMetaAdsetDaily({ adAccountId: acc.id, leadTypes: acc.leadTypes }, since, until);
          for (const r of ar) adsetRows.push({ account: acc.label, ...curTag, ...r });
        } catch (e) { console.warn(`  grupos ${acc.label}: ${e.message}`); }
        try { status[acc.label] = await fetchMetaStatuses({ adAccountId: acc.id }); }
        catch (e) { console.warn(`  estados ${acc.label}: ${e.message}`); }
      }
      const adNames = [...new Set(ads.map((r) => r.ad_name))];
      if (adNames.length) { // sin anuncios no pedimos miniaturas (si no, trae TODOS los de la cuenta)
        try {
          const th = await fetchMetaThumbnails({ adAccountId: acc.id }, adNames);
          thumbnails = { ...thumbnails, ...th };
        } catch (e) { console.warn(`  thumbnails ${acc.label}: ${e.message}`); }
        // Las miniaturas que falten, del reporte anterior.
        const faltan = adNames.filter((n) => !thumbnails[n]);
        if (faltan.length) {
          if (prev === undefined) prev = await loadPrev(client.slug);
          for (const n of faltan) if (prev?.thumbnails?.[n]) thumbnails[n] = prev.thumbnails[n];
        }
      }

      // Alcance por ventana fija (mismas ventanas que los botones del reporte).
      if (acc.objetivos) {
        try { reachWin[acc.label] = await fetchMetaReachWindows({ adAccountId: acc.id }, ventanasFijas(until)); }
        catch (e) { console.warn(`  alcance ${acc.label}: ${e.message}`); }
      }
      console.log(`  ${client.slug}/${acc.label}: ${camps.length} campaña, ${ads.length} ad${adsDeRespaldo ? " (respaldo)" : ""}, ${demoRows.length} demo, ${deviceRows.length} device`);
    } catch (e) {
      console.warn(`  ✗ Meta ${client.slug}/${acc.label}: ${e.message} (se omite esta cuenta, sigue el resto)`);
    }
  }

  // ── Google Ads (opcional). `google` puede ser un objeto (una cuenta) o una
  // lista de cuentas. ──
  let googleAdGroups = [];
  let googleKeywords = [];
  let googleSearchTerms = [];
  const googlePorCampana = {};
  const gSrc = client.sources.google;
  const gList = Array.isArray(gSrc) ? gSrc : gSrc ? [gSrc] : [];
  for (const g of gList) {
    if (!g?.enabled || !g.customerId) continue;
    const label = g.label || "Google";
    try {
      const { campaigns, adGroups, keywords, searchTerms, convActions } = await fetchGoogleAll({ customerId: g.customerId, authProfile: g.authProfile, loginCustomerId: g.loginCustomerId, convNames: g.convNames, searchTerms: g.searchTerms }, since, until);
      // Cuenta de Google en modo leads (ej. Terres): sus conversiones son leads, no compras.
      const asLeads = (r) => (g.mode === "leads" ? { ...r, leads: r.convSplit ? r.leads : r.purchases, purchases: 0, revenue: 0 } : r);
      for (const r of campaigns) campaignRows.push({ account: label, ...asLeads(r) });
      for (const r of adGroups) googleAdGroups.push({ account: label, ...asLeads(r) });
      for (const r of keywords) googleKeywords.push({ account: label, ...asLeads(r) });
      for (const r of searchTerms || []) googleSearchTerms.push({ account: label, ...asLeads(r) });
      if (g.searchTerms) googlePorCampana[label] = true;
      accounts.push(label);
      accountModes[label] = g.mode || "sales";
      accountPlatforms[label] = "google";
      if (convActions?.length) googleConvActions[label] = convActions;
      console.log(`  ${client.slug}/${label}: ${campaigns.length} campaña, ${adGroups.length} adgroup, ${keywords.length} keyword (Google Ads)`);
    } catch (e) {
      console.warn(`  Google Ads ${label}: ${e.message}`);
    }
  }

  // ── GA4 (opcional): ventas reales. Con googleRevenue:true, las compras y el
  // valor de Google Ads salen de GA4 (google / cpc, último clic) y no de la
  // plataforma. Además trae la facturación de toda la tienda por fuente.
  let ga4Channels = null;
  let revenueSource = null;
  const ga = client.sources.ga4;
  if (ga?.propertyId) {
    try {
      const g4 = await fetchGa4(ga, since, until);
      ga4Channels = g4.channels;
      if (ga.googleRevenue) {
        const gAccts = new Set(Object.keys(accountPlatforms).filter((a) => accountPlatforms[a] === "google"));
        applyGa4(campaignRows.filter((r) => gAccts.has(r.account)), g4.campaigns, (r) => `${r.date}|${r.campaign_name}`);
        applyGa4(googleAdGroups, g4.adGroups, (r) => `${r.date}|${r.campaign_name}|${r.ad_group_name}`);
        applyGa4(googleKeywords, g4.keywords, (r) => `${r.date}|${r.ad_group_name}|${String(r.keyword).toLowerCase()}`);
        revenueSource = "ga4";
      }
      console.log(`  ${client.slug}/GA4: ${g4.campaigns.length} filas de campaña, ${g4.channels.length} de fuentes`);
    } catch (e) {
      console.warn(`  GA4: ${e.message}`);
    }
  }

  // ── TikTok Ads (opcional; solo si está habilitado en clients.json) ──
  const tk = client.sources.tiktok;
  if (tk?.enabled && tk.advertiserId) {
    const label = tk.label || "TikTok";
    try {
      const camps = await fetchTiktokCampaignDaily({ advertiserId: tk.advertiserId }, since, until);
      // TikTok reporta importes en la moneda de la cuenta (USD). NO convertimos acá:
      // guardamos crudo + marca de moneda (cur) y el dashboard convierte según lo
      // que estés viendo, con el tipo de cambio del campito.
      // Modo leads (ej. Terres): "conversion" son leads, no hay compras. Modo ventas: se descarta.
      const tkMode = (r) => (tk.mode === "leads" ? { ...r, purchases: 0, revenue: 0 } : { ...r, leads: 0 });
      for (const r of camps) campaignRows.push({ account: label, cur: "USD", ...tkMode(r) });
      accounts.push(label);
      accountModes[label] = tk.mode || "sales";
      console.log(`  ${client.slug}/${label}: ${camps.length} campaña (TikTok Ads)`);
      // Nivel anuncio (creativos). Best-effort: si falla, quedan las campañas.
      try {
        const { rows: tkAds, thumbnails: tkThumbs } = await fetchTiktokAdDaily({ advertiserId: tk.advertiserId }, since, until);
        for (const r of tkAds) adRows.push({ account: label, cur: "USD", ...tkMode(r) });
        thumbnails = { ...thumbnails, ...tkThumbs };
        console.log(`  ${client.slug}/${label}: ${tkAds.length} ad (TikTok creativos)`);
      } catch (e) { console.warn(`  TikTok creativos ${label}: ${e.message}`); }
    } catch (e) {
      console.warn(`  TikTok Ads ${label}: ${e.message}`);
    }
  }

  // ── Pinterest Ads (opcional; solo si está habilitado en clients.json) ──
  const pn = client.sources.pinterest;
  if (pn?.enabled && pn.adAccountId) {
    const label = pn.label || "Pinterest";
    try {
      const camps = await fetchPinterestCampaignDaily({ adAccountId: pn.adAccountId }, since, until);
      for (const r of camps) campaignRows.push({ account: label, ...r });
      accounts.push(label);
      accountModes[label] = pn.mode || "sales";
      console.log(`  ${client.slug}/${label}: ${camps.length} campaña (Pinterest Ads)`);
    } catch (e) {
      console.warn(`  Pinterest Ads ${label}: ${e.message}`);
    }
  }

  // ── Tienda Nube (opcional): ventas REALES del ecommerce ──
  let tienda = null;
  const tn = client.sources.tiendanube;
  if (tn?.enabled) {
    try {
      tienda = await fetchTiendanube({ storeId: tn.storeId, tokenEnv: tn.tokenEnv, slug: tn.slug }, since, until);
      const tot = tienda.daily.reduce((a, r) => a + r.orders, 0);
      const lost = tienda.lost.reduce((a, r) => a + r.orders, 0);
      console.log(process.env.GITHUB_ACTIONS ? `  ${client.slug}/TiendaNube: ok` : `  ${client.slug}/TiendaNube: ${tot} órdenes pagadas, ${lost} perdidas, ${tienda.products.length} productos`); // logs públicos: sin números
    } catch (e) {
      console.warn(`  Tienda Nube: ${e.message}`);
    }
  }

  // Si NINGUNA fuente trajo nada, no generamos el cliente (evita publicar vacío).
  if (accounts.length === 0 && !tienda) {
    console.warn(`  ✗ ${client.slug}: ninguna fuente devolvió datos, se omite`);
    return null;
  }

  return {
    slug: client.slug,
    client: client.name,
    usdRate,
    defaultCurrency: client.defaultCurrency || "ARS",
    updatedAt: new Date().toISOString(),
    accounts,
    accountModes,
    accountPlatforms,
    campaignRows,
    adRows,
    adsetRows,
    status,
    demoRows,
    deviceRows,
    thumbnails,
    googleAdGroups,
    googleKeywords,
    googleSearchTerms,
    googlePorCampana,
    brandMatch: (Array.isArray(gSrc) ? gSrc.find((x) => x.brandMatch)?.brandMatch : gSrc?.brandMatch) || "",
    tienda,
    ga4Channels,
    revenueSource,
    cambios: Array.isArray(client.cambios) ? client.cambios : [],
    pendientes: Array.isArray(client.pendientes) ? client.pendientes : [],
    semanal: !!client.semanal,
    marcaBlanca: !!client.marcaBlanca,
    monedaUnica: client.monedaUnica || "",
    leadLabel: client.leadLabel || "",
    leadShort: client.leadShort || "",
    msgLabel: client.msgLabel || "",
    funnel: !!client.funnel,
    campanasDetalle: Array.isArray(client.campanasDetalle) ? client.campanasDetalle : [],
    lineas: Array.isArray(client.lineas) ? client.lineas : [],
    reachWin,
    googleConvActions,
    semanalNota: client.semanalNota || "",
    ventas: Array.isArray(client.ventas) ? client.ventas : [],
  };
}

// Mismas ventanas que fixedRanges() del dashboard, contadas desde `hoy` (YYYY-MM-DD).
function ventanasFijas(hoy) {
  const t = new Date(hoy + "T12:00:00Z");
  const f = (x) => x.toISOString().slice(0, 10);
  const d = (n) => { const x = new Date(t); x.setUTCDate(x.getUTCDate() - n); return f(x); };
  const y = t.getUTCFullYear(), m = t.getUTCMonth();
  return [
    { key: "hoy", since: hoy, until: hoy }, { key: "ayer", since: d(1), until: d(1) },
    { key: "u3", since: d(2), until: hoy }, { key: "u7", since: d(6), until: hoy },
    { key: "u15", since: d(14), until: hoy }, { key: "u30", since: d(29), until: hoy },
    { key: "mes", since: f(new Date(Date.UTC(y, m, 1))), until: hoy },
    { key: "mespasado", since: f(new Date(Date.UTC(y, m - 1, 1))), until: f(new Date(Date.UTC(y, m, 0))) },
  ];
}

// Resumen para el panel de agencia: filas diarias por plataforma (solo cuentas
// modo 'sales', que son las comparables por ROAS). Meta = todo lo que no sea
// Google/TikTok/Pinterest.
function agencyDaily(report) {
  const platOf = (a) => (a === "Google" || report.accountPlatforms?.[a] === "google" ? "Google" : a === "TikTok" ? "TikTok" : a === "Pinterest" ? "Pinterest" : "Meta");
  const salesAccts = report.accounts.filter((a) => (report.accountModes[a] || "sales") === "sales");
  const daily = {};
  for (const r of report.campaignRows) {
    if (!salesAccts.includes(r.account)) continue;
    const plat = platOf(r.account);
    const k = `${r.date}|${plat}`;
    if (!daily[k]) daily[k] = { date: r.date, platform: plat, spend: 0, purchases: 0, revenue: 0 };
    daily[k].spend += r.spend; daily[k].purchases += r.purchases; daily[k].revenue += r.revenue;
  }
  return Object.values(daily);
}

// Encripta un texto con AES-GCM derivando la clave de la password (PBKDF2).
// Compatible con Web Crypto en el navegador (agencia.html desencripta igual).
async function encryptJSON(obj, password) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const km = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    km, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(obj)));
  const b64 = (u8) => Buffer.from(u8).toString("base64");
  return { salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}

async function decryptJSON(enc, password) {
  const b = (s) => new Uint8Array(Buffer.from(s, "base64"));
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: b(enc.salt), iterations: 100000, hash: "SHA-256" },
    km, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b(enc.iv) }, key, b(enc.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

async function main() {
  const clients = JSON.parse(await readFile(join(ROOT, "clients.json"), "utf8"));
  CLIENTS_BY_SLUG = Object.fromEntries(clients.map((c) => [c.slug, c]));
  await mkdir(join(OUT, "data"), { recursive: true });

  const built = [];
  const cifrados = [];
  const agency = [];
  for (const client of clients) {
    console.log(`\n${client.name} (${client.slug})`);
    try {
      const report = await buildClient(client);
      if (!report) continue;
      // Copia sin cifrar para el agente analista (src/agente.js). Va a una carpeta
      // del servidor FUERA de public/, así nunca se publica.
      if (process.env.AGENTE_DIR) {
        await mkdir(process.env.AGENTE_DIR, { recursive: true });
        await writeFile(join(process.env.AGENTE_DIR, `${client.slug}.json`), JSON.stringify(report), "utf8");
      }
      if (client.passwordEnv) {
        // Reporte privado: solo se publica encriptado con la contraseña del cliente.
        const pass = clientPass(client.slug);
        if (pass) {
          await writeFile(join(OUT, "data", `${client.slug}.enc.json`), JSON.stringify(await encryptJSON(report, pass)), "utf8");
          cifrados.push(client.slug);
        } else if (client.marcaBlanca) {
          // Reportes de marca blanca: nunca se publican sin contraseña.
          console.error(`  ⚠ ${client.slug}: falta la contraseña, no se publica`);
          continue;
        } else {
          // Todavía no se cargó el secret: se sigue publicando como antes para no
          // dejar al cliente sin reporte. Apenas exista el secret pasa a cifrado.
          console.error(`  ⚠ ${client.slug}: falta el secret ${client.passwordEnv}, se publica SIN contraseña`);
          await writeFile(join(OUT, "data", `${client.slug}.json`), JSON.stringify(report), "utf8");
        }
      } else {
        await writeFile(join(OUT, "data", `${client.slug}.json`), JSON.stringify(report), "utf8");
      }
      await copyFile(join(ROOT, "src", "dashboard.html"), join(OUT, `${client.slug}.html`));
      built.push({ slug: client.slug, name: client.name });
      agency.push({ slug: client.slug, name: client.name, objetivoMensual: client.objetivoMensual || 0, daily: agencyDaily(report) });
      console.log(`  ✓ ${client.slug} generado`);
    } catch (err) {
      console.error(`  ✗ ${client.slug}: ${err.message}`);
    }
  }

  // Panel de agencia (encriptado). Solo si hay contraseña configurada.
  await writeFile(join(OUT, ".cifrados"), cifrados.join("\n") + "\n", "utf8");
  const agencyPass = process.env.AGENCIA_PASSWORD;
  if (agencyPass) {
    const payload = { updatedAt: new Date().toISOString(), clients: agency };
    const enc = await encryptJSON(payload, agencyPass);
    await writeFile(join(OUT, "data", "agencia.enc.json"), JSON.stringify(enc), "utf8");
    await copyFile(join(ROOT, "src", "agencia.html"), join(OUT, "agencia.html"));
    console.log(`\n  ✓ panel de agencia generado (encriptado, ${agency.length} clientes)`);
  } else {
    console.log(`\n  · panel de agencia omitido (falta AGENCIA_PASSWORD)`);
  }

  const items = built.map((b) => `<li><a href="./${b.slug}.html">${b.name}</a></li>`).join("");
  await writeFile(join(OUT, "index.html"),
    `<!doctype html><meta charset="utf8"><title>Zimba · Reportes</title>` +
    `<body style="font-family:system-ui;background:#f6f7f9;color:#1a1d23;padding:40px">` +
    `<h1>Zimba · Reportes</h1><ul>${items || "<li>Sin reportes.</li>"}</ul>`, "utf8");

  await writeFile(join(OUT, "data", "_diag.json"), JSON.stringify({ at: new Date().toISOString(), meta: metaDiag }, null, 1), "utf8");
  console.log(`\n✔ Build listo. ${built.length} cliente(s).`);
}

main().catch((err) => { console.error("Build falló:", err); process.exit(1); });
