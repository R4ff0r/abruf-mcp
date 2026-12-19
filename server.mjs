// Abruf MCP – öffentliche Webseiten für die Wettentracker-Aufgaben abrufen, ohne Freigabe je Seite.
// Umgebungsvariablen: MCP_PATH (geheimer Pfad, z. B. /mcp-abc123), PORT (setzt Render),
// optional ERLAUBT (Komma-Liste von Domains; leer = alle öffentlichen), GESPERRT (Komma-Liste, immer abgelehnt).
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import * as cheerio from "cheerio";
import dns from "node:dns/promises";
import net from "node:net";
import pdf from "pdf-parse/lib/pdf-parse.js";

const MCP_PATH = process.env.MCP_PATH || "/mcp";
const PORT = parseInt(process.env.PORT || "3000", 10);
const liste = (s) => (s || "").split(",").map((x) => x.trim().toLowerCase().replace(/^www\./, "")).filter(Boolean);
const ERLAUBT = liste(process.env.ERLAUBT);
const GESPERRT = liste(process.env.GESPERRT);
const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 25000;
const TTL_MS = 10 * 60 * 1000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const stats = { abrufe: 0, cache: 0, fehler: 0, gesperrt: {}, start: new Date().toISOString() };
const cache = new Map();

// ---------- Sicherheit: nur öffentliche http(s)-Adressen ----------
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  if (s.startsWith("::ffff:")) return privateIp(s.slice(7));
  return s === "::1" || s === "::" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe80");
}
const passt = (host, l) => l.some((d) => host === d || host.endsWith("." + d));
async function pruefeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Ungültige Adresse"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Nur http/https");
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (passt(host, GESPERRT)) throw new Error(`Domain gesperrt: ${host}`);
  if (ERLAUBT.length && !passt(host, ERLAUBT)) throw new Error(`Domain nicht in der Liste ERLAUBT: ${host}`);
  const ips = net.isIP(u.hostname) ? [u.hostname] : (await dns.lookup(u.hostname, { all: true })).map((x) => x.address);
  if (!ips.length || (ips.some(privateIp) && process.env.TEST_LOKAL !== "1")) throw new Error("Interne Adressen sind nicht erlaubt");
  return u;
}

