// ─────────────────────────────────────────────
// decisiones-server.js — servidor chiquito en el droplet que guarda qué se hizo
// con cada propuesta del agente ("Hecho" / "Descartado"), para que todo el equipo
// lo vea igual en panel.html.
//
// Lo instala y deja corriendo el workflow setup-agente-server.yml (systemd +
// Caddy con HTTPS). Sin dependencias.
//
//   GET  /decisiones            → { "<dia>|<slug>|<i>": { v, quien, at }, ... }
//   POST /decisiones  {id,v,quien} → guarda (v vacío = borra)
// Las dos piden el header X-Clave = AGENCIA_PASSWORD.
// ─────────────────────────────────────────────

import { createServer } from "node:http";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

const PORT = Number(process.env.PORT || 8787);
const DIR = process.env.AGENTE_HOME || join(homedir(), ".zimba-agente");
const FILE = join(DIR, "decisiones.json");
const ORIGINS = ["https://reportes.zimba.com.ar"];
const CLAVE = process.env.AGENCIA_PASSWORD;
if (!CLAVE) { console.error("Falta AGENCIA_PASSWORD"); process.exit(1); }
const h = (s) => createHash("sha256").update(String(s)).digest();
const CLAVE_H = h(CLAVE);

let datos = {};
try { datos = JSON.parse(await readFile(FILE, "utf8")); } catch {}
await mkdir(DIR, { recursive: true });
async function guardar() {
  await writeFile(FILE + ".tmp", JSON.stringify(datos), "utf8");
  await rename(FILE + ".tmp", FILE);
}

const fallos = new Map(); // ip → intentos fallidos (freno simple a la fuerza bruta)

createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Clave");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/salud") return send(200, { ok: true });
  if (url.pathname !== "/decisiones") return send(404, { error: "no existe" });

  const ip = req.headers["x-forwarded-for"]?.split(",")[0] || req.socket.remoteAddress;
  if ((fallos.get(ip) || 0) >= 20) return send(429, { error: "demasiados intentos" });
  if (!timingSafeEqual(h(req.headers["x-clave"] || ""), CLAVE_H)) {
    fallos.set(ip, (fallos.get(ip) || 0) + 1);
    return send(401, { error: "clave incorrecta" });
  }

  if (req.method === "GET") return send(200, datos);
  if (req.method === "POST") {
    let body = "";
    for await (const c of req) { body += c; if (body.length > 4000) return send(413, { error: "muy grande" }); }
    let p; try { p = JSON.parse(body); } catch { return send(400, { error: "json inválido" }); }
    if (typeof p.id !== "string" || !/^\d{4}-\d\d-\d\d\|[a-z0-9-]+\|\d+$/.test(p.id)) return send(400, { error: "id inválido" });
    if (!p.v) delete datos[p.id];
    else if (["hecho", "descartado"].includes(p.v)) datos[p.id] = { v: p.v, quien: String(p.quien || "").slice(0, 40), at: new Date().toISOString() };
    else return send(400, { error: "valor inválido" });
    await guardar();
    return send(200, datos);
  }
  send(405, { error: "método no permitido" });
}).listen(PORT, "127.0.0.1", () => console.log(`decisiones en 127.0.0.1:${PORT}`));

// Cada hora se limpia el contador de intentos fallidos.
setInterval(() => fallos.clear(), 3600e3).unref();
