# tally

a `get.<yourdomain>` install short-link with a stats page, for cloudflare workers + d1.

what you get:

- `curl -fsSL https://get.yourdomain.dev | sh` redirects to your real install script
- every GET is counted by client type (curl, wget, powershell, browser, bot), country and path
- `/stats` is a small html page (30-day utc chart, install totals, breakdown) and `/stats.json` is the same numbers as json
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

3. create the tables:

   ```
   npx wrangler d1 execute <name>-stats --remote --file schema.sql
   ```

   an existing v1 database runs `migrate-v2.sql` once, then `migrate-v3.sql`. a v2 database runs `migrate-v3.sql` only. v3 adds the install counter the milestone ping reads, and an index for the stats queries.

4. deploy:

   ```
   npx wrangler deploy
   ```

5. dns: add one proxied record for the subdomain, e.g. `AAAA get 100::` (proxied/orange cloud). the worker route picks it up from there.

then point your one-liner at `https://get.yourdomain.dev`.

to check it without adding an install, use your test tag (see `TEST_TAG` below). a `HEAD` check such as `curl -sI` redirects and is not counted:

```
curl -sI "https://get.yourdomain.dev/"
```

running tally for more than one domain? keep one config per domain as `wrangler.<name>.jsonc` (gitignored) and deploy with `npx wrangler deploy -c wrangler.<name>.jsonc`.

## stats

- `/stats` - html page
- `/stats.json` - json: installs, installs in the last 30 days, total hits, per-kind, top countries, and one row per utc day
- the headline count is installs: curl, wget, and powershell. browsers and bots stay in the breakdown and in `total`
- set `STATS_TOKEN` to require the token on `/stats` and `/stats.json`. send `Authorization: Bearer <token>`, or `?token=<value>`. without it those pages are public (the data is anonymous counts). put the token in a secret, not in `vars`:

  ```
  npx wrangler secret put STATS_TOKEN
  ```

- `/badge` - svg count for READMEs: `![installs](https://get.yourdomain/badge)`. counts install clients only by default (`?kind=all` for every hit), `?label=` and `?color=` for style, cached 5 minutes. if `STATS_TOKEN` is set the badge 404s: a private tally has no public billboard.
- set `TEST_TAG` to keep your own test hits out of the numbers: a GET with `?t=<tag>` is counted with a test flag and excluded from the stats unless you add `?all=1`. the redirect never carries the query string, so the tag never reaches your install script. store the tag as a secret. your test one-liner becomes `curl -fsSL "https://get.yourdomain/?t=thetag" | sh`

## pings (optional)

set `NOTIFY_URL` (any endpoint that takes a json POST) and tally can tell you when it counts. store the url as a secret when it is unguessable, such as an ntfy topic.

- **milestones:** with `NOTIFY_EVERY` set (say `100`), every 100th real install posts `{"type":"tally-milestone","project":"","count":100}`. the counter is updated in the same fire-and-forget block as the count, so it never slows an install, and only curl, wget, and powershell count.
- **daily digest:** add the cron trigger (`"triggers": { "crons": ["0 6 * * *"] }`) and once a day the worker posts `{"type":"tally-daily","date":"...","projects":[{"project":"","installs":3}]}` with yesterday's real installs per project. the day is utc. an empty day posts nothing.

## notes

- one worker tracks one target by default. for more projects on the same worker and d1, set `PROJECTS` to a json map of path prefix -> target: `get.yourdomain/otherproj` redirects there, counts under `otherproj`, and gets its own `/otherproj/stats` and `/otherproj/badge`. the bare path stays the root project, so the main one-liner never grows a path. the prefixes `stats`, `stats.json`, and `badge` are refused: those routes are reserved. a `PROJECTS` value that is set and unreadable returns 500, so a bad config does not send installs to the root script.
- the count is written after the redirect is sent, and any failure to write (d1 down included) never blocks an install. the failure is logged.
- only GET requests are counted. other methods still redirect.
- `/favicon.ico` and `/robots.txt` are answered by the worker and are not counted. a browser opening `/stats` asks for the favicon on its own.
- kinds: `curl`, `wget`, `powershell`, `browser`, `bot` (crawlers, scanners, language http libs), `other`, `none` (empty user agent).

## develop

```
node --disable-warning=ExperimentalWarning test.mjs
node badge.test.mjs
```

runs the real worker against sqlite: redirect, counting, classification, stats aggregation, the token gate, the counter, and the failed-write path.
