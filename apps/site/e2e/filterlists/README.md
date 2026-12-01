# Ad-blocker filter lists (test fixtures)

Pinned snapshots of the filter lists that popular ad blockers ship with. `../demo-film-blockers.e2e.ts`
loads the demo page with these rules in a real blocker engine (`@ghostery/adblocker-playwright`) and
checks the film is still visible and its media isn't blocked. They are test data only: never served
by the site, never bundled. Gzipped to keep the repository small; the test reads them with `zlib`.

| File | List | Source | Snapshot |
| --- | --- | --- | --- |
| `easylist.txt.gz` | EasyList | npm `@eyeo/filterlists@1.0.107` (eyeo, the Adblock Plus maintainers), `filterlists/8C13E995-8F06-4927-BEA7-6C845FB7EEBF` | Version 202611160702 (16 Nov 2026 07:02 UTC) |
| `easyprivacy.txt.gz` | EasyPrivacy | same package, `filterlists/D72B6F06-52B2-4FED-96A2-1BF59CDD7AEC` | Version 202611160702 |
| `liste-fr.txt.gz` | Liste FR (French sites) | same package, `filterlists/8D421590-1A68-4B68-BE50-04E17C09460E` | Version 202611160702 |
| `ublock.txt.gz` | uBlock Origin's own lists: `filters.txt` with the files it includes (`filters-general.txt`, `filters-2020.txt` to `filters-2026.txt`), plus `privacy.txt`, `badware.txt` and `quick-fixes.txt`, concatenated in that order | github.com/uBlockOrigin/uAssets at commit `6cf86d97816fe470ff85f259c0d1e792296ba3ad` | 15 Nov 2026 23:10 UTC |

`@eyeo/filterlists@1.0.107` was published on 16 Nov 2026 (the npm tarball's SHA-256 is
`b963b7652915cf25a54072167fb7120b8fa12c969d3bbc672b70a4b03be0a0f5`). The package is 88 MB, so it is
not a dependency; only these four lists are kept.

Licences: EasyList, EasyPrivacy and Liste FR are dual-licensed GPL-3.0 or CC BY-SA 3.0 (by The
EasyList authors, https://easylist.to/); uBlock Origin's filters are GPL-3.0 (by Raymond Hill and the
uAssets contributors). They are redistributed here unchanged (only gzipped) under those terms.

To refresh: take lists at least 14 days old from the same sources, replace the files, update this
table, and run the test. A rule that starts hiding the film is a finding about our names (see the
naming rule in `apps/site/src/lib/fhFilm.ts`), not a reason to drop the rule.
