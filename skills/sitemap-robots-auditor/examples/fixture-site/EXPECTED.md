# Fixture site — planted defects (the auditor must catch every one)

Run the main fixture audit with a pinned reference date so the lastmod
counts are deterministic on any day:

```sh
node scripts/audit.mjs examples/fixture-site --now 2026-12-02 --json demo-evidence/fixture.json
```

## `sitemap.xml` + `robots.txt` — expected results

| # | Planted defect | Where | Expected count |
|---|---|---|---|
| 1 | URL blocked by `Disallow: /private/` for `*` | `https://example.test/private/secret-page` | blocked_for_star = 1 |
| 2 | URL blocked for Googlebot only (`Disallow: /google-only-blocked/`) | `https://example.test/google-only-blocked/page` | blocked_for_googlebot = 1 |
| 3 | Longest-match Allow override must NOT be flagged blocked | `https://example.test/private/public-page` (`Allow: /private/public-page` beats `Disallow: /private/`) | not in blocked list |
| 4 | Duplicate URL | `https://example.test/about` appears twice | duplicate_extra = 1 |
| 5 | Future lastmod | `2099-01-01` on `/future-page` | future_lastmod = 1 |
| 6 | Relative `<loc>` | `/relative-page` | relative_url = 1 |
| 7 | Off-host `<loc>` | `https://other.example.net/off-host` | offhost_url = 1 |
| 8 | Query-string URL | `/search?q=shoes` | query_string_url = 1 |
| 9 | Non-HTTPS URL on an https site | `http://example.test/old-http-page` | non_https_url = 1 |
| 10 | Stale lastmod (>2 years before 2026-12-02) | `2020-01-15` on `/stale-page` | stale_lastmod = 1 |
| 11 | Invalid lastmod | `not-a-date` on `/bad-meta` | invalid_lastmod = 1 |
| 12 | Invalid changefreq | `sometimes` on `/bad-meta` | invalid_changefreq = 1 |
| 13 | Invalid priority | `1.7` on `/bad-meta` | invalid_priority = 1 |
| 14 | Non-absolute `Sitemap:` line | `Sitemap: /relative-sitemap.xml` | sitemap_line_not_absolute = 1 |
| 15 | Crawl-delay present (info note, Google ignores it) | `Crawl-delay: 10` in the `*` group | crawl_delay_note = 1 |

Totals: 14 URL entries, 13 unique URLs, blocked_any = 2 (defects 1+2),
2 robots groups, 4 Allow/Disallow rules, 2 Sitemap: lines.

Expected score: **64/100**, exit code 1 (critical findings present).
Deductions: blocked 2×5=10, relative 4, off-host 4, sitemap-line 3,
duplicate 2, future-lastmod 3, invalid-lastmod 2, stale 1, changefreq 1,
priority 1, query-string 2, non-HTTPS 3 → 36 deducted.

## `sitemap-malformed.xml` — expected results

```sh
node scripts/audit.mjs examples/fixture-site --sitemap sitemap-malformed.xml --now 2026-12-02 --json demo-evidence/fixture-malformed.json
```

The second `<url>` is never closed, so `</urlset>` mismatches.
Expected: well_formed = false, malformed_sitemap_count = 1,
score **77/100** (−20 malformed, −3 non-absolute Sitemap: line), exit code 1.
Best-effort extraction recovers only 1 of the 2 `<loc>` entries — the
unclosed `<url>` block is unrecoverable, which is exactly how a malformed
sitemap silently loses pages in production.
