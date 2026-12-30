// REIL x NPC daily client-requests sync.
// Pulls buyer/renter property requests from nigeriapropertycentre.com /requests
// using the same route as NPC's official mobile app, and inserts them into the
// REIL `client_requests` table on TiDB. Credentials come from GitHub Actions
// Secrets only. Manual Admin posts are never touched, edited or deleted.

import * as cheerio from "cheerio";
import mysql from "mysql2/promise";
import crypto from "node:crypto";

const NPC_ORIGIN = "https://nigeriapropertycentre.com";
const NPC_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-G991B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 gonative";
const NPC_XRW = "com.nigeriapropertycentre.app";

const EMAIL = process.env.NPC_EMAIL || "";
const PASSWORD = process.env.NPC_PASSWORD || "";
const DATABASE_URL = process.env.DATABASE_URL || "";
const DRY_RUN = process.env.NPC_DRY_RUN === "1" || process.env.NPC_DRY_RUN === "true";
const MAX_ITEMS = Math.max(1, Math.min(50, parseInt(process.env.NPC_MAX_ITEMS || "20", 10) || 20));
const MAX_PAGES = Math.max(1, Math.min(5, parseInt(process.env.NPC_MAX_PAGES || "2", 10) || 2));
const MIN_DELAY_MS = parseInt(process.env.NPC_DELAY_MS || "500", 10) || 500;

const REQUIRED = [["NPC_EMAIL", EMAIL], ["NPC_PASSWORD", PASSWORD]]
  .concat(DRY_RUN ? [] : [["DATABASE_URL", DATABASE_URL]])
  .filter(([, v]) => !v).map(([k]) => k);
if (REQUIRED.length) {
  console.error("SYNC FAILED: missing env " + REQUIRED.join(", "));
  process.exit(1);
}

function fail(msg) { console.error("SYNC FAILED: " + msg); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpSession {
  constructor() { this.cookies = new Map(); }
  async req(path, { method = "GET", body, headers = {} } = {}) {
    const url = path.startsWith("http") ? path : NPC_ORIGIN + path;
    const h = {
      "User-Agent": NPC_UA,
      "X-Requested-With": NPC_XRW,
      Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-NG,en;q=0.9",
      ...headers,
    };
    if (this.cookies.size) h.Cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { method, headers: h, body, redirect: "manual" });
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const pair = sc.split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) {
        const name = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim();
        if (val) this.cookies.set(name, val); else this.cookies.delete(name);
      }
    }
    return res;
  }
  async follow(location) {
    const res = await this.req(location, { headers: { Referer: NPC_ORIGIN + "/login" } });
    const html = await res.text();
    return { status: res.status, location: res.headers.get("location"), html };
  }
}

function csrfToken(html) {
  const m =
    html.match(/<meta name="csrf-token" content="([^"]+)"/i) ||
    html.match(/name="_token"[^>]*value="([^"]+)"/i) ||
    html.match(/value="([^"]+)"[^>]*name="_token"/i);
  return m ? m[1] : null;
}

async function loginNpc(sess) {
  const page = await sess.req("/login");
  const html = await page.text();
  if (page.status !== 200) fail("Could not load NPC login page (HTTP " + page.status + ").");
  const token = csrfToken(html);
  if (!token) fail("Could not find NPC login CSRF token.");
  const res = await sess.req("/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: NPC_ORIGIN + "/login",
      "X-XSRF-TOKEN": token,
    },
    body: new URLSearchParams({ _token: token, email: EMAIL, password: PASSWORD, remember: "1" }).toString(),
  });
  const loc = res.headers.get("location") || "";
  if (res.status === 302 && loc.includes("/login")) {
    fail("NPC login rejected these credentials (\"These credentials do not match our records\"). Double-check NPC email/username and password.");
  }
  if (loc.includes("/email/verify")) {
    fail("NPC login succeeded but the NPC email address is not verified. Open NPC and verify your email first.");
  }
  // Confirm we are actually logged in.
  const dash = await sess.follow(loc && loc.startsWith("http") ? loc : "/");
  if (dash.location?.includes("/login")) fail("NPC bounced the session back to login.");
  if (!/account\/menu|logout|sign-?out/i.test(dash.html)) {
    fail("Could not confirm an active NPC session after login.");
  }
  console.log("NPC login OK.");
}

