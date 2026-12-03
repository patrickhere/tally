# tally

a `get.<yourdomain>` install short-link with a stats page, for cloudflare workers + d1.

what you get:

- `curl -fsSL https://get.yourdomain.dev | sh` redirects to your real install script
- every hit is counted by client type (curl, wget, browser, bot), country and path
- `/stats` is a small html page (30-day chart, totals, breakdown) and `/stats.json` is the same numbers as json
- no ip addresses are kept

it exists because the same 30-line worker was written twice, for [burner](https://github.com/patrickhere/burner) and [homebeat](https://github.com/patrickhere/homebeat), and reading the numbers meant a manual d1 query.

## setup

you need a cloudflare account with a zone (domain) on it, and node.

1. copy the config:

   ```
   cp wrangler.jsonc.example wrangler.jsonc
   ```

   edit it: worker name, route (`get.yourdomain/*`), zone name, and `TARGET`, the absolute url of your install script.

2. create the database:

   ```
   npx wrangler d1 create <name>-stats
   ```

   put the printed database_id into wrangler.jsonc.

3. create the table:

   ```
   npx wrangler d1 execute <name>-stats --remote --file schema.sql
   ```

4. deploy:

   ```
   npx wrangler deploy
   ```

5. dns: add one proxied record for the subdomain, e.g. `AAAA get 100::` (proxied/orange cloud). the worker route picks it up from there.

then point your one-liner at `https://get.yourdomain.dev`.

to check it, use your test tag (see `TEST_TAG` below), or the check itself counts as an install:

```
curl -sI "https://get.yourdomain.dev/?t=thetag"
```

running tally for more than one domain? keep one config per domain as `wrangler.<name>.jsonc` (gitignored) and deploy with `npx wrangler deploy -c wrangler.<name>.jsonc`.

## stats

- `/stats` - html page
- `/stats.json` - json: total, last 30 days, per-kind, top countries, per-day
- set `STATS_TOKEN` in the vars to require `?token=<value>` on both. without it they're public (the data is anonymous counts).
- `/badge` - svg count for READMEs: `![installs](https://get.yourdomain/badge)`. counts curl and wget hits only by default (`?kind=all` for every hit), `?label=` and `?color=` for style, cached 5 minutes. 404s if `STATS_TOKEN` is set: a private tally has no public billboard.
- set `TEST_TAG` to keep your own test hits out of the numbers: a request with `?t=<tag>` is counted with a test flag and excluded from the stats unless you add `?all=1`. the redirect never carries the query string, so the tag never reaches your install script. your test one-liner becomes `curl -fsSL "https://get.yourdomain/?t=thetag" | sh`

## pings (optional)

set `NOTIFY_URL` (any endpoint that takes a json POST) and tally can tell you when it counts:

- **milestones:** with `NOTIFY_EVERY` set (say `100`), every 100th real install posts `{"type":"tally-milestone","project":"","count":100}`. the read happens in the same fire-and-forget block as the count, so it never slows an install, and only curl/wget hits count.
- **daily digest:** add the cron trigger (`"triggers": { "crons": ["0 6 * * *"] }`) and once a day the worker posts `{"type":"tally-daily","date":"...","projects":[{"project":"","installs":3}]}` with yesterday's real installs per project. an empty day posts nothing.

## notes

- one worker tracks one target by default. for more projects on the same worker and d1, set `PROJECTS` to a json map of path prefix -> target: `get.yourdomain/otherproj` redirects there, counts under `otherproj`, and gets its own `/otherproj/stats` and `/otherproj/badge`. the bare path stays the root project, so the main one-liner never grows a path. a prefix named `stats` is refused: the route is reserved.
- the count is written after the redirect is sent, and any failure to write (d1 down included) never blocks an install.
- kinds: `curl`, `wget`, `browser`, `bot` (crawlers, scanners, language http libs), `other`, `none` (empty user agent).

## develop

```
node test.mjs
```

runs the real worker against a fake d1: redirect, counting, classification, stats aggregation, the token gate, and the failed-write path.
