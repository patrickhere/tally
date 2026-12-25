// tally: a get.<yourdomain> install short-link with a stats page.
// a GET is redirected (302) to your install script and counted by
// client type. no ip addresses are kept: only the time, the client type,
// the country, the first word of the user agent, and the path.
//
// routes (each also exists under /<proj> for a PROJECTS entry):
//   /*          -> 302 to TARGET. a GET is counted
//   /stats      -> html stats page
//   /stats.json -> the same numbers as json
//   /badge      -> svg install count for READMEs
//
// env:
//   TARGET      (required) absolute url of your install script
//   TITLE       (optional) name shown on the stats page
//   STATS_TOKEN (optional) if set, /stats and /stats.json need the token,
//               and /badge 404s. pass it as Authorization: Bearer <token>
//               or ?token=<value>
//   TEST_TAG    (optional) if set, a ?t=<value> hit counts as your own test and
//               stays out of the stats unless they carry ?all=1
//   PROJECTS    (optional) json object, or a json string, mapping path prefix
//               -> target. more projects on this same worker and d1. the bare
//               path stays the root
//   NOTIFY_URL  (optional) with NOTIFY_EVERY, a json POST on every Nth real
//               install; the cron trigger posts a daily digest to it
//   NOTIFY_EVERY (optional) milestone interval, with NOTIFY_URL

import { badgeSvg } from "./badge.js";

export function kind(ua) {
  const u = ua.toLowerCase();
  if (!u) return "none";
  if (u === "curl" || u.startsWith("curl/") || u.startsWith("curl ")) return "curl";
  if (u === "wget" || u.startsWith("wget/") || u.startsWith("wget ")) return "wget";
  // windows powershell sends a mozilla user agent, so this has to win
  // before the browser rule or those installs are counted as browsers
  if (u.includes("powershell")) return "powershell";
  if (/bot|crawl|spider|preview|scan|python|go-http|httpx|okhttp|java\/|libwww|headless/.test(u)) return "bot";
  if (u.startsWith("mozilla/")) return "browser";
  return "other";
}

const KINDS = ["curl", "wget", "powershell", "browser", "bot", "other", "none"];
const INSTALL_KINDS = new Set(["curl", "wget", "powershell"]);
const INSTALL_SQL = "kind in ('curl', 'wget', 'powershell')";
const RESERVED = new Set(["stats", "stats.json", "badge"]);

function projectsOf(env) {
  if (env.PROJECTS == null || env.PROJECTS === "") return { projects: {} };
  let raw = env.PROJECTS;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { error: "PROJECTS is not valid json\n" };
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "PROJECTS must be a json object of path prefix to target url\n" };
  }
  for (const [name, target] of Object.entries(raw)) {
    if (RESERVED.has(name)) return { error: `project name '${name}' is reserved\n` };
    if (typeof target !== "string" || !target) {
      return { error: `project '${name}' needs a target url\n` };
    }
  }
  return { projects: raw };
}

