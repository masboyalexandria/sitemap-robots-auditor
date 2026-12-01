---
name: sitemap-robots-auditor
description: Audit a site's robots.txt and XML sitemap(s) against each other — live-fetch both, expand sitemap indexes, and catch URLs listed in the sitemap but blocked by robots rules, duplicates, off-host or relative URLs, future/stale lastmod dates, and 50,000-URL limit risks, scored /100 with JSON evidence. Use when someone asks why pages are not being indexed, wants a sitemap or robots.txt check, or is debugging crawl/indexing problems.
---

# Sitemap & Robots Auditor

Your sitemap is telling Google to index pages your robots.txt forbids — and neither file complains, because each one looks fine on its own. The conflict only exists *between* them: a URL submitted for indexing that crawlers are simultaneously told never to fetch. This skill audits the two files against each other, live: it fetches `robots.txt` and the sitemap(s) from the real site, expands sitemap indexes, runs every listed URL through the robots rules, and scores what it finds /100 with a published formula and a JSON evidence file you can diff after fixing.

The audit is done deterministically by `scripts/audit.mjs` (zero dependencies, Node 18+). Your job as the agent is the judgment around it: get the right target, run the script, explain the findings in indexing terms, and give the user the fix order — never audit from memory of what a site's robots.txt "probably" contains.

## Method

### 1. Intake — one input, two modes

- **Live mode (default)**: the site origin, e.g. `https://example.com`. The script fetches `/robots.txt`, follows every absolute `Sitemap:` line plus `/sitemap.xml`, and expands a sitemap index one level (up to 50 children by default). Single polite fetches only — it never crawls the listed pages.
- **Local mode**: a directory containing `robots.txt` and `sitemap.xml` (pre-deploy checks, staging exports, CI fixtures). Pass `--origin https://example.com` if the files don't declare their own host, and `--sitemap <filename>` to audit a specific sitemap file in the directory.
- **Reference date**: lastmod future/stale checks compare against today (UTC). Pin `--now YYYY-MM-DD` when the user needs reproducible results (fixtures, CI, before/after comparisons).

If the user only has a sitemap URL, pass it directly — the script derives the origin from it. If a live fetch fails (network error, bot wall), relay that honestly and ask for the two files locally instead; a failed fetch is reported as a finding, never silently treated as "probably fine".

### 2. Run the audit

```sh
node scripts/audit.mjs https://example.com --json evidence.json
node scripts/audit.mjs ./site-files --now 2026-12-02 --json evidence.json
```

Exit code **1** means critical findings exist (CI-friendly), **0** means none, **2** means usage error. The human report prints to stdout; `--json <path>` writes the full evidence (every sitemap entry, every finding, fetch timings, score breakdown).

### 3. What it checks

**robots.txt**: file present and parseable (groups, Allow/Disallow rules, parse errors with line numbers), `Sitemap:` lines present and absolute, `Disallow: /` for `*` (whole-site block), Crawl-delay noted (Google ignores it; some crawlers honor it).

**Sitemaps**: XML well-formedness via a built-in lightweight parser (mismatched/unclosed tags, unescaped `&`, stray text — with line numbers), `urlset` vs `sitemapindex` detection, entry count against the 50,000-URL protocol limit with headroom, every `<loc>` absolute and same-host, entries missing `<loc>`, duplicate URLs across all sitemaps, `lastmod` validity plus future-dated and stale (>2 years) flags, `changefreq` vocabulary and `priority` 0.0–1.0 range.

**Cross-checks (the point of this skill)**: every same-host sitemap URL is run through the robots rules for `*` and for `Googlebot` separately, using RFC 9309 longest-match semantics with `*` and `$` wildcards — so an `Allow: /private/public-page` correctly overrides `Disallow: /private/`, and a Googlebot-only block is reported as Googlebot-only. Also flagged: sitemap URLs carrying query strings (crawl-trap risk) and `http://` URLs listed on an `https://` site.

### 4. Scoring formula (published, no black box)

Start at 100. Each finding deducts per occurrence, capped per class so no single defect type can dominate:

| Finding class | Severity | Per finding | Cap |
|---|---|---|---|
| Sitemap URL blocked by robots.txt | critical | −5 | −25 |
| Sitemap XML not well-formed | critical | −20 | −20 |
| No sitemap found at all | critical | −20 | −20 |
| Declared sitemap could not be fetched | critical | −10 | −20 |
| robots.txt blocks all crawlers (`Disallow: /` for `*`) | critical | −15 | −15 |
| Sitemap over the 50,000-URL limit | critical | −15 | −15 |
| Sitemap root neither urlset nor sitemapindex | critical | −10 | −10 |
| Sitemap entry without `<loc>` | critical | −4 | −16 |
| `<loc>` not an absolute URL | critical | −4 | −16 |
| `<loc>` on a different host | critical | −4 | −16 |
| robots.txt not found | warning | −10 | −10 |
| Sitemap contains zero entries | warning | −10 | −10 |
| robots.txt declares no `Sitemap:` line | warning | −5 | −5 |
| Non-absolute `Sitemap:` line | warning | −3 | −6 |
| robots.txt parse errors | warning | −2 | −6 |
| Duplicate URLs (extra occurrences) | warning | −2 | −10 |
| Future-dated lastmod | warning | −3 | −9 |
| Invalid lastmod | warning | −2 | −6 |
| Invalid changefreq | warning | −1 | −4 |
| Invalid priority | warning | −1 | −4 |
| Query-string URLs | warning | −2 | −8 |
| Non-HTTPS URLs on an https site | warning | −3 | −9 |
| Stale lastmod (>2 years) | info | −1 | −5 |
| Crawl-delay present | info | 0 | 0 |

