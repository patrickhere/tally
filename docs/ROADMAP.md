# tally roadmap

status: steps 0 through 6 are all shipped on `main` and tested. what remains
is the first live deploy and the burner/homebeat adoption, then the v0.2.0 tag.

five features, planned to land in this order. each one is a commit on `main`
that leaves the worker tested and deployable, so any point can be the release.

## 0. ci (before the features)

a two-line github actions workflow: checkout, `node test.mjs`. public repos get
free runner minutes, so no billing repeat of the homebeat situation. keeps
`main` honest since the repo is public now.

done looks like: green check on every push.

## 1. country table (tiny, free data)

the worker already records `req.cf.country` but the stats page ignores it.

- both stats routes gain a top-10 countries table, `where country != ''`,
  group by country, count.
- html gets a second small table next to the kinds table; json gains
  `byCountry: [["US", 41], ...]`.
- no schema change, no config. one query, one render function.

done looks like: node harness feeds rows with countries, both routes return
them sorted and capped at 10.

## 2. schema v2: project + test columns

the foundation the two bigger features need, landed as one migration so it
only happens once.

- `gets` gains `project text not null default ''` and `test integer not null
  default 0`.
- `schema.sql` becomes the full v2 create for new deploys. a new
  `migrate-v2.sql` holds the two `alter table gets add column` lines for
  existing d1 databases (sqlite can't conditionally alter; the migration is
  run once by hand).
- the insert writes both new columns (root project = `''`, test = 0 unless
  marked, see 3).

done looks like: harness asserts the insert now binds 7 values, and stats
queries filter `where test = 0` by default.

## 3. self-filtering (mark your own test hits)

right now every hit counts, including ours. prometheus's three test rows are
in homebeat's numbers forever.

- marker: a `?t=<secret>` query param on the get url, compared to the env var
  `TEST_TAG`. match -> the row is written with `test = 1`. no match -> normal
  row, and the param is stripped before anything else sees it.
- the redirect still happens with the query string intact (the target script
  never needs it, but strip it anyway so installers don't print it).
- stats default to `test = 0` only; `?all=1` on the stats routes includes
  both.
- maintainer's test one-liner becomes:
  `curl -fsSL "https://get.yourdomain/?t=thetag" | sh`

done looks like: harness checks a marked hit writes test=1 and still gets the
302, unmarked writes test=0, stats exclude marked rows unless `all=1`.

## 4. count badge

the marketing feature. a shields-style svg for READMEs.

- route: `GET /badge` (and `/proj/badge` once multi-project lands). returns
  `image/svg+xml`, no script, cacheable: `cache-control: max-age=300`.
- default label "installs", default count = curl + wget hits only, so a
  browser visit doesn't inflate the number a README advertises.
  `?kind=all` opts into raw total. `?label=` and `?color=` for style.
- hand-rolled svg, no deps: two rects, two text nodes, char-width estimate
  for the count box.
- the badge is a read route, never counted itself.
- if `STATS_TOKEN` is set, the badge 404s like the other stats routes. a
  private counter can't have a public billboard.

done looks like: harness checks the svg parses as xml, shows the right
number, obeys `?kind=all`, and is 404 under a token. checked in a real
browser by eye.

## 5. multi-project mode

one worker + one d1 serving many projects, so the second project is a config
line instead of a second deploy.

- config: `TARGET` keeps meaning "the root project" (the bare-domain
  one-liner never grows a path). a new vars entry `PROJECTS` maps path
  prefixes to targets:
  `"PROJECTS": { "burner": "https://...", "homebeat": "https://..." }`
- routing: `/<proj>` redirects to that target and counts with
  `project = <proj>`; `/<proj>/stats`, `/<proj>/stats.json`, `/<proj>/badge`
  are that project's stats. root keeps `/stats` etc.
- collision rule: a project prefix wins over nothing else - prefixes are
  reserved words and `/stats` stays the root's. a config naming a project
  `stats` is rejected at deploy time by a comment in the example config and
  a clear worker error.
- v1 configs (root only) keep working unchanged.
- this is also the natural moment to adopt the burner + homebeat workers:
  deploy tally once, point the two routes at it, run `migrate-v2.sql` on
  their existing d1 rows (which keep `project = ''`), and retire the two
  hand-rolled workers. old counts survive.

done looks like: harness with a two-project config: each prefix redirects
and counts under its project, per-project stats return only their rows, root
unchanged, and a `stats` prefix is refused.

## 6. milestone pings

two levels, cheapest first.

- **daily digest (cron):** a wrangler cron trigger runs once a day, queries
  yesterday's curl/wget total per project, and posts it to `NOTIFY_URL` (an
  ntfy publish url or any webhook that takes a json POST). one query per
  day, zero per-hit cost. `NOTIFY_URL` unset -> the cron does nothing, so
  it stays opt-in.
- **every-Nth (per-hit):** in the same fire-and-forget block as the count
  write, after a successful insert, read the project's curl/wget total; if
  it divides evenly by `NOTIFY_EVERY` (100 default), post "install #N".
  costs one extra d1 read per install hit, never blocks the redirect (same
  wrapping as the write). only worth it once the digest proves people want
  the pings at all.

done looks like: harness fakes a d1 count at 99/100/101 and asserts the
webhook fires only on 100; the cron path is checked by calling the
`scheduled` handler directly with a fake d1.

## release

after 5 (multi-project) lands and the burner/homebeat adoption is proven on
one of them, tag `v0.2.0` and update the README's deploy section with the
new vars. 6 can land after the tag; it's additive.

## after the first pass

shipped on top of the list above:

- `PROJECTS` accepts the json object wrangler binds, and a bad value returns 500
  instead of sending every project to the root target. `badge` and `stats.json`
  are reserved prefixes.
- powershell and bare `curl` / `wget` count as installs. only GET is counted.
  the stats headline and the badge use that install count, and the chart fills
  all 30 utc days.
- milestone pings increment a `counters` row and read the new total from that
  write. existing databases run `migrate-v3.sql`.
- a private tally's badge 404s. stats accept `Authorization: Bearer` or `?token=`.
  the redirect is `cache-control: no-store`.
- the node harness runs the worker against sqlite, so the stats queries execute.