function text(body, status) {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

async function secretsEqual(provided, expected) {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
  }
  // node, used by the test harness, has no timingSafeEqual on subtle
  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function statsAllowed(req, url, env) {
  if (!env.STATS_TOKEN) return true;
  const header = req.headers.get("authorization") || "";
  const bearer = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7) : "";
  const query = url.searchParams.get("token") || "";
  const headerOk = await secretsEqual(bearer, env.STATS_TOKEN);
  const queryOk = await secretsEqual(query, env.STATS_TOKEN);
  return headerOk || queryOk;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const parsed = projectsOf(env);
    if (parsed.error) return text(parsed.error, 500);
    const projects = parsed.projects;

    // a path like /<proj>[/stats|/stats.json|/badge] belongs to that project.
    // anything else (including /) is the root project
    const segs = url.pathname.split("/").filter(Boolean);
    const prefix = segs[0] && Object.hasOwn(projects, segs[0]) ? segs[0] : "";
    const subPath = segs.slice(prefix ? 1 : 0).join("/");

    // browsers ask for these on their own. they are not installs, and a
    // redirect would send the install script a request it did not ask for
    if (!prefix && (url.pathname === "/favicon.ico" || url.pathname === "/robots.txt")) {
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
      return new Response("user-agent: *\ndisallow: /stats\ndisallow: /stats.json\n", {
        headers: { "content-type": "text/plain" },
      });
    }

    if (subPath === "badge" || subPath === "stats" || subPath === "stats.json") {
      // a read route, never counted. a private tally has no public billboard,
      // so the badge 404s whenever STATS_TOKEN is set
      if (subPath === "badge") {
        if (env.STATS_TOKEN) return text("not found\n", 404);
        return badge(env, url, prefix);
      }
      if (!(await statsAllowed(req, url, env))) return text("not found\n", 404);
      return stats(req, env, subPath === "stats.json", url.searchParams.get("all") === "1", prefix);
    }

    const ua = req.headers.get("user-agent") || "";
    // a ?t=<TEST_TAG> hit is the maintainer testing their own one-liner.
    // the redirect never carries the query string, so the tag stays private
    // and the install script never sees it
    const marked = env.TEST_TAG ? url.searchParams.get("t") === env.TEST_TAG : false;
    const target = prefix ? projects[prefix] : env.TARGET;
    if (!target) return text("no TARGET configured\n", 500);

    // only a GET is an install fetch. HEAD checks, probes, and form posts
    // still redirect, and they stay out of the numbers
    if (req.method === "GET") {
      const client = kind(ua);
      // written after the redirect is on its way, and a count that fails
      // (even synchronously, d1 unreachable) never stops an install
      ctx.waitUntil(
        record(env, {
          kind: client,
          country: req.cf?.country || "",
          agent: ua.split(" ")[0].slice(0, 40),
          path: url.pathname.slice(0, 40),
          project: prefix,
          test: marked ? 1 : 0,
        }).catch((err) => {
          console.error("tally count failed", err);
        }),
      );
    }
    return new Response(null, {
      status: 302,
      headers: { location: target, "cache-control": "no-store" },
    });
  },

  // daily digest: yesterday's real installs per project, posted once a day.
  // does nothing unless NOTIFY_URL is set. add the cron in wrangler.jsonc:
  // "triggers": { "crons": ["0 6 * * *"] }
  async scheduled(_event, env, _ctx) {
    if (!env.NOTIFY_URL) return;
    const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rows = await env.DB.prepare(
      `select project, count(*) n from gets where test = 0 and ${INSTALL_SQL} and date(at) = date('now', '-1 day') group by project`,
    ).all();
    if (!rows.results?.length) return;
    const res = await fetch(env.NOTIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "tally-daily",
        date: day,
        projects: rows.results.map((r) => ({ project: r.project || "", installs: r.n })),
      }),
    });
    if (!res.ok) throw new Error(`tally daily post failed: ${res.status}`);
  },
};

async function record(env, hit) {
  await env.DB.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, ?, ?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), hit.kind, hit.country, hit.agent, hit.path, hit.project, hit.test)
    .run();
  // the counter moves only for a real install, and the new total comes
  // back from the same write, so two installs cannot share a milestone
  if (hit.test || !INSTALL_KINDS.has(hit.kind)) return;
  const row = await env.DB.prepare(
    "insert into counters (project, installs) values (?, 1) on conflict(project) do update set installs = installs + 1 returning installs",
  )
    .bind(hit.project)
    .first();
  if (!env.NOTIFY_URL || !env.NOTIFY_EVERY) return;
  const every = parseInt(env.NOTIFY_EVERY, 10);
  if (!(every > 0) || !(row?.installs > 0) || row.installs % every !== 0) return;
  const res = await fetch(env.NOTIFY_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "tally-milestone", project: hit.project, count: row.installs }),
  });
  if (!res.ok) console.error("tally milestone post failed", res.status);
}

