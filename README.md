# sitemap-robots-auditor

![logo](logo.png)

## Install

```sh
gh skill install masboyalexandria/sitemap-robots-auditor
npx skills add masboyalexandria/sitemap-robots-auditor
```

Or copy `skills/sitemap-robots-auditor/` into your agent's skills folder.

## Real proof (real subjects, measured)

Your sitemap is telling Google to index pages your robots.txt forbids — and neither file complains, because each looks fine alone. Sitemap & Robots Auditor fetches both from your live site, expands your sitemap index, and runs every listed URL through your robots rules (RFC 9309 longest-match, checked separately for `*` and Googlebot). Blocked-but-listed URLs, duplicates, relative or off-host `<loc>` entries, future-dated `lastmod` values, query-string crawl traps, malformed XML, and 50,000-URL limit headroom — scored /100 with a published per-class deduction table, a human report with fix hints, JSON evidence, and a CI-friendly exit code (1 on critical findings).

Real runs shipped with the skill:

- **Planted fixture site — 64/100.** 14 URL entries with 15 planted checks: 1 URL blocked for `*`, 1 blocked for Googlebot only, an `Allow:` override correctly *not* flagged, 1 duplicate, 1 future lastmod, 1 relative and 1 off-host `<loc>`, 1 query-string and 1 non-HTTPS URL, stale/invalid lastmod, invalid changefreq/priority, a non-absolute `Sitemap:` line. Every one caught.
- **Malformed-XML variant — 77/100.** An unclosed `<url>` tag is caught with its line number, and only 1 of 2 entries survives extraction — the silent page loss malformed sitemaps cause in production.
- **masboyalexandria.hashnode.dev (live) — 100/100.** 5 URLs, 0 blocked, 0 duplicates, all lastmod valid.
- **www.agensi.io (live) — 100/100 on the complete run.** 43,587 URLs across a 6-child sitemap index cross-checked against 13 robots rules: 0 blocked, 0 duplicates. The skills sitemap sits at 35,380 of the 50,000-URL limit (headroom 14,620). The first run caught a transient HTTP 502 on that declared sitemap and scored 90/100 — a broken declared sitemap is flagged, never silently passed.

Local mode audits a directory of files for pre-deploy/CI checks, `--now` pins the reference date for reproducible runs, and gzipped sitemaps are handled automatically. Honest limits: single-origin, no page crawling (page-level 404s/canonicals/noindex are out of scope), RFC 9309 subset matching, one-level index expansion, well-formedness rather than full XSD validation.

## Get it on Agensi

**→ [Mas Boy's creator profile on Agensi](https://www.agensi.io/r/MASBOY?to=/creators/masboyalexandria)** — this skill is free; the direct listing link replaces this line the moment it goes live.

## Pair it with

Pairs with **SEO Fixer** (fix what crawlers find when they arrive: titles, meta descriptions, heading outline, schema, alt text — generated from the page's real content) and **GEO Fixer** (make the page fetchable, extractable, and citable by ChatGPT, Perplexity, and Gemini). Run the trio in order: Sitemap & Robots Auditor (get indexed) → SEO Fixer (rank on Google) → GEO Fixer (get cited by AI).

---

Disclosure: links to Agensi on this page are affiliate links — if you sign up through them, Mas Boy may earn a commission at no extra cost to you.