function parseFeedPage(html, pageNum) {
  const $ = cheerio.load(html);

  // Detect subscription gating on the feed itself.
  const bodyText = $("body").text().replace(/\s+/g, " ");
  if (/subscribe to view requests|unlock (the )?(live )?requests|upgrade your plan to view|view requests plan/i.test(bodyText)) {
    return { gated: true, ids: [] };
  }

  // Cards are <button wire:key="request-<id>" @click="$dispatch('open-request', { id: N })">.
  const ids = [];
  const seen = new Set();
  $('button[wire\\:key^="request-"], [wire\\:key^="request-"]').each((_, el) => {
    const m = ($(el).attr("wire:key") || "").match(/^request-(\d+)$/);
    if (m && !seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
  });
  console.log(`Page ${pageNum}: found ${ids.length} request card(s).`);
  return { gated: false, ids };
}

// Pull the value that follows a label span on a detail page, e.g.
// <span ...>Budget</span> ... <p class="...font-bold...">₦500K / yr</p>
function labelValue($, label) {
  let out = null;
  $("span").each((_, el) => {
    if (out) return;
    if ($(el).text().trim() !== label) return;
    const holder = $(el).parent().parent();
    const p = holder.find("p").first();
    if (p.length) out = p.text().replace(/\s+/g, " ").trim();
  });
  return out;
}

function parseDetailPage(html, id) {
  const $ = cheerio.load(html);
  const url = `${NPC_ORIGIN}/requests/${id}`;

  // Purpose badge, e.g. "For Rent" / "For Sale" / "Short Let".
  let purpose = null;
  $("span.rounded-full").each((_, el) => {
    if (purpose) return;
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (/^(for (sale|rent|lease)|short let)$/i.test(t)) purpose = t;
  });

  const title = ($("h2, h3").first().text() || "").replace(/\s+/g, " ").trim() || null;
  const bedrooms = labelValue($, "Bedrooms");
  const locationRaw = labelValue($, "Location");
  const budget = labelValue($, "Budget");

  // Seeker's brief sits right after the "Seeker's brief" label.
  let brief = null;
  $("span").each((_, el) => {
    if (brief) return;
    if ($(el).text().trim() !== "Seeker's brief") return;
    const p = $(el).closest("div").parent().find("p").first();
    if (p.length) brief = p.text().replace(/\s+/g, " ").trim();
  });

  // Requester name: first bold <p> after the "Requester" label.
  let clientName = null;
  $("span").each((_, el) => {
    if (clientName) return;
    if ($(el).text().trim() !== "Requester") return;
    $(el)
      .parent()
      .find("p")
      .each((__, p) => {
        if (clientName) return;
        const t = $(p).text().replace(/\s+/g, " ").trim();
        if (t && $(p).attr("class")?.includes("font-bold")) clientName = t;
      });
  });

  // Phone from the tel: link (strip bidi marks and spacing; keep + and digits).
  let phone = null;
  const tel = $('a[href^="tel:"]').first().attr("href") || "";
  const digits = tel.replace(/^tel:/i, "").replace(/[^+\d]/g, "");
  if (/^\+?\d{7,15}$/.test(digits)) phone = digits;

  return { id, url, purpose, title, bedrooms, locationRaw, budget, brief, clientName, phone };
}

function mapToReil(d) {
  // Split "Ibeju, Lagos" into REIL's state + location fields (existing row format).
  let state = null, location = null;
  if (d.locationRaw) {
    const parts = d.locationRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      state = parts[parts.length - 1];
      location = parts.slice(0, -1).join(", ");
    } else {
      state = parts[0] || null;
    }
  }
  if (state && /^abuja$/i.test(state)) state = "Abuja, FCT";

  // Title format: "<Type> in <Area>, <State>".
  let typePart = d.title;
  if (d.title) {
    const i = d.title.lastIndexOf(" in ");
    if (i > 0) typePart = d.title.slice(0, i).trim();
  }
  let propertyType = null;
  if (typePart && d.purpose) {
    const n = parseInt(d.bedrooms || "", 10);
    propertyType = d.purpose + ": " + (n > 1 ? `${n} bedroom ${typePart}` : typePart);
  } else if (typePart) {
    propertyType = typePart;
  }

  const refId = `npc-${d.id}`;
  const noteParts = [d.brief, `Source: Nigeria Property Centre (NPC) request #${d.id}`, d.url].filter(Boolean);
  return {
    clientName: d.clientName,
    phone: d.phone,
    state,
    location,
    propertyType,
    budget: d.budget,
    note: noteParts.join("\n\n"),
    refId,
    fingerprint: null,
  };
}

async function alreadySynced(conn, refId) {
  const [rows] = await conn.query("SELECT 1 AS x FROM npc_sync_refs WHERE ref_id = ? LIMIT 1", [refId]);
  return rows.length > 0;
}

async function fingerprintExists(conn, fp) {
  const [rows] = await conn.query(
    "SELECT 1 AS x FROM client_requests WHERE SHA1(LOWER(CONCAT_WS('|', COALESCE(state,''), COALESCE(location,''), COALESCE(property_type,''), COALESCE(budget,''), COALESCE(client_name,'')))) = ? AND created_at > NOW() - INTERVAL 45 DAY LIMIT 1",
    [fp],
  );
  return rows.length > 0;
}

