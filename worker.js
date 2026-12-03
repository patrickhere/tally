// tally: a get.<yourdomain> install short-link with a stats page.
// every request is redirected (302) to your install script and counted by
// client type. no ip addresses are kept: only the time, the client type,
// the country, the first word of the user agent, and the path.
//
// routes (each also exists under /<proj> for a PROJECTS entry):
//   /*          -> 302 to TARGET, counted
//   /stats      -> html stats page
//   /stats.json -> the same numbers as json
//   /badge      -> svg count for READMEs
//
// env:
//   TARGET      (required) absolute url of your install script
//   TITLE       (optional) name shown on the stats page
//   STATS_TOKEN (optional) if set, the stats and badge routes need ?token=<value>
//   TEST_TAG    (optional) if set, a ?t=<value> hit counts as your own test and
//               stays out of the stats unless they carry ?all=1
//   PROJECTS    (optional) json map of path prefix -> target, more projects
//               on this same worker and d1. the bare path stays the root
//   NOTIFY_URL  (optional) with NOTIFY_EVERY, a json POST on every Nth real
//               install; the cron trigger posts a daily digest to it

import { badgeSvg } from "./badge.js";

export function kind(ua) {
  const u = ua.toLowerCase();
  if (!u) return "none";
  if (u.startsWith("curl/")) return "curl";
  if (u.startsWith("wget/")) return "wget";
  if (/bot|crawl|spider|preview|scan|python|go-http|httpx|okhttp|java\/|libwww|headless/.test(u)) return "bot";
  if (u.startsWith("mozilla/")) return "browser";
  return "other";
}

const KINDS = ["curl", "wget", "browser", "bot", "other", "none"];

function projectsOf(env) {
  if (!env.PROJECTS) return {};
  try {
    return JSON.parse(env.PROJECTS);
  } catch {
    return {};
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const projects = projectsOf(env);
    // /stats is a route, so a project can't be called that
    if ("stats" in projects) {
      return new Response("project name 'stats' is reserved\n", { status: 500, headers: { "content-type": "text/plain" } });
    }

    // a path like /<proj>[/stats|/stats.json|/badge] belongs to that project.
    // anything else (including /) is the root project
    const segs = url.pathname.split("/").filter(Boolean);
    const prefix = segs[0] in projects ? segs[0] : "";
    const subPath = segs.slice(prefix ? 1 : 0).join("/");

    if (subPath === "badge" || subPath === "stats" || subPath === "stats.json") {
      // a read route, never counted. a private tally (STATS_TOKEN set)
      // has no public billboard, so it 404s like the other stats routes
      if (env.STATS_TOKEN && url.searchParams.get("token") !== env.STATS_TOKEN) {
        return new Response("not found\n", { status: 404, headers: { "content-type": "text/plain" } });
      }
      if (subPath === "badge") return badge(env, url, prefix);
      return stats(req, env, subPath === "stats.json", url.searchParams.get("all") === "1", prefix);
    }

    const ua = req.headers.get("user-agent") || "";
    // a ?t=<TEST_TAG> hit is the maintainer testing their own one-liner.
    // the redirect never carries the query string, so the tag stays private
    // and the install script never sees it
    const marked = env.TEST_TAG ? url.searchParams.get("t") === env.TEST_TAG : false;
    const target = prefix ? projects[prefix] : env.TARGET;
    if (!target) {
      return new Response("no TARGET configured\n", { status: 500, headers: { "content-type": "text/plain" } });
    }
    // written after the redirect is on its way, and a count that fails
    // (even synchronously, d1 unreachable) never stops an install
    ctx.waitUntil(
      (async () => {
        await env.DB.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, ?, ?, ?, ?, ?, ?)")
          .bind(new Date().toISOString(), kind(ua), req.cf?.country || "", ua.split(" ")[0].slice(0, 40), url.pathname.slice(0, 40), prefix, marked ? 1 : 0)
          .run();
        // every-Nth-install ping. costs one extra read per hit, still never
        // blocks the redirect, and only real installs (curl/wget) count
        if (env.NOTIFY_URL && env.NOTIFY_EVERY) {
          const every = parseInt(env.NOTIFY_EVERY, 10);
          if (every > 0) {
            const row = await env.DB.prepare(
              "select count(*) n from gets where test = 0 and project = ? and kind in ('curl', 'wget')",
            )
              .bind(prefix)
              .first();
            if (row?.n > 0 && row.n % every === 0) {
              await fetch(env.NOTIFY_URL, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ type: "tally-milestone", project: prefix, count: row.n }),
              });
            }
          }
        }
      })().catch(() => {}),
    );
    return Response.redirect(target, 302);
  },

  // daily digest: yesterday's real installs per project, posted once a day.
  // does nothing unless NOTIFY_URL is set. add the cron in wrangler.jsonc:
  // "triggers": { "crons": ["0 6 * * *"] }
  async scheduled(_event, env, _ctx) {
    if (!env.NOTIFY_URL) return;
    const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rows = await env.DB.prepare(
      "select project, count(*) n from gets where test = 0 and kind in ('curl', 'wget') and date(at) = date('now', '-1 day') group by project",
    ).all();
    if (!rows.results?.length) return;
    await fetch(env.NOTIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "tally-daily",
        date: day,
        projects: rows.results.map((r) => ({ project: r.project || "", installs: r.n })),
      }),
    });
  },
};

