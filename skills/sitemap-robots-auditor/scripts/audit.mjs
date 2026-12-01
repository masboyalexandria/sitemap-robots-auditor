#!/usr/bin/env node
// Sitemap & Robots Auditor — zero-dependency Node 18+ script.
// Live cross-referencing audit: fetches robots.txt + sitemap(s), then checks
// the two against each other (blocked-but-listed URLs, duplicates, off-host /
// relative URLs, lastmod sanity, 50,000-URL limit, query-string crawl traps).
//
// Usage:
//   node scripts/audit.mjs <site-origin-url | local-dir> [options]
// Options:
//   --json [path]        Write JSON evidence to path (or print JSON to stdout if no path)
//   --now YYYY-MM-DD     Reference date for future/stale lastmod checks (default: today, UTC)
//   --origin <url>       Origin for local-dir mode (default: inferred from sitemap lines / URLs)
//   --sitemap <name|url> Audit only this sitemap (repeatable; local: filename in the dir)
//   --timeout <ms>       Per-fetch timeout (default 30000; sitemap generation can be slow)
//   --max-sitemaps <n>   Cap on sitemap-index children fetched (default 50)
//   --help               Show this help
// Exit codes: 0 = no critical findings, 1 = critical findings present, 2 = usage error.

import { readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const VERSION = "1.0.0";
const UA = `SitemapRobotsAuditor/${VERSION} (zero-dep Node script; single polite fetches)`;
const URL_LIMIT = 50000;
const VALID_CHANGEFREQ = new Set(["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"]);
const MAX_FINDINGS_STORED_PER_CLASS = 50;
const MAX_EXAMPLES_IN_REPORT = 10;

// Published scoring formula: start at 100, deduct per finding, capped per class.
const SCORING = {
  robots_missing:                  { per: 10, cap: 10, severity: "warning",  label: "robots.txt not found" },
  robots_parse_error:              { per: 2,  cap: 6,  severity: "warning",  label: "robots.txt parse errors" },
  robots_no_sitemap_line:          { per: 5,  cap: 5,  severity: "warning",  label: "robots.txt declares no Sitemap: line" },
  robots_sitemap_line_not_absolute:{ per: 3,  cap: 6,  severity: "warning",  label: "Sitemap: line is not an absolute URL" },
  robots_blocks_all:               { per: 15, cap: 15, severity: "critical", label: "robots.txt blocks all crawlers (Disallow: / for *)" },
  sitemap_missing:                 { per: 20, cap: 20, severity: "critical", label: "No sitemap found at all" },
  sitemap_fetch_error:             { per: 10, cap: 20, severity: "critical", label: "Declared sitemap could not be fetched/read" },
  sitemap_malformed_xml:           { per: 20, cap: 20, severity: "critical", label: "Sitemap XML is not well-formed" },
  sitemap_unknown_root:            { per: 10, cap: 10, severity: "critical", label: "Sitemap root element is neither urlset nor sitemapindex" },
  sitemap_empty:                   { per: 10, cap: 10, severity: "warning",  label: "Sitemap contains zero entries" },
  sitemap_over_50000:              { per: 15, cap: 15, severity: "critical", label: "Sitemap exceeds the 50,000-URL protocol limit" },
  sitemap_missing_loc:             { per: 4,  cap: 16, severity: "critical", label: "Sitemap entry without a <loc>" },
  sitemap_relative_url:            { per: 4,  cap: 16, severity: "critical", label: "Sitemap <loc> is not an absolute URL" },
  sitemap_offhost_url:             { per: 4,  cap: 16, severity: "critical", label: "Sitemap <loc> points to a different host" },
  sitemap_blocked_url:             { per: 5,  cap: 25, severity: "critical", label: "Sitemap URL is blocked by robots.txt" },
  duplicate_url:                   { per: 2,  cap: 10, severity: "warning",  label: "Duplicate sitemap URLs (extra occurrences)" },
  future_lastmod:                  { per: 3,  cap: 9,  severity: "warning",  label: "lastmod dated in the future" },
  invalid_lastmod:                 { per: 2,  cap: 6,  severity: "warning",  label: "lastmod is not a valid W3C date" },
  stale_lastmod:                   { per: 1,  cap: 5,  severity: "info",     label: "lastmod older than 2 years (stale signal)" },
  invalid_changefreq:              { per: 1,  cap: 4,  severity: "warning",  label: "changefreq outside the protocol vocabulary" },
  invalid_priority:                { per: 1,  cap: 4,  severity: "warning",  label: "priority outside 0.0–1.0" },
  query_string_url:                { per: 2,  cap: 8,  severity: "warning",  label: "Sitemap URL carries a query string (crawl-trap risk)" },
  non_https_url:                   { per: 3,  cap: 9,  severity: "warning",  label: "Sitemap URL uses http:// on an https site" },
  crawl_delay_note:                { per: 0,  cap: 0,  severity: "info",     label: "Crawl-delay present (ignored by Google; honored by some crawlers)" },
  nested_sitemap_index:            { per: 0,  cap: 0,  severity: "info",     label: "Sitemap index nested inside an index (not expanded beyond one level)" },
};

const FIX_HINTS = {
  sitemap_blocked_url: "Remove the URL from the sitemap or relax the robots rule — listing a blocked URL wastes crawl budget and the page cannot be indexed from that signal.",
  sitemap_malformed_xml: "Fix the XML so it parses (match every opening tag, escape & as &amp;). Search engines discard malformed sitemaps wholesale.",
  sitemap_relative_url: "Make every <loc> a full absolute URL including scheme and host — the sitemap protocol requires it.",
  sitemap_offhost_url: "Sitemaps may only list URLs on the same host (unless cross-submission is verified). Move the URL to that host's sitemap or drop it.",
  sitemap_missing: "Publish a sitemap at /sitemap.xml and declare it with a Sitemap: line in robots.txt.",
  sitemap_fetch_error: "The declared sitemap URL must return 200. Check the path, redirects, and server rules.",
  sitemap_over_50000: "Split the sitemap into multiple files of ≤50,000 URLs and reference them from a sitemap index.",
  robots_no_sitemap_line: "Add `Sitemap: https://your-host/sitemap.xml` to robots.txt so every crawler finds it without guessing.",
  robots_sitemap_line_not_absolute: "Sitemap: lines must be absolute URLs (scheme + host + path), not relative paths.",
  robots_blocks_all: "Disallow: / for * tells every crawler to stay out. Remove it unless the site is intentionally unindexable.",
  duplicate_url: "Deduplicate the sitemap — repeats add no signal and can mask real coverage gaps.",
  future_lastmod: "lastmod must be the real last-change date. Future dates teach crawlers to distrust your lastmod entirely.",
  invalid_lastmod: "Use W3C datetime format (YYYY-MM-DD or a full timestamp) for lastmod.",
  stale_lastmod: "If these pages changed, refresh lastmod; if they truly are untouched for 2+ years, the stale flag is informational only.",
  query_string_url: "Query-string URLs in sitemaps often signal parameter crawl traps. Prefer clean canonical URLs.",
  non_https_url: "List the https:// version — http entries on an https site split signals and can index the wrong scheme.",
  invalid_changefreq: "changefreq must be one of: always, hourly, daily, weekly, monthly, yearly, never.",
  invalid_priority: "priority must be a number from 0.0 to 1.0.",
  robots_missing: "Publish a robots.txt (even a permissive one) so crawlers get explicit rules and your Sitemap: line.",
};

// ---------- argument parsing ----------

function parseArgs(argv) {
  const opts = { target: null, json: undefined, now: null, origin: null, sitemaps: [], timeout: 30000, maxSitemaps: 50, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { opts.json = next; i++; } else opts.json = "-";
    } else if (a === "--now") opts.now = argv[++i];
    else if (a === "--origin") opts.origin = argv[++i];
    else if (a === "--sitemap") opts.sitemaps.push(argv[++i]);
    else if (a === "--timeout") opts.timeout = Number(argv[++i]);
    else if (a === "--max-sitemaps") opts.maxSitemaps = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else if (!opts.target) opts.target = a;
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  return opts;
}

function referenceDate(nowArg) {
  let d;
  if (nowArg) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nowArg)) throw new Error(`--now must be YYYY-MM-DD, got: ${nowArg}`);
    d = new Date(`${nowArg}T23:59:59Z`);
    if (Number.isNaN(d.getTime())) throw new Error(`--now is not a valid date: ${nowArg}`);
  } else {
    const t = new Date();
    d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), 23, 59, 59));
  }
  const staleBefore = new Date(d.getTime());
  staleBefore.setUTCFullYear(staleBefore.getUTCFullYear() - 2);
  return { nowRef: d, staleBefore, label: d.toISOString().slice(0, 10) };
}