async function insertRequest(conn, row) {
  const [r] = await conn.query(
    "INSERT INTO client_requests (client_name, phone, state, location, property_type, budget, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())",
    [row.clientName, row.phone, row.state, row.location, row.propertyType, row.budget, row.note],
  );
  return Number(r.insertId);
}

async function markSynced(conn, refId, requestId, fp) {
  await conn.query(
    "INSERT INTO npc_sync_refs (ref_id, client_request_id, fingerprint, synced_at) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE client_request_id = VALUES(client_request_id), synced_at = VALUES(synced_at)",
    [refId, requestId, fp],
  );
}

async function main() {
  const sess = new HttpSession();
  await loginNpc(sess);

  // 1. Collect request IDs from the feed pages (newest first).
  const ids = [];
  let gated = false;
  for (let p = 1; p <= MAX_PAGES; p++) {
    const res = await sess.req(`/requests?page=${p}`);
    const html = await res.text();
    if (res.status === 302 && (res.headers.get("location") || "").includes("/login")) {
      fail("NPC session expired mid-sync (redirected to login).");
    }
    const parsed = parseFeedPage(html, p);
    if (parsed.gated) { gated = true; break; }
    for (const id of parsed.ids) if (!ids.includes(id)) ids.push(id);
    if (p < MAX_PAGES) await sleep(MIN_DELAY_MS);
  }

  if (gated) {
    fail("Logged in, but NPC gates the live buyer-requests feed behind the paid \"View Requests\" subscription. Upgrade that NPC plan, then re-run this workflow.");
  }
  if (!ids.length) {
    console.log("No request cards found on the feed. If requests exist, the card selectors need updating (page structure changed).");
    process.exit(0);
  }
  console.log(`Feed collected ${ids.length} unique request ID(s). Import limit per run: ${MAX_ITEMS}.`);

  if (DRY_RUN) {
    console.log("DRY RUN — nothing will be written to the database.");
    for (const id of ids.slice(0, MAX_ITEMS)) {
      await sleep(MIN_DELAY_MS);
      const res = await sess.req(`/requests/${id}`);
      const d = parseDetailPage(await res.text(), id);
      const row = mapToReil(d);
      console.log(`- ${row.refId} | ${d.title ?? "?"} | ${row.clientName ?? "-"} | ${row.phone ?? "-"} | ${row.state ?? "-"} / ${row.location ?? "-"} | ${row.propertyType ?? "-"} | ${row.budget ?? "-"}`);
    }
    console.log(`DRY RUN OK. ${Math.min(ids.length, MAX_ITEMS)} item(s) would be considered for import.`);
    return;
  }

  const url = new URL(DATABASE_URL);
  const conn = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 4000),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: process.env.TIDB_ENABLE_SSL === "true" ? { rejectUnauthorized: true } : undefined,
  });
  try {
    await conn.query(
      "CREATE TABLE IF NOT EXISTS npc_sync_refs (ref_id VARCHAR(160) PRIMARY KEY, client_request_id BIGINT UNSIGNED NULL, fingerprint VARCHAR(64) NULL, synced_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );

    let uploaded = 0, skipped = 0, considered = 0;
    for (const id of ids) {
      if (uploaded >= MAX_ITEMS) break;
      const refId = `npc-${id}`;
      if (await alreadySynced(conn, refId)) { skipped++; continue; }
      await sleep(MIN_DELAY_MS);
      const res = await sess.req(`/requests/${id}`);
      if (res.status !== 200) { skipped++; continue; }
      const row = mapToReil(parseDetailPage(await res.text(), id));
      // Match SQL CONCAT_WS: NULL fields are skipped, not emptied.
      const fpParts = [row.state, row.location, row.propertyType, row.budget, row.clientName]
        .filter((v) => v !== null && v !== undefined);
      row.fingerprint = crypto.createHash("sha1").update(fpParts.join("|").toLowerCase()).digest("hex");
      considered++;
      if (await fingerprintExists(conn, row.fingerprint)) {
        await markSynced(conn, refId, null, row.fingerprint); // never re-consider
        skipped++;
        continue;
      }
      const requestId = await insertRequest(conn, row);
      await markSynced(conn, refId, requestId, row.fingerprint);
      uploaded++;
      console.log(`Imported ${refId} -> client_requests #${requestId}: ${row.clientName ?? "?"} | ${row.propertyType ?? "?"} | ${row.location ?? "?"} | ${row.budget ?? "?"}`);
    }
    console.log(`DONE. Imported: ${uploaded}. Skipped (already synced or failed): ${skipped}.`);
  } finally {
    await conn.end();
  }
}

main().catch((e) => fail(e.message));