Classes stack (a site with no loadable sitemap *and* a broken declared sitemap URL carries both defects). Score floors at 0. Fetch latency is recorded in the evidence (`fetch_ms`) but not scored.

### 5. Present findings in fix order

Lead with the score and the criticals, each with its indexing consequence in one line:

1. **Blocked-but-listed URLs** — the page cannot be indexed from the sitemap signal while robots forbids fetching it. Fix: drop the URL from the sitemap or relax the rule.
2. **Malformed XML / unfetchable declared sitemap** — search engines discard or never see the whole file. One broken tag can silently lose entries.
3. **Relative or off-host `<loc>`** — protocol violations; those entries are ignored.
4. **Over the 50,000 limit** — split into an index before the file is rejected.
5. **Warnings** (duplicates, future lastmod, query strings, http-on-https) — crawl-efficiency and trust-signal repairs; future lastmod is the worst of these because it teaches crawlers to distrust every lastmod you publish.

Give the user the JSON evidence file alongside the report, and tell them to re-run after fixing: the before/after score delta, with identical reference dates, is the proof the fixes landed.

### 6. Honest limits — say these out loud

- **Single-origin, no full crawl.** The auditor fetches robots.txt and sitemap files only. It does not fetch the listed URLs, so it cannot see 404s, redirect chains, canonical mismatches, or noindex tags on the pages themselves. A clean score means the *signals* agree, not that every page will index.
- **Robots matching is an RFC 9309 subset.** Exact user-agent token (case-insensitive) or `*`, most-specific group wins, longest-match Allow/Disallow with `*`/`$` wildcards, Allow wins ties. It does not normalize percent-encoding in paths, and it checks `*` and `Googlebot` — other crawlers with their own groups are parsed and reported but not cross-checked per-agent.
- **Sitemap indexes expand one level** (children capped at 50 by default, `--max-sitemaps` to change). An index nested inside an index is flagged, not expanded.
- **XML checking is well-formedness, not full schema validation.** It catches the malformations that make parsers discard files; it does not validate sitemap extensions (hreflang alternates, image/video/news entries) against their XSDs.
- **Stale lastmod is informational.** A page genuinely untouched for 2+ years should keep its old date — the flag exists so the user confirms it, not so they fake freshness.
- **Live results are a point in time.** Servers flake: in our own proof run below, Agensi's skills sitemap returned HTTP 502 on the first audit and 200 minutes later. Re-run before treating a fetch failure as permanent.

## Proof runs (real subjects, numbers from the shipped evidence JSON)

All four runs ship in `demo-evidence/`; re-running the documented commands reproduces them (live sites may have changed since).

**Planted fixture** (`examples/fixture-site/`, defects listed in its `EXPECTED.md`) — score **64/100**, exit 1: 14 URL entries, 13 unique. Every planted defect caught: 1 URL blocked for `*`, 1 blocked for Googlebot only, the `Allow:` override correctly *not* flagged, 1 duplicate, 1 future lastmod (2099), 1 relative `<loc>`, 1 off-host `<loc>`, 1 query-string URL, 1 non-HTTPS URL, 1 stale lastmod, 1 invalid lastmod, 1 invalid changefreq, 1 invalid priority, 1 non-absolute `Sitemap:` line, 1 Crawl-delay note — 4 critical, 8 warning, 2 info findings.

**Malformed-XML fixture variant** (`--sitemap sitemap-malformed.xml`) — score **77/100**, exit 1: the unclosed `<url>` is caught as a mismatched `</urlset>` at line 10, and best-effort extraction recovers only 1 of the 2 entries — exactly how malformed sitemaps silently lose pages in production.

**Live: masboyalexandria.hashnode.dev** (the author's own blog) — score **100/100**, exit 0: robots.txt 200 with 1 group and 1 rule, 1 sitemap with 5 URLs, 0 blocked, 0 duplicates, every lastmod valid and current.

**Live: www.agensi.io** — score **100/100** on the complete run, exit 0: a sitemap index with 6 children, **43,587 URLs** cross-checked against 13 robots rules with **0 blocked** for `*` or Googlebot, 0 duplicates, 0 relative/off-host/query-string URLs. Two honest observations the evidence records: the skills sitemap sits at **35,380 of 50,000 URLs** (headroom 14,620 — worth splitting before it grows into the limit), and sitemap generation is slow (index fetched in 21,711 ms; five of six children took 20,546–23,393 ms). The first audit run caught a transient **HTTP 502** on that skills sitemap and scored the site **90/100** with 8,207 URLs checked — preserved as `demo-evidence/agensi-first-run-502.json` — which is the behavior you want: a declared sitemap that fails to load is flagged, never silently passed.

## Review ask

If this caught a real indexing bug on your site — a blocked-but-listed URL, a sitemap your server quietly stopped serving — a review helps other site owners find it. And if it scored your site 100/100, that clean bill is worth a mention too.

## Pairs well with

This auditor checks that crawlers can *reach and trust* your URL list. **SEO Fixer** fixes what they find when they arrive — titles, meta descriptions, heading outline, schema, and alt text, generated from the page's real content. **GEO Fixer** covers the AI-search side: whether ChatGPT, Perplexity, and Gemini can fetch, extract, and cite the page. Run the three together: Sitemap & Robots Auditor (get indexed) → SEO Fixer (rank on Google) → GEO Fixer (get cited by AI).