// ---------- fetching / reading ----------

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/plain, application/xml, text/xml, */*" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    let text = null;
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try { text = gunzipSync(buf).toString("utf8"); } catch { text = null; }
    }
    if (text === null) text = buf.toString("utf8");
    return { ok: res.status >= 200 && res.status < 300, status: res.status, finalUrl: res.url, bytes: buf.length, text, error: null, fetch_ms: Date.now() - started };
  } catch (e) {
    return { ok: false, status: null, finalUrl: url, bytes: 0, text: null, error: String(e && e.message ? e.message : e), fetch_ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function readLocal(path) {
  try {
    const buf = readFileSync(path);
    let text = null;
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try { text = gunzipSync(buf).toString("utf8"); } catch { text = null; }
    }
    if (text === null) text = buf.toString("utf8");
    return { ok: true, status: null, finalUrl: path, bytes: buf.length, text, error: null };
  } catch (e) {
    return { ok: false, status: null, finalUrl: path, bytes: 0, text: null, error: String(e && e.message ? e.message : e) };
  }
}

// ---------- robots.txt parsing & matching (RFC 9309 subset) ----------

function parseRobots(text) {
  const groups = [];
  const sitemapLines = [];
  const parseErrors = [];
  const notes = [];
  let current = null;
  const lines = text.split(/\r\n|\n|\r/);
  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const noComment = rawLine.split("#")[0];
    const line = noComment.trim();
    if (!line) return;
    const colon = line.indexOf(":");
    if (colon === -1) {
      parseErrors.push({ line: lineNo, message: `Line has no "field: value" separator: "${line.slice(0, 80)}"` });
      return;
    }
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!value) { parseErrors.push({ line: lineNo, message: "User-agent line with an empty value" }); return; }
      if (!current || current.hasRules) {
        current = { user_agents: [], rules: [], crawl_delay: null, hasRules: false };
        groups.push(current);
      }
      current.user_agents.push(value);
    } else if (field === "allow" || field === "disallow") {
      if (!current) {
        parseErrors.push({ line: lineNo, message: `${field} rule appears before any User-agent group` });
        return;
      }
      current.rules.push({ type: field, pattern: value });
      current.hasRules = true;
    } else if (field === "crawl-delay") {
      if (!current) { parseErrors.push({ line: lineNo, message: "Crawl-delay appears before any User-agent group" }); return; }
      current.crawl_delay = value;
      current.hasRules = true;
    } else if (field === "sitemap") {
      sitemapLines.push(value);
    } else if (field === "host" || field === "request-rate" || field === "visit-time") {
      notes.push(`Non-standard directive "${field}" on line ${lineNo} (ignored by most crawlers)`);
    } else {
      notes.push(`Unknown field "${field}" on line ${lineNo} (ignored)`);
    }
  });
  for (const g of groups) delete g.hasRules;
  return { groups, sitemapLines, parseErrors, notes };
}

function selectGroups(groups, agent) {
  const a = agent.toLowerCase();
  const specific = groups.filter((g) => g.user_agents.some((ua) => ua.toLowerCase() === a));
  if (specific.length > 0) return specific;
  return groups.filter((g) => g.user_agents.some((ua) => ua === "*"));
}

function ruleMatches(pattern, pathWithQuery) {
  if (pattern === "") return false; // empty Disallow/Allow matches nothing
  let p = pattern;
  let anchored = false;
  if (p.endsWith("$")) { anchored = true; p = p.slice(0, -1); }
  const escaped = p.split("*").map((chunk) => chunk.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const re = new RegExp(`^${escaped}${anchored ? "$" : ""}`);
  return re.test(pathWithQuery);
}

function robotsVerdict(groups, agent, pathWithQuery) {
  const applicable = selectGroups(groups, agent);
  let best = null;
  for (const g of applicable) {
    for (const rule of g.rules) {
      if (!ruleMatches(rule.pattern, pathWithQuery)) continue;
      const len = rule.pattern.length;
      if (!best || len > best.len || (len === best.len && rule.type === "allow")) {
        best = { len, type: rule.type, pattern: rule.pattern, agent_group: g.user_agents.join(", ") };
      }
    }
  }
  return { blocked: best !== null && best.type === "disallow", matched_rule: best };
}

// ---------- lightweight XML well-formedness check ----------

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

function checkXml(text) {
  const errors = [];
  const stack = [];
  let root = null;
  let rootClosed = false;
  let i = 0;
  const n = text.length;
  const pushError = (message, at) => { if (errors.length < 20) errors.push({ message, line: lineAt(text, at) }); };

  while (i < n) {
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i);
      if (end === -1) { pushError("Unterminated processing instruction", i); break; }
      i = end + 2;
    } else if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i);
      if (end === -1) { pushError("Unterminated XML comment", i); break; }
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i);
      if (end === -1) { pushError("Unterminated CDATA section", i); break; }
      i = end + 3;
    } else if (text.startsWith("<!", i)) {
      // DOCTYPE or other declaration: scan to ">" respecting an internal [ ... ] subset
      let j = i + 2, depth = 0, closed = false;
      while (j < n) {
        if (text[j] === "[") depth++;
        else if (text[j] === "]") depth--;
        else if (text[j] === ">" && depth <= 0) { closed = true; break; }
        j++;
      }
      if (!closed) { pushError("Unterminated declaration", i); break; }
      i = j + 1;
    } else if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i);
      if (end === -1) { pushError("Unterminated closing tag", i); break; }
      const name = text.slice(i + 2, end).trim();
      if (!/^[A-Za-z_][\w:.-]*$/.test(name)) {
        pushError(`Invalid closing tag name "</${name}>"`, i);
      } else if (stack.length === 0) {
        pushError(`Stray closing tag </${name}> with no matching opening tag`, i);
      } else if (stack[stack.length - 1] !== name) {
        pushError(`Mismatched closing tag </${name}> — expected </${stack[stack.length - 1]}>`, i);
        const idx = stack.lastIndexOf(name);
        if (idx !== -1) stack.length = idx; // recover: pop through the matching ancestor
        else stack.pop();
        if (stack.length === 0) rootClosed = true;
      } else {
        stack.pop();
        if (stack.length === 0) rootClosed = true;
      }
      i = end + 1;
    } else if (text[i] === "<") {
      // opening tag: scan to ">" respecting quoted attribute values
      let j = i + 1, quote = null, closed = false;
      while (j < n) {
        const c = text[j];
        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === ">") { closed = true; break; }
        j++;
      }
      if (!closed) { pushError("Unterminated opening tag", i); break; }
      const inner = text.slice(i + 1, j).trim();
      const selfClosing = inner.endsWith("/");
      const name = inner.split(/\s+/)[0].replace(/\/$/, "");
      if (!/^[A-Za-z_][\w:.-]*$/.test(name)) {
        pushError(`Invalid tag name "<${name}>"`, i);
      } else {
        if (stack.length === 0) {
          if (rootClosed) pushError(`Multiple root elements (second root <${name}>)`, i);
          if (root === null) root = name;
          if (selfClosing) rootClosed = true;
        }
        if (!selfClosing) stack.push(name);
      }
      i = j + 1;
    } else {
      const next = text.indexOf("<", i);
      const chunk = text.slice(i, next === -1 ? n : next);
      if (stack.length === 0 && chunk.trim() !== "") pushError("Text outside the root element", i);
      const amp = /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.exec(chunk);
      if (amp) pushError("Unescaped ampersand (& must be written as &amp;)", i + amp.index);
      i = next === -1 ? n : next;
    }
  }
  if (stack.length > 0) pushError(`Unclosed element(s) at end of file: ${stack.map((s) => `<${s}>`).join(" > ")}`, n);
  if (root === null) pushError("No root element found", 0);
  return { well_formed: errors.length === 0, errors, root };
}

function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

function tagText(block, tag) {
  const re = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${tag}>`, "i");
  const m = re.exec(block);
  return m ? decodeEntities(m[1]).trim() : null;
}

function extractSitemap(text, rootName) {
  const local = (rootName || "").split(":").pop().toLowerCase();
  const entries = [];
  if (local === "sitemapindex") {
    const blocks = text.match(/<(?:[A-Za-z_][\w.-]*:)?sitemap(?:\s[^>]*)?>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?sitemap>/gi) || [];
    for (const b of blocks) entries.push({ loc: tagText(b, "loc"), lastmod: tagText(b, "lastmod") });
    return { root_type: "sitemapindex", entries };
  }
  if (local === "urlset") {
    const blocks = text.match(/<(?:[A-Za-z_][\w.-]*:)?url(?:\s[^>]*)?>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?url>/gi) || [];
    for (const b of blocks) {
      entries.push({
        loc: tagText(b, "loc"),
        lastmod: tagText(b, "lastmod"),
        changefreq: tagText(b, "changefreq"),
        priority: tagText(b, "priority"),
      });
    }
    return { root_type: "urlset", entries };
  }
  return { root_type: "unknown", entries: [] };
}

// ---------- lastmod validation ----------

function parseLastmod(s) {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/.exec(s.trim());
  if (!m) return null;
  const [, y, mo = "01", d = "01", hh = "00", mm = "00", ss = "00", tz = "Z"] = m;
  const Y = Number(y), Mo = Number(mo), D = Number(d), H = Number(hh), Mi = Number(mm), S = Number(ss);
  if (Mo < 1 || Mo > 12 || D < 1 || D > 31 || H > 23 || Mi > 59 || S > 60) return null;
  const base = Date.UTC(Y, Mo - 1, D, H, Mi, S);
  const chk = new Date(base);
  if (chk.getUTCFullYear() !== Y || chk.getUTCMonth() !== Mo - 1 || chk.getUTCDate() !== D) return null; // e.g. Feb 30
  let ms = base;
  if (tz && tz !== "Z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const off = (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(4, 6))) * 60000;
    ms = base - sign * off;
  }
  return new Date(ms);
}

// ---------- findings bookkeeping ----------

class Auditor {
  constructor() {
    this.counts = {};
    this.findings = [];
    this.storedPerClass = {};
    for (const k of Object.keys(SCORING)) { this.counts[k] = 0; this.storedPerClass[k] = 0; }
  }
  add(cls, subject, message) {
    this.counts[cls]++;
    if (this.storedPerClass[cls] < MAX_FINDINGS_STORED_PER_CLASS) {
      this.findings.push({ class: cls, severity: SCORING[cls].severity, subject: subject ?? null, message });
      this.storedPerClass[cls]++;
    }
  }
  score() {
    const deductions = [];
    let total = 0;
    for (const [cls, spec] of Object.entries(SCORING)) {
      const count = this.counts[cls];
      const deducted = Math.min(spec.cap, count * spec.per);
      if (count > 0) deductions.push({ class: cls, label: spec.label, count, per_unit: spec.per, cap: spec.cap, deducted });
      total += deducted;
    }
    return { value: Math.max(0, 100 - total), max: 100, total_deducted: total, deductions };
  }
  hasCritical() {
    return Object.entries(this.counts).some(([cls, c]) => c > 0 && SCORING[cls].severity === "critical");
  }
}

// ---------- sitemap loading (live + local share the shape) ----------

function normalizeUrl(u) {
  try { return new URL(u).href; } catch { return u; }
}

async function loadSitemapLive(url, opts) {
  const r = await fetchText(url, opts.timeout);
  return { source: url, declared: true, status: r.status, final_url: r.finalUrl, bytes: r.bytes, ok: r.ok, error: r.error, text: r.text, fetch_ms: r.fetch_ms };
}

function loadSitemapLocal(dir, name, declared) {
  const path = join(dir, name);
  const r = readLocal(path);
  return { source: name, declared, status: null, final_url: path, bytes: r.bytes, ok: r.ok, error: r.error, text: r.text };
}

function analyzeSitemapDoc(doc, auditor) {
  const xml = checkXml(doc.text || "");
  const extracted = extractSitemap(doc.text || "", xml.root);
  const record = {
    source: doc.source,
    declared: doc.declared,
    status: doc.status,
    final_url: doc.final_url,
    bytes: doc.bytes,
    fetched_ok: doc.ok,
    fetch_error: doc.error,
    fetch_ms: doc.fetch_ms ?? null,
    root_element: xml.root,
    root_type: extracted.root_type,
    well_formed: xml.well_formed,
    xml_errors: xml.errors,
    entry_count: extracted.entries.length,
    entries: extracted.entries,
  };
  if (!xml.well_formed) {
    auditor.add("sitemap_malformed_xml", doc.source, `XML is not well-formed: ${xml.errors.map((e) => `${e.message} (line ${e.line})`).join("; ")}`);
  }
  if (extracted.root_type === "unknown") {
    auditor.add("sitemap_unknown_root", doc.source, `Root element <${xml.root ?? "?"}> is neither <urlset> nor <sitemapindex>`);
  }
  if (extracted.root_type !== "unknown" && extracted.entries.length === 0) {
    auditor.add("sitemap_empty", doc.source, "Sitemap contains zero entries");
  }
  if (extracted.entries.length > URL_LIMIT) {
    auditor.add("sitemap_over_50000", doc.source, `${extracted.entries.length} entries exceed the 50,000 protocol limit`);
  }
  return record;
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    console.log(`Sitemap & Robots Auditor v${VERSION}\n\nUsage: node scripts/audit.mjs <site-origin-url | local-dir> [options]\n  --json [path]         JSON evidence (to path, or stdout if no path)\n  --now YYYY-MM-DD      Reference date for lastmod checks (default today UTC)\n  --origin <url>        Origin for local-dir mode\n  --sitemap <name|url>  Audit only this sitemap (repeatable)\n  --timeout <ms>        Per-fetch timeout (default 30000)\n  --max-sitemaps <n>    Cap on index children fetched (default 50)\nExit: 0 clean, 1 critical findings, 2 usage error.`);
    process.exit(opts.help ? 0 : 2);
  }
  const { nowRef, staleBefore, label: nowLabel } = referenceDate(opts.now);
  const auditor = new Auditor();

  const isLive = /^https?:\/\//i.test(opts.target);
  let mode, origin = null, localDir = null;
  let sitemapOverrides = [...opts.sitemaps];

  if (isLive) {
    mode = "live";
    const u = new URL(opts.target);
    origin = u.origin;
    if (/\.(xml|xml\.gz|gz)$/i.test(u.pathname) && sitemapOverrides.length === 0) sitemapOverrides = [u.href];
  } else {
    mode = "local";
    const p = resolve(opts.target);
    if (!existsSync(p)) { console.error(`Target not found: ${opts.target}`); process.exit(2); }
    if (statSync(p).isDirectory()) localDir = p;
    else {
      localDir = dirname(p);
      if (sitemapOverrides.length === 0 && /\.(xml|xml\.gz|gz)$/i.test(p)) sitemapOverrides = [basename(p)];
    }
    if (opts.origin) origin = new URL(opts.origin).origin;
  }

  // --- robots ---
  let robotsDoc;
  if (mode === "live") {
    const r = await fetchText(`${origin}/robots.txt`, opts.timeout);
    robotsDoc = { source: `${origin}/robots.txt`, found: r.ok, status: r.status, final_url: r.finalUrl, bytes: r.bytes, error: r.error, text: r.ok ? r.text : null, fetch_ms: r.fetch_ms };
  } else {
    const path = join(localDir, "robots.txt");
    const r = readLocal(path);
    robotsDoc = { source: "robots.txt", found: r.ok, status: null, final_url: path, bytes: r.bytes, error: r.error, text: r.ok ? r.text : null };
  }
  const robotsParsed = robotsDoc.found && robotsDoc.text !== null
    ? parseRobots(robotsDoc.text)
    : { groups: [], sitemapLines: [], parseErrors: [], notes: [] };

  if (!robotsDoc.found) {
    auditor.add("robots_missing", robotsDoc.source, mode === "live"
      ? `No robots.txt served at ${origin}/robots.txt (status ${robotsDoc.status ?? "network error"})`
      : "No robots.txt found in the local directory");
  }
  for (const e of robotsParsed.parseErrors) auditor.add("robots_parse_error", `robots.txt line ${e.line}`, e.message);
  if (robotsDoc.found && robotsParsed.sitemapLines.length === 0) {
    auditor.add("robots_no_sitemap_line", "robots.txt", "robots.txt contains no Sitemap: line");
  }
  const absoluteSitemapLines = [];
  for (const line of robotsParsed.sitemapLines) {
    if (/^https?:\/\//i.test(line)) absoluteSitemapLines.push(line);
    else auditor.add("robots_sitemap_line_not_absolute", line, `Sitemap: line "${line}" is not an absolute URL (skipped for fetching)`);
  }
  const crawlDelayGroups = robotsParsed.groups.filter((g) => g.crawl_delay !== null);
  for (const g of crawlDelayGroups) {
    auditor.add("crawl_delay_note", g.user_agents.join(", "), `Crawl-delay: ${g.crawl_delay} for ${g.user_agents.join(", ")} — Google ignores Crawl-delay; some other crawlers honor it`);
  }
  // blocks-all check for *
  const starGroups = selectGroups(robotsParsed.groups, "*");
  const starBlocksAll = starGroups.some((g) => g.rules.some((r) => r.type === "disallow" && (r.pattern === "/" || r.pattern === "/*")))
    && !starGroups.some((g) => g.rules.some((r) => r.type === "allow" && r.pattern.length > 1));
  if (starBlocksAll) auditor.add("robots_blocks_all", "robots.txt", "User-agent: * group disallows / with no longer Allow override — the whole site is blocked");

  // --- sitemap discovery ---
  const sitemapRecords = [];
  const seenSources = new Set();
  const candidates = []; // {kind:'live'|'local', ref, declared}
  if (sitemapOverrides.length > 0) {
    for (const s of sitemapOverrides) candidates.push({ ref: s, declared: true });
  } else if (mode === "live") {
    for (const line of absoluteSitemapLines) candidates.push({ ref: line, declared: true });
    const guessed = `${origin}/sitemap.xml`;
    if (!candidates.some((c) => normalizeUrl(c.ref) === normalizeUrl(guessed))) candidates.push({ ref: guessed, declared: false });
  } else {
    for (const line of absoluteSitemapLines) candidates.push({ ref: basename(new URL(line).pathname), declared: true, fromLine: line });
    if (!candidates.some((c) => c.ref === "sitemap.xml")) candidates.push({ ref: "sitemap.xml", declared: false });
  }

  const notes = [...robotsParsed.notes];
  let anySitemapLoaded = false;
  const queue = candidates.map((c) => ({ ...c, depth: 0 }));
  let childrenFetched = 0;
  while (queue.length > 0) {
    const cand = queue.shift();
    const key = mode === "live" ? normalizeUrl(cand.ref) : cand.ref;
    if (seenSources.has(key)) continue;
    seenSources.add(key);
    let doc;
    if (mode === "live") {
      const url = /^https?:\/\//i.test(cand.ref) ? cand.ref : new URL(cand.ref, origin).href;
      doc = await loadSitemapLive(url, opts);
      doc.declared = cand.declared;
    } else {
      const name = /^https?:\/\//i.test(cand.ref) ? basename(new URL(cand.ref).pathname) : cand.ref;
      doc = loadSitemapLocal(localDir, name, cand.declared);
    }
    if (!doc.ok) {
      if (cand.declared) {
        auditor.add("sitemap_fetch_error", doc.source, mode === "live"
          ? `Declared sitemap could not be fetched (status ${doc.status ?? "network error"}${doc.error ? `: ${doc.error}` : ""})`
          : `Declared sitemap file not readable (${doc.error ?? "missing"})`);
      } else {
        notes.push(`Guessed sitemap ${doc.source} not present — informational only (it was not declared in robots.txt)`);
      }
      sitemapRecords.push({ source: doc.source, declared: cand.declared, status: doc.status, final_url: doc.final_url, bytes: doc.bytes, fetched_ok: false, fetch_error: doc.error, fetch_ms: doc.fetch_ms ?? null, root_element: null, root_type: "unfetched", well_formed: null, xml_errors: [], entry_count: 0, entries: [] });
      continue;
    }
    anySitemapLoaded = true;
    const record = analyzeSitemapDoc(doc, auditor);
    sitemapRecords.push(record);
    if (record.root_type === "sitemapindex") {
      if (cand.depth >= 1) {
        // One-level expansion only: an index inside an index is noted, not expanded.
        auditor.add("nested_sitemap_index", doc.source, "Sitemap index nested inside another index — children not expanded (one-level limit)");
      } else {
        for (const child of record.entries) {
          if (!child.loc) { auditor.add("sitemap_missing_loc", doc.source, "Sitemap index entry without a <loc>"); continue; }
          if (childrenFetched >= opts.maxSitemaps) { notes.push(`Sitemap-index expansion capped at ${opts.maxSitemaps} children; remaining children not fetched`); break; }
          childrenFetched++;
          queue.push({ ref: child.loc, declared: true, fromIndex: true, depth: cand.depth + 1 });
        }
      }
    }
  }

  if (!anySitemapLoaded) {
    auditor.add("sitemap_missing", mode === "live" ? origin : localDir, "No sitemap could be loaded (neither declared Sitemap: lines nor /sitemap.xml)");
  }

  // --- origin resolution for local mode ---
  if (mode === "local" && !origin) {
    if (absoluteSitemapLines.length > 0) origin = new URL(absoluteSitemapLines[0]).origin;
    else {
      const hostCounts = new Map();
      for (const rec of sitemapRecords) for (const e of rec.entries) {
        try { const o = new URL(e.loc).origin; hostCounts.set(o, (hostCounts.get(o) || 0) + 1); } catch { /* relative */ }
      }
      origin = hostCounts.size > 0 ? [...hostCounts.entries()].sort((a, b) => b[1] - a[1])[0][0] : "https://example.test";
      notes.push(`Local origin inferred as ${origin} (pass --origin to override)`);
    }
  }
  const originUrl = new URL(origin);
  const originHost = originUrl.host;
  const originIsHttps = originUrl.protocol === "https:";

  // --- per-URL checks + cross-checks ---
  const allEntries = [];
  for (const rec of sitemapRecords) {
    if (rec.root_type !== "urlset") continue;
    for (const e of rec.entries) allEntries.push({ ...e, sitemap_source: rec.source });
  }

  const locCounts = new Map();
  for (const e of allEntries) if (e.loc) locCounts.set(e.loc, (locCounts.get(e.loc) || 0) + 1);
  let duplicateExtra = 0;
  for (const [loc, c] of locCounts) {
    if (c > 1) {
      duplicateExtra += c - 1;
      for (let k = 0; k < c - 1; k++) auditor.add("duplicate_url", loc, `URL appears ${c} times across the sitemap(s) (extra occurrence ${k + 1} of ${c - 1})`);
    }
  }

  const blockedStar = new Set();
  const blockedGooglebot = new Set();
  const blockedAny = new Set();
  const blockedDetails = [];

  for (const e of allEntries) {
    if (!e.loc) { auditor.add("sitemap_missing_loc", e.sitemap_source, "URL entry without a <loc>"); continue; }
    let u = null;
    try { u = new URL(e.loc); } catch { u = null; }
    if (!u || !/^https?:$/.test(u.protocol)) {
      auditor.add("sitemap_relative_url", e.loc, `Sitemap <loc> "${e.loc}" is not an absolute http(s) URL`);
    } else {
      if (u.host !== originHost) {
        auditor.add("sitemap_offhost_url", e.loc, `Sitemap <loc> host "${u.host}" differs from site host "${originHost}"`);
      } else {
        // cross-check: robots blocking (same-host absolute URLs only)
        const pathWithQuery = u.pathname + u.search;
        const vStar = robotsVerdict(robotsParsed.groups, "*", pathWithQuery);
        const vGoogle = robotsVerdict(robotsParsed.groups, "Googlebot", pathWithQuery);
        if (vStar.blocked) blockedStar.add(e.loc);
        if (vGoogle.blocked) blockedGooglebot.add(e.loc);
        if (vStar.blocked || vGoogle.blocked) {
          if (!blockedAny.has(e.loc)) {
            blockedAny.add(e.loc);
            const agents = [];
            if (vStar.blocked) agents.push(`* (rule "Disallow: ${vStar.matched_rule.pattern}")`);
            if (vGoogle.blocked) agents.push(`Googlebot (rule "Disallow: ${vGoogle.matched_rule.pattern}")`);
            auditor.add("sitemap_blocked_url", e.loc, `Listed in sitemap but blocked by robots.txt for ${agents.join(" and ")}`);
            blockedDetails.push({ url: e.loc, blocked_for_star: vStar.blocked, blocked_for_googlebot: vGoogle.blocked, star_rule: vStar.matched_rule, googlebot_rule: vGoogle.matched_rule });
          }
        }
      }
      if (u.search && u.search.length > 1) auditor.add("query_string_url", e.loc, `Sitemap URL carries query string "${u.search}"`);
      if (originIsHttps && u.protocol === "http:") auditor.add("non_https_url", e.loc, "Sitemap URL uses http:// while the site origin is https://");
    }
    if (e.lastmod !== null && e.lastmod !== undefined && e.lastmod !== "") {
      const parsed = parseLastmod(e.lastmod);
      if (!parsed) auditor.add("invalid_lastmod", e.loc, `lastmod "${e.lastmod}" is not a valid W3C date`);
      else if (parsed > nowRef) auditor.add("future_lastmod", e.loc, `lastmod ${e.lastmod} is after the reference date ${nowLabel}`);
      else if (parsed < staleBefore) auditor.add("stale_lastmod", e.loc, `lastmod ${e.lastmod} is more than 2 years before ${nowLabel}`);
    }
    if (e.changefreq !== null && e.changefreq !== undefined && e.changefreq !== "") {
      if (!VALID_CHANGEFREQ.has(e.changefreq.trim().toLowerCase())) auditor.add("invalid_changefreq", e.loc, `changefreq "${e.changefreq}" is not in the protocol vocabulary`);
    }
    if (e.priority !== null && e.priority !== undefined && e.priority !== "") {
      const p = Number(e.priority);
      if (!Number.isFinite(p) || p < 0 || p > 1) auditor.add("invalid_priority", e.loc, `priority "${e.priority}" is not a number in 0.0–1.0`);
    }
  }

  const score = auditor.score();
  const criticalCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "critical").reduce((s, [, n]) => s + n, 0);
  const warningCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "warning").reduce((s, [, n]) => s + n, 0);
  const infoCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "info").reduce((s, [, n]) => s + n, 0);

  const summary = {
    score: score.value,
    critical_findings: criticalCount,
    warning_findings: warningCount,
    info_findings: infoCount,
    robots_found: robotsDoc.found,
    robots_group_count: robotsParsed.groups.length,
    robots_rule_count: robotsParsed.groups.reduce((s, g) => s + g.rules.length, 0),
    robots_sitemap_line_count: robotsParsed.sitemapLines.length,
    sitemap_files_loaded: sitemapRecords.filter((r) => r.fetched_ok).length,
    sitemap_files_attempted: sitemapRecords.length,
    total_url_entries: allEntries.length,
    unique_urls: locCounts.size,
    duplicate_extra_count: duplicateExtra,
    blocked_for_star_count: blockedStar.size,
    blocked_for_googlebot_count: blockedGooglebot.size,
    blocked_any_count: blockedAny.size,
    relative_url_count: auditor.counts.sitemap_relative_url,
    offhost_url_count: auditor.counts.sitemap_offhost_url,
    missing_loc_count: auditor.counts.sitemap_missing_loc,
    query_string_url_count: auditor.counts.query_string_url,
    non_https_url_count: auditor.counts.non_https_url,
    future_lastmod_count: auditor.counts.future_lastmod,
    stale_lastmod_count: auditor.counts.stale_lastmod,
    invalid_lastmod_count: auditor.counts.invalid_lastmod,
    invalid_changefreq_count: auditor.counts.invalid_changefreq,
    invalid_priority_count: auditor.counts.invalid_priority,
    malformed_sitemap_count: auditor.counts.sitemap_malformed_xml,
    over_limit_sitemap_count: auditor.counts.sitemap_over_50000,
    max_urls_in_one_sitemap: sitemapRecords.reduce((m, r) => Math.max(m, r.entry_count), 0),
    url_limit: URL_LIMIT,
  };

  const evidence = {
    tool: "sitemap-robots-auditor",
    version: VERSION,
    generated_at: new Date().toISOString(),
    target: { input: opts.target, mode, origin },
    reference_date: nowLabel,
    stale_before: staleBefore.toISOString().slice(0, 10),
    robots: {
      source: robotsDoc.source, found: robotsDoc.found, status: robotsDoc.status, final_url: robotsDoc.final_url,
      bytes: robotsDoc.bytes, fetch_error: robotsDoc.error, fetch_ms: robotsDoc.fetch_ms ?? null,
      groups: robotsParsed.groups, sitemap_lines: robotsParsed.sitemapLines,
      parse_errors: robotsParsed.parseErrors,
    },
    sitemaps: sitemapRecords.map((r) => ({
      source: r.source, declared: r.declared, status: r.status, final_url: r.final_url, bytes: r.bytes,
      fetched_ok: r.fetched_ok, fetch_error: r.fetch_error, fetch_ms: r.fetch_ms ?? null, root_element: r.root_element, root_type: r.root_type,
      well_formed: r.well_formed, xml_errors: r.xml_errors, entry_count: r.entry_count,
      entries: r.entries,
    })),
    blocked_details: blockedDetails,
    findings: auditor.findings,
    counts_by_class: auditor.counts,
    score,
    summary,
    notes,
    exit_code: auditor.hasCritical() ? 1 : 0,
  };

  // --- human report ---
  const report = renderReport(evidence);
  if (opts.json === "-") {
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    console.log(report);
    if (opts.json) {
      writeFileSync(opts.json, JSON.stringify(evidence, null, 2) + "\n", "utf8");
      console.error(`JSON evidence written to ${opts.json}`);
    }
  }
  process.exit(evidence.exit_code);
}