async function badge(env, url, project) {
  // "installs" means curl and wget. browsers and bots looking at the badge
  // or the page don't inflate the number a README advertises
  const installsOnly = url.searchParams.get("kind") !== "all";
  const includeTests = url.searchParams.get("all") === "1";
  const real = includeTests ? "" : "test = 0 and ";
  let sql;
  if (installsOnly) {
    sql = `select count(*) n from gets where ${real}project = ? and kind in ('curl', 'wget')`;
  } else {
    sql = `select count(*) n from gets where ${real}project = ?`;
  }
  const row = await env.DB.prepare(sql).bind(project).first();
  return new Response(
    badgeSvg(url.searchParams.get("label") || "installs", row?.n ?? 0, url.searchParams.get("color")),
    {
      headers: {
        "content-type": "image/svg+xml",
        "cache-control": "max-age=300",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

async function stats(req, env, asJson, all, project) {
  // test hits (ours) are excluded unless ?all=1 says otherwise,
  // and every number is scoped to one project ("" is the root)
  const onlyReal = all ? "" : "test = 0 and ";
  const daily = await env.DB.prepare(
    `select date(at) d, kind, count(*) n from gets where ${onlyReal}project = ? and at >= date('now', '-29 days') group by d, kind order by d`,
  )
    .bind(project)
    .all();
  const countries = await env.DB.prepare(
    `select country, count(*) n from gets where ${onlyReal}project = ? and at >= date('now', '-29 days') and country != '' group by country order by n desc limit 10`,
  )
    .bind(project)
    .all();
  const total = await env.DB.prepare(`select count(*) n from gets where ${onlyReal}project = ?`)
    .bind(project)
    .first();
  const title = (project ? project : env.TITLE) || new URL(req.url).hostname;

  const rows = daily.results || [];
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.d)) byDay.set(r.d, { d: r.d, total: 0, kinds: {} });
    const day = byDay.get(r.d);
    day.total += r.n;
    day.kinds[r.kind] = r.n;
  }
  const days = [...byDay.values()];
  const total30 = days.reduce((s, d) => s + d.total, 0);
  const byKind = Object.fromEntries(
    KINDS.map((k) => [k, days.reduce((s, d) => s + (d.kinds[k] || 0), 0)]),
  );
  const byCountry = (countries.results || []).map((r) => [r.country, r.n]);

  if (asJson) {
    return Response.json({ title, total: total.n, last30: total30, byKind, byCountry, days });
  }
  return new Response(page(title, total.n, total30, byKind, byCountry, days), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function page(title, total, total30, byKind, byCountry, days) {
  const max = Math.max(1, ...days.map((d) => d.total));
  const bars = days
    .map((d) => {
      const h = Math.round((d.total / max) * 100);
      return `<div class="bar" style="--h:${h}%" title="${esc(d.d)}: ${d.total}"><span>${d.total || ""}</span><small>${esc(d.d.slice(5))}</small></div>`;
    })
    .join("");
  const kinds = KINDS.filter((k) => byKind[k] > 0)
    .map((k) => `<tr><td>${k}</td><td class="n">${byKind[k]}</td></tr>`)
    .join("");
  const countryRows = byCountry
    .map(([c, n]) => `<tr><td>${esc(c)}</td><td class="n">${n}</td></tr>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} installs</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 ui-monospace, Menlo, monospace; margin: 2rem auto; max-width: 42rem; padding: 0 1rem; }
  h1 { font-size: 1.1rem; }
  h2 { font-size: 0.9rem; margin-bottom: 0; }
  .tables { display: flex; gap: 3rem; flex-wrap: wrap; }
  .chart { display: flex; align-items: flex-end; gap: 2px; height: 8rem; margin: 1.5rem 0; }
  .bar { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; height: 100%; }
  .bar::before { content: ""; width: 100%; height: var(--h); background: #365a40; border-radius: 2px 2px 0 0; }
  .bar span { font-size: 0.6rem; }
  .bar small { font-size: 0.55rem; opacity: 0.6; transform: rotate(-60deg); white-space: nowrap; height: 1.1rem; }
  table { border-collapse: collapse; margin-top: 1rem; }
  td { padding: 0.15rem 1.5rem 0.15rem 0; }
  .n { text-align: right; }
  p { opacity: 0.7; }
</style>
</head>
<body>
<h1>${esc(title)} installs</h1>
<p>${total} total, ${total30} in the last 30 days. counted at the redirect, no ip addresses kept.</p>
<div class="chart">${bars}</div>
<div class="tables">
<div><h2>by client</h2><table>${kinds}</table></div>
${countryRows ? `<div><h2>top countries</h2><table>${countryRows}</table></div>` : ""}
</div>
</body>
</html>`;
}