async function badge(env, url, project) {
  // "installs" means curl, wget, and powershell. browsers and bots looking
  // at the badge or the page don't inflate the number a README advertises
  const installsOnly = url.searchParams.get("kind") !== "all";
  const includeTests = url.searchParams.get("all") === "1";
  const real = includeTests ? "" : "test = 0 and ";
  const sql = installsOnly
    ? `select count(*) n from gets where ${real}project = ? and ${INSTALL_SQL}`
    : `select count(*) n from gets where ${real}project = ?`;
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

function eachDay(start, end) {
  const days = [];
  for (let t = Date.parse(start + "T00:00:00Z"); t <= Date.parse(end + "T00:00:00Z"); t += 86400000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

async function stats(req, env, asJson, all, project) {
  // test hits (ours) are excluded unless ?all=1 says otherwise,
  // and every number is scoped to one project ("" is the root)
  const onlyReal = all ? "" : "test = 0 and ";
  const bounds = await env.DB.prepare("select date('now', '-29 days') as start, date('now') as today").first();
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
  const installs = await env.DB.prepare(`select count(*) n from gets where ${onlyReal}project = ? and ${INSTALL_SQL}`)
    .bind(project)
    .first();
  const title = (project ? project : env.TITLE) || new URL(req.url).hostname;

  const byDay = new Map();
  for (const d of eachDay(bounds.start, bounds.today)) {
    byDay.set(d, { d, total: 0, installs: 0, kinds: {} });
  }
  for (const r of daily.results || []) {
    const day = byDay.get(r.d);
    if (!day) continue;
    day.total += r.n;
    day.kinds[r.kind] = r.n;
    if (INSTALL_KINDS.has(r.kind)) day.installs += r.n;
  }
  const days = [...byDay.values()];
  const total30 = days.reduce((s, d) => s + d.total, 0);
  const installs30 = days.reduce((s, d) => s + d.installs, 0);
  const byKind = Object.fromEntries(
    KINDS.map((k) => [k, days.reduce((s, d) => s + (d.kinds[k] || 0), 0)]),
  );
  const byCountry = (countries.results || []).map((r) => [r.country, r.n]);

  if (asJson) {
    return Response.json({
      title,
      installs: installs.n,
      installs30,
      total: total.n,
      last30: total30,
      byKind,
      byCountry,
      days,
    });
  }
  return new Response(page(title, installs.n, installs30, total.n, total30, byKind, byCountry, days), {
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

function page(title, installs, installs30, total, total30, byKind, byCountry, days) {
  const max = Math.max(1, ...days.map((d) => d.installs));
  const bars = days
    .map((d) => {
      const h = Math.round((d.installs / max) * 100);
      return `<div class="bar" style="--h:${h}%" title="${esc(d.d)}: ${d.installs} installs"></div>`;
    })
    .join("");
  const axis = days.length
    ? `<div class="axis"><span>${esc(days[0].d)}</span><span>${esc(days.at(-1).d)}</span></div>`
    : "";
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
  body { font: 15px/1.5 ui-monospace, Menlo, monospace; margin: 2rem auto; max-width: 46rem; padding: 0 1rem; }
  h1 { font-size: 1.1rem; }
  h2 { font-size: 0.9rem; margin-bottom: 0; }
  .tables { display: flex; gap: 3rem; flex-wrap: wrap; }
  .chart { display: flex; align-items: flex-end; gap: 2px; height: 8rem; margin: 1.5rem 0 0.35rem; border-bottom: 1px solid color-mix(in srgb, currentColor 25%, transparent); }
  .bar { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; height: 100%; min-width: 0; }
  .bar::before { content: ""; width: 100%; height: var(--h); background: #365a40; border-radius: 2px 2px 0 0; }
  .axis { display: flex; justify-content: space-between; font-size: 0.75rem; opacity: 0.7; margin-bottom: 1.2rem; }
  table { border-collapse: collapse; margin-top: 1rem; }
  td { padding: 0.15rem 1.5rem 0.15rem 0; }
  .n { text-align: right; }
  p { opacity: 0.7; }
</style>
</head>
<body>
<h1>${esc(title)} installs</h1>
<p>${installs} installs, ${installs30} in the last 30 days (utc). ${total} hits total, ${total30} in the last 30 days. counted at the redirect, no ip addresses kept.</p>
<div class="chart">${bars}</div>
${axis}
<div class="tables">
<div><h2>by client</h2><table>${kinds}</table></div>
${countryRows ? `<div><h2>top countries</h2><table>${countryRows}</table></div>` : ""}
</div>
</body>
</html>`;
}