function renderReport(ev) {
  const s = ev.summary;
  const L = [];
  L.push(`SITEMAP & ROBOTS AUDIT — ${ev.target.origin}`);
  L.push(`Mode: ${ev.target.mode} | Reference date: ${ev.reference_date} | Auditor v${ev.version}`);
  L.push("");
  L.push(`SCORE: ${s.score}/100`);
  L.push(`Findings: ${s.critical_findings} critical, ${s.warning_findings} warning, ${s.info_findings} info`);
  L.push("");
  L.push("ROBOTS.TXT");
  L.push(`  Found: ${ev.robots.found ? "yes" : "NO"}${ev.robots.status ? ` (HTTP ${ev.robots.status})` : ""} — ${ev.robots.source}`);
  L.push(`  Groups: ${s.robots_group_count} | Allow/Disallow rules: ${s.robots_rule_count} | Sitemap: lines: ${s.robots_sitemap_line_count}`);
  for (const g of ev.robots.groups) {
    L.push(`    - ${g.user_agents.join(", ")}: ${g.rules.map((r) => `${r.type === "allow" ? "Allow" : "Disallow"}: ${r.pattern || "(empty)"}`).join("; ") || "(no rules)"}${g.crawl_delay !== null ? `; Crawl-delay: ${g.crawl_delay}` : ""}`);
  }
  for (const line of ev.robots.sitemap_lines) L.push(`    Sitemap: ${line}`);
  L.push("");
  L.push("SITEMAPS");
  for (const sm of ev.sitemaps) {
    if (!sm.fetched_ok) { L.push(`  - ${sm.source}: NOT LOADED${sm.status ? ` (HTTP ${sm.status})` : ""}${sm.declared ? " [declared]" : " [guessed]"}`); continue; }
    L.push(`  - ${sm.source}: root <${sm.root_element ?? "?"}> (${sm.root_type}), well-formed: ${sm.well_formed ? "yes" : "NO"}, entries: ${sm.entry_count}, headroom to 50,000 limit: ${Math.max(0, 50000 - sm.entry_count)}${sm.fetch_ms !== null && sm.fetch_ms !== undefined ? `, fetched in ${sm.fetch_ms} ms` : ""}`);
    for (const e of sm.xml_errors) L.push(`      XML error (line ${e.line}): ${e.message}`);
  }
  L.push(`  URL entries total: ${s.total_url_entries} | Unique URLs: ${s.unique_urls} | Duplicate extra occurrences: ${s.duplicate_extra_count}`);
  L.push("");
  L.push("CROSS-CHECKS (sitemap vs robots)");
  L.push(`  Blocked by robots for * : ${s.blocked_for_star_count}`);
  L.push(`  Blocked by robots for Googlebot: ${s.blocked_for_googlebot_count}`);
  L.push(`  Blocked for at least one of them (distinct URLs): ${s.blocked_any_count}`);
  L.push(`  Relative/invalid <loc>: ${s.relative_url_count} | Off-host <loc>: ${s.offhost_url_count} | Missing <loc>: ${s.missing_loc_count}`);
  L.push(`  Query-string URLs: ${s.query_string_url_count} | Non-HTTPS URLs: ${s.non_https_url_count}`);
  L.push(`  lastmod — future: ${s.future_lastmod_count}, stale (>2y): ${s.stale_lastmod_count}, invalid: ${s.invalid_lastmod_count}`);
  L.push(`  changefreq invalid: ${s.invalid_changefreq_count} | priority invalid: ${s.invalid_priority_count}`);
  L.push("");
  L.push("FINDINGS");
  const byClass = new Map();
  for (const f of ev.findings) {
    if (!byClass.has(f.class)) byClass.set(f.class, []);
    byClass.get(f.class).push(f);
  }
  const sevOrder = { critical: 0, warning: 1, info: 2 };
  const classes = [...byClass.keys()].sort((a, b) => sevOrder[SCORING[a].severity] - sevOrder[SCORING[b].severity]);
  if (classes.length === 0) L.push("  None. Clean audit.");
  for (const cls of classes) {
    const spec = SCORING[cls];
    const count = ev.counts_by_class[cls];
    L.push(`  [${spec.severity.toUpperCase()}] ${spec.label} — count ${count}`);
    const items = byClass.get(cls);
    for (const f of items.slice(0, MAX_EXAMPLES_IN_REPORT)) L.push(`      ${f.subject ? `${f.subject} — ` : ""}${f.message}`);
    if (count > Math.min(items.length, MAX_EXAMPLES_IN_REPORT)) L.push(`      … and ${count - Math.min(items.length, MAX_EXAMPLES_IN_REPORT)} more (full list in JSON evidence)`);
    if (FIX_HINTS[cls]) L.push(`      Fix: ${FIX_HINTS[cls]}`);
  }
  L.push("");
  L.push("SCORE BREAKDOWN (start 100, per-finding deductions capped per class)");
  if (ev.score.deductions.length === 0) L.push("  No deductions.");
  for (const d of ev.score.deductions) L.push(`  -${d.deducted}  ${d.label} (${d.count} × ${d.per_unit}, cap ${d.cap})`);
  L.push(`  Total deducted: ${ev.score.total_deducted} → Score ${s.score}/100`);
  if (ev.notes.length > 0) {
    L.push("");
    L.push("NOTES");
    for (const n of ev.notes) L.push(`  - ${n}`);
  }
  L.push("");
  L.push(ev.exit_code === 1
    ? "VERDICT: Critical findings present (exit 1). Fix the critical items first — they directly block or waste indexing."
    : "VERDICT: No critical findings (exit 0). Address warnings to tighten crawl efficiency.");
  return L.join("\n");
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(2); });