// ---------- Abruf (Weiterleitungen einzeln geprüft) ----------
async function holen(raw, { sprache = "de-DE,de;q=0.9,en;q=0.8" } = {}) {
  const key = `${raw}|${sprache}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL_MS) { stats.cache++; return { ...hit.v, aus_cache: true }; }
  let url = (await pruefeUrl(raw)).toString();
  for (let i = 0; i < 6; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let r;
    try {
      r = await fetch(url, { redirect: "manual", signal: ctrl.signal, headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/json,application/pdf,text/csv,*/*;q=0.8", "Accept-Language": sprache } });
    } catch (e) {
      clearTimeout(timer);
      throw new Error(e.name === "AbortError" ? `Zeitüberschreitung nach ${TIMEOUT_MS / 1000} s` : `Abruf fehlgeschlagen: ${e.message}`);
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      clearTimeout(timer);
      url = (await pruefeUrl(new URL(r.headers.get("location"), url).toString())).toString();
      continue;
    }
    try {
      const len = Number(r.headers.get("content-length") || 0);
      if (len > MAX_BYTES) throw new Error(`Seite zu groß (${Math.round(len / 1e6)} MB)`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_BYTES) throw new Error("Seite zu groß");
      const v = { status: r.status, url, typ: (r.headers.get("content-type") || "").toLowerCase(), buf, abgerufen: new Date().toISOString() };
      stats.abrufe++;
      if (r.ok) { cache.set(key, { t: Date.now(), v }); if (cache.size > 200) cache.delete(cache.keys().next().value); }
      return v;
    } finally { clearTimeout(timer); }
  }
  throw new Error("Zu viele Weiterleitungen");
}

// ---------- Umwandeln ----------
function dekodieren(buf, typ) {
  let cs = (typ.match(/charset=([^;]+)/) || [])[1];
  if (!cs) { const kopf = buf.subarray(0, 2048).toString("latin1"); cs = (kopf.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1]; }
  try { return new TextDecoder((cs || "utf-8").trim().toLowerCase()).decode(buf); } catch { return buf.toString("utf8"); }
}
const leer = (s) => s.replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();

function htmlZuText(html, basis, mitLinks) {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg,iframe,template,form,button,header nav,footer nav,[aria-hidden=true]").remove();
  const titel = leer($("title").first().text());
  // Tabellen als Zeilen „A | B | C“
  $("table").each((_, t) => {
    const zeilen = [];
    $(t).find("tr").each((__, tr) => {
      const z = $(tr).find("th,td").map((___, c) => leer($(c).text()).replace(/\n/g, " ")).get().filter((x) => x !== "");
      if (z.length) zeilen.push(z.join(" | "));
    });
    $(t).replaceWith(`\n[Tabelle]\n${zeilen.join("\n")}\n[/Tabelle]\n`);
  });
  if (mitLinks) {
    $("a[href]").each((_, a) => {
      const t = leer($(a).text());
      try { const h = new URL($(a).attr("href"), basis).toString(); if (t && /^https?:/.test(h)) $(a).replaceWith(`${t} [${h}]`); } catch {}
    });
  }
  $("br").replaceWith("\n");
  $("p,div,li,h1,h2,h3,h4,h5,h6,section,article,tr,dt,dd").each((_, el) => { $(el).prepend("\n"); $(el).append("\n"); });
  const text = leer($("body").length ? $("body").text() : $.root().text()).replace(/\n{3,}/g, "\n\n");
  return { titel, text };
}

function linksAus(html, basis, filter) {
  const $ = cheerio.load(html);
  const gesehen = new Set(); const out = [];
  const f = filter ? filter.toLowerCase() : null;
  $("a[href]").each((_, a) => {
    let h; try { h = new URL($(a).attr("href"), basis).toString().split("#")[0]; } catch { return; }
    if (!/^https?:/.test(h) || gesehen.has(h)) return;
    const t = leer($(a).text()).replace(/\n/g, " ").slice(0, 120);
    if (f && !(`${t} ${h}`.toLowerCase().includes(f))) return;
    gesehen.add(h); out.push({ text: t, url: h });
  });
  return out;
}

async function inhalt(v, format, mitLinks) {
  const t = v.typ;
  if (t.includes("pdf") || v.buf.subarray(0, 5).toString() === "%PDF-") {
    const p = await pdf(v.buf);
    return { art: "pdf", seiten: p.numpages, text: leer(p.text) };
  }
  const roh = dekodieren(v.buf, t);
  if (format === "roh") return { art: t || "unbekannt", text: roh };
  if (t.includes("json")) { try { return { art: "json", text: JSON.stringify(JSON.parse(roh), null, 1) }; } catch { return { art: "json", text: roh }; } }
  if (t.includes("csv") || t.startsWith("text/plain")) return { art: t.includes("csv") ? "csv" : "text", text: roh };
  if (t.includes("html") || /^\s*</.test(roh)) {
    if (format === "html") return { art: "html", text: roh };
    const h = htmlZuText(roh, v.url, mitLinks);
    return { art: "html", titel: h.titel, text: h.text };
  }
  return { art: t || "unbekannt", text: roh };
}

function hinweisZuStatus(s, text, art) {
  if (s === 403 || s === 429) return "Seite verweigert den Abruf (Bot-Schutz oder zu viele Abrufe) – später erneut versuchen oder Ersatzquelle nutzen";
  if (s === 404) return "Seite nicht gefunden – Adresse prüfen";
  if (s >= 500) return "Fehler auf der Seite selbst – später erneut versuchen";
  if (s === 200 && art === "html" && text.length < 400) return "Sehr wenig Text – die Seite lädt ihre Daten vermutlich per JavaScript nach; Ersatzquelle oder Daten-Unterseite (API/CSV) nutzen";
  if (/just a moment|checking your browser|cf-chl|captcha|access denied/i.test(text.slice(0, 3000))) return "Bot-Schutz-Seite statt Inhalt – Ersatzquelle nutzen";
  return undefined;
}

const ok = (d) => ({ content: [{ type: "text", text: JSON.stringify(d) }] });
const fail = (e, url) => {
  stats.fehler++;
  if (url) { try { const h = new URL(url).hostname.replace(/^www\./, ""); stats.gesperrt[h] = (stats.gesperrt[h] || 0) + 1; } catch {} }
  return { isError: true, content: [{ type: "text", text: `Fehler: ${e.message || e}` }] };
};

async function eineSeite({ url, format = "text", start = 0, max_zeichen = 40000, links = false, sprache }) {
  const v = await holen(url, { sprache });
  const c = await inhalt(v, format, links);
  const ganz = c.text || "";
  const teil = ganz.slice(start, start + max_zeichen);
  const weiter = start + max_zeichen < ganz.length ? start + max_zeichen : undefined;
  return {
    url: v.url, http: v.status, art: c.art, titel: c.titel, seiten: c.seiten,
    abgerufen: v.abgerufen, aus_cache: v.aus_cache || undefined,
    zeichen_gesamt: ganz.length, start, weiter_ab: weiter,
    hinweis: hinweisZuStatus(v.status, ganz, c.art),
    inhalt: teil,
  };
}

// ---------- MCP ----------
function buildServer() {
  const server = new McpServer({ name: "abruf-mcp", version: "1.0.0" });
  const ro = { readOnlyHint: true, openWorldHint: true };

  server.registerTool("seite_abrufen", {
    title: "Webseite abrufen",
    description: "Ruft eine öffentliche Webseite (oder PDF, JSON, CSV) ab und gibt den Inhalt als lesbaren Text zurück – Tabellen als Zeilen „A | B | C“. Für die Quellen im Reiter Quellen des Wettentrackers (✅/🟡). Lange Seiten in Teilen: mit weiter_ab als start erneut aufrufen. 10 Minuten Zwischenspeicher.",
    inputSchema: {
      url: z.string().describe("Vollständige Adresse mit https://"),
      format: z.enum(["text", "html", "roh"]).optional().describe("text = lesbarer Text (Standard), html = Quelltext, roh = unverändert"),
      start: z.number().int().min(0).optional().describe("Zeichen-Position für den nächsten Teil (aus weiter_ab)"),
      max_zeichen: z.number().int().min(1000).max(100000).optional().describe("Höchstens so viele Zeichen je Aufruf (Standard 40000)"),
      links: z.boolean().optional().describe("true = Links als „Text [URL]“ im Text behalten"),
      sprache: z.string().optional().describe("Accept-Language, Standard de-DE,de;q=0.9,en;q=0.8"),
    },
    annotations: ro,
  }, async (a) => { try { return ok(await eineSeite(a)); } catch (e) { return fail(e, a.url); } });

  server.registerTool("seiten_abrufen", {
    title: "Mehrere Webseiten abrufen",
    description: "Ruft bis zu 6 Seiten nacheinander ab (je höchstens max_zeichen, Standard 15000). Fehler einzelner Seiten brechen die anderen nicht ab.",
    inputSchema: {
      urls: z.array(z.string()).min(1).max(6),
      max_zeichen: z.number().int().min(1000).max(40000).optional(),
    },
    annotations: ro,
  }, async ({ urls, max_zeichen = 15000 }) => {
    const ergebnisse = [];
    for (const url of urls) {
      try { ergebnisse.push(await eineSeite({ url, max_zeichen })); }
      catch (e) { fail(e, url); ergebnisse.push({ url, fehler: String(e.message || e) }); }
    }
    return ok({ ergebnisse });
  });

  server.registerTool("links_finden", {
    title: "Links einer Seite finden",
    description: "Listet die Links einer Seite (Text und Adresse), optional gefiltert – um von einer Übersicht (Liga, Spielplan, Team) zur richtigen Unterseite zu kommen.",
    inputSchema: {
      url: z.string(),
      filter: z.string().optional().describe("nur Links, deren Text oder Adresse dieses Wort enthält, z. B. Teamname"),
      max: z.number().int().min(1).max(500).optional().describe("höchstens so viele Links (Standard 150)"),
    },
    annotations: ro,
  }, async ({ url, filter, max = 150 }) => {
    try {
      const v = await holen(url);
      const html = dekodieren(v.buf, v.typ);
      const l = linksAus(html, v.url, filter);
      return ok({ url: v.url, http: v.status, anzahl: l.length, links: l.slice(0, max) });
    } catch (e) { return fail(e, url); }
  });

  server.registerTool("abruf_status", {
    title: "Status des Abruf-Servers",
    description: "Zähler seit dem Start: Abrufe, Treffer aus dem Zwischenspeicher, Fehler je Domain, gesetzte Listen.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => ok({ ...stats, erlaubt: ERLAUBT.length ? ERLAUBT : "alle öffentlichen", gesperrt_liste: GESPERRT }));

  return server;
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => res.json({ status: "ok", name: "abruf-mcp", abrufe: stats.abrufe, fehler: stats.fehler, start: stats.start }));
app.post(MCP_PATH, async (req, res) => {
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(e.message || e) }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.get(MCP_PATH, notAllowed);
app.delete(MCP_PATH, notAllowed);
app.listen(PORT, () => console.log(`abruf-mcp läuft auf Port ${PORT}, Pfad ${MCP_PATH === "/mcp" ? "/mcp" : "(geheim)"}`));
