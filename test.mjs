// node harness: runs the real worker against sqlite, no cloudflare needed
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { kind } from "./worker.js";

function openDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  return db;
}

function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const stmt = db.prepare(sql);
      const self = {
        bind(...next) {
          args = next;
          return self;
        },
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes) } };
        },
        async all() {
          return { results: stmt.all(...args) };
        },
        async first() {
          return stmt.get(...args) ?? null;
        },
      };
      return self;
    },
  };
}

const sqlite = openDb();
const env = { TARGET: "https://example.com/install.sh", TITLE: "testproj", DB: d1(sqlite) };
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };

async function call(path, headers = {}, method = "GET", cf) {
  const req = new Request(`https://get.test${path}`, { headers, method });
  if (cf) req.cf = cf;
  return worker.fetch(req, env, ctx);
}

async function flush() {
  await Promise.all(waits.splice(0));
}

function hitCount() {
  return sqlite.prepare("select count(*) n from gets").get().n;
}

function lastHit() {
  return sqlite.prepare("select at, kind, country, agent, path, project, test from gets order by rowid desc limit 1").get();
}

function insertHit({ at, kind: k, country = "", project = "", test = 0 }) {
  sqlite
    .prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, ?, ?, ?, ?, ?, ?)")
    .run(at, k, country, k, "/", project, test);
}

function hitCountOn(db) {
  return db.prepare("select count(*) n from gets").get().n;
}

// kind(): install clients, including the ones a mozilla rule used to swallow
assert.equal(kind("curl/8.7.1"), "curl");
assert.equal(kind("curl"), "curl");
assert.equal(kind("Wget/1.21"), "wget");
assert.equal(kind("wget"), "wget");
assert.equal(kind("Mozilla/5.0 (Macintosh)"), "browser");
assert.equal(kind("Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.19041.1"), "powershell");
assert.equal(kind("Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.19045; en-US) PowerShell/7.4.1"), "powershell");
assert.equal(kind("python-requests/2.31"), "bot");
assert.equal(kind(""), "none");
assert.equal(kind("WeirdClient/1"), "other");

// a plain hit redirects to TARGET and counts one row, no ip anywhere
let res = await call("/", {}, "GET", { country: "US" });
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/install.sh");
assert.equal(res.headers.get("cache-control"), "no-store");
await flush();
let row = lastHit();
assert.equal(row.at.endsWith("Z"), true);
assert.equal(row.kind, "none");
assert.equal(row.country, "US");
assert.equal(row.agent, "");
assert.equal(row.path, "/");
assert.equal(row.project, "");
assert.equal(row.test, 0);

// a curl hit is classified, and a powershell hit is an install
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().kind, "curl");
assert.equal(lastHit().agent, "curl/8.7.1");
res = await call("/", { "user-agent": "Mozilla/5.0 (Windows NT 10.0) PowerShell/7.4.1" });
await flush();
assert.equal(lastHit().kind, "powershell");

// a deep path is kept, truncated
res = await call("/some/very/long/path/that/goes/on");
await flush();
assert.equal(lastHit().path.length <= 40, true);

// HEAD still redirects, and it is not counted
const beforeHead = hitCount();
res = await call("/", { "user-agent": "curl/8.7.1" }, "HEAD");
await flush();
assert.equal(res.status, 302);
assert.equal(hitCount(), beforeHead);

// a ?t= hit matching TEST_TAG is counted as a test row, others are not
env.TEST_TAG = "mark";
res = await call("/?t=mark", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/install.sh");
assert.equal(lastHit().test, 1);
res = await call("/?t=wrong", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().test, 0);
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().test, 0);
env.TEST_TAG = undefined;
res = await call("/?t=mark", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().test, 0);
env.TEST_TAG = "mark";

// stats read the rows sqlite actually stored, real hits only, and fill 30 utc days.
// a fresh database keeps these numbers independent of the hits above
const statsDb = openDb();
const writeDb = sqlite;
env.DB = d1(statsDb);
const today = statsDb.prepare("select date('now') d").get().d;
const yesterday = statsDb.prepare("select date('now', '-1 day') d").get().d;
function seed(db, hit) {
  db.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, ?, ?, ?, ?, ?, ?)").run(
    hit.at,
    hit.kind,
    hit.country || "",
    hit.kind,
    "/",
    hit.project || "",
    hit.test || 0,
  );
}
seed(statsDb, { at: `${today}T12:00:00.000Z`, kind: "curl", country: "US" });
seed(statsDb, { at: `${today}T13:00:00.000Z`, kind: "curl", country: "US" });
seed(statsDb, { at: `${today}T14:00:00.000Z`, kind: "browser", country: "DE" });
seed(statsDb, { at: `${yesterday}T12:00:00.000Z`, kind: "wget", country: "US" });
seed(statsDb, { at: `${yesterday}T15:00:00.000Z`, kind: "curl", country: "US", test: 1 });
seed(statsDb, { at: "2020-01-01T00:00:00.000Z", kind: "curl", country: "FR" });

res = await call("/stats.json");
assert.equal(res.status, 200);
const j = await res.json();
assert.equal(j.title, "testproj");
assert.equal(j.days.length, 30);
assert.equal(j.days.at(-1).d, today);
assert.equal(j.days[0].d, statsDb.prepare("select date('now', '-29 days') d").get().d);
assert.equal(j.installs, 4); // three recent installs plus the 2020 curl
assert.equal(j.installs30, 3);
assert.equal(j.installs30, j.byKind.curl + j.byKind.wget + j.byKind.powershell);
assert.equal(j.total, 5);
assert.equal(j.last30, 4);
assert.equal(j.byKind.browser, 1);
assert.deepEqual(j.byCountry, [
  ["US", 3],
  ["DE", 1],
]);
const quiet = j.days.find((d) => d.d !== today && d.d !== yesterday);
assert.equal(quiet.installs, 0);
assert.equal(quiet.total, 0);
assert.equal(j.days.at(-1).installs, 2);
assert.equal(j.days.find((d) => d.d === yesterday).installs, 1);

// ?all=1 includes the marked test hit
res = await call("/stats.json?all=1");
const all = await res.json();
assert.equal(all.installs, 5);
assert.equal(all.installs30, 4);

// the badge: install clients by default, kind=all for every hit, never counted
const rowsBeforeBadge = hitCountOn(statsDb);
res = await call("/badge");
assert.equal(res.status, 200);
assert.equal(res.headers.get("content-type"), "image/svg+xml");
assert.equal(res.headers.get("cache-control"), "max-age=300");
let svg = await res.text();
assert.equal(svg.includes(`>${j.installs}<`), true);
assert.equal(svg.includes(">installs<"), true);
res = await call("/badge?kind=all");
svg = await res.text();
assert.equal(svg.includes(`>${j.total}<`), true);
res = await call("/badge?all=1");
svg = await res.text();
assert.equal(svg.includes(`>${all.installs}<`), true);
res = await call("/badge?label=burner&color=%23365a40");
svg = await res.text();
assert.equal(svg.includes(">burner<"), true);
assert.equal(svg.includes('fill="#365a40"'), true);
assert.equal(hitCountOn(statsDb), rowsBeforeBadge);

// a private tally has no badge, even with the token. stats accept the token
// as a bearer header or as ?token=
env.STATS_TOKEN = "sekret";
res = await call("/badge");
assert.equal(res.status, 404);
res = await call("/badge?token=sekret");
assert.equal(res.status, 404);
res = await call("/stats.json");
assert.equal(res.status, 404);
res = await call("/stats.json?token=wrong");
assert.equal(res.status, 404);
res = await call("/stats.json?token=sekret");
assert.equal(res.status, 200);
res = await call("/stats", { authorization: "Bearer sekret" });
assert.equal(res.status, 200);
res = await call("/");
assert.equal(res.status, 302);
await flush();
assert.equal(hitCountOn(statsDb), rowsBeforeBadge + 1);
env.STATS_TOKEN = undefined;

// the html page renders the install headline, the filled chart, and escapes the title
env.TITLE = 'a<b>"c"';
res = await call("/stats");
const html = await res.text();
assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
assert.equal(html.includes("a&lt;b&gt;"), true);
assert.equal(html.includes(`${j.installs} installs`), true);
assert.equal(html.includes("utc"), true);
assert.equal(html.includes("--h:"), true);
assert.equal((html.match(/class="bar"/g) || []).length, 30);
assert.equal(html.includes(j.days[0].d), true);
assert.equal(html.includes(j.days.at(-1).d), true);
const beforeAside = hitCountOn(statsDb);
res = await call("/favicon.ico");
assert.equal(res.status, 204);
res = await call("/robots.txt");
assert.equal(res.status, 200);
assert.equal((await res.text()).includes("disallow: /stats"), true);
await flush();
assert.equal(hitCountOn(statsDb), beforeAside);
assert.equal(html.includes("top countries"), true);
assert.equal(html.includes("<td>US</td>"), true);
env.TITLE = "testproj";

// multi-project: one worker, several projects, root unchanged.
// PROJECTS may be a json string or the object wrangler binds for a json var
env.DB = d1(writeDb);
env.PROJECTS = { burner: "https://example.com/burner-get.sh", homebeat: "https://example.com/homebeat-install.sh" };
res = await call("/burner", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/burner-get.sh");
assert.equal(lastHit().project, "burner");
env.PROJECTS = JSON.stringify(env.PROJECTS);
res = await call("/homebeat", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().project, "homebeat");
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(lastHit().project, "");

res = await call("/burner/stats.json");
let pj = await res.json();
assert.equal(pj.title, "burner");
assert.equal(pj.installs, 1);
assert.equal(pj.total, 1);
res = await call("/burner/badge");
svg = await res.text();
assert.equal(svg.includes(">1<"), true);
res = await call("/stats.json");
pj = await res.json();
assert.equal(pj.title, "testproj");
assert.equal(pj.installs >= 1, true);

// reserved prefixes are refused, and a broken PROJECTS value fails closed
for (const name of ["stats", "stats.json", "badge"]) {
  env.PROJECTS = { [name]: "https://example.com/x.sh" };
  res = await call("/");
  assert.equal(res.status, 500);
  assert.equal((await res.text()).includes("reserved"), true);
}
env.PROJECTS = "{not json";
res = await call("/burner", { "user-agent": "curl/8.7.1" });
assert.equal(res.status, 500);
assert.equal(res.headers.get("location"), null);
env.PROJECTS = ["https://example.com/x.sh"];
res = await call("/");
assert.equal(res.status, 500);

env.PROJECTS = undefined;
const targetBak = env.TARGET;
env.TARGET = undefined;
res = await call("/");
assert.equal(res.status, 500);
env.TARGET = targetBak;

// milestone pings use the counter, so only the install that lands on N posts
const posts = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  posts.push({ url: String(url), body: JSON.parse(opts.body) });
  return new Response("ok");
};
env.NOTIFY_URL = "https://notify.example/hook";
env.NOTIFY_EVERY = "100";
sqlite.prepare("insert into counters (project, installs) values ('', 99) on conflict(project) do update set installs = 99").run();
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(posts.length, 1);
assert.equal(posts[0].url, "https://notify.example/hook");
assert.equal(posts[0].body.type, "tally-milestone");
assert.equal(posts[0].body.project, "");
assert.equal(posts[0].body.count, 100);
assert.equal(sqlite.prepare("select installs from counters where project = ''").get().installs, 100);

// the next install, a browser, a test hit, and a HEAD do not post again
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
res = await call("/", { "user-agent": "Mozilla/5.0" });
await flush();
res = await call("/?t=mark", { "user-agent": "curl/8.7.1" });
await flush();
res = await call("/", { "user-agent": "curl/8.7.1" }, "HEAD");
await flush();
assert.equal(posts.length, 1);
assert.equal(sqlite.prepare("select installs from counters where project = ''").get().installs, 101);

env.NOTIFY_EVERY = undefined;
sqlite.prepare("update counters set installs = 199 where project = ''").run();
res = await call("/", { "user-agent": "curl/8.7.1" });
await flush();
assert.equal(posts.length, 1);

// the daily digest: yesterday's installs per project, posted once
env.NOTIFY_EVERY = undefined;
const digestDay = writeDb.prepare("select date('now', '-1 day') d").get().d;
insertHit({ at: `${digestDay}T07:00:00.000Z`, kind: "curl" });
insertHit({ at: `${digestDay}T08:00:00.000Z`, kind: "powershell", project: "burner" });
insertHit({ at: `${digestDay}T09:00:00.000Z`, kind: "browser", project: "burner" });
await worker.scheduled({}, env, {});
assert.equal(posts.length, 2);
assert.equal(posts[1].body.type, "tally-daily");
assert.equal(posts[1].body.date, digestDay);
const digest = Object.fromEntries(posts[1].body.projects.map((p) => [p.project, p.installs]));
assert.equal(digest[""] >= 1, true);
assert.equal(digest.burner, 1);

// an empty day posts nothing. wipe yesterday by using a db with no rows that day
const empty = openDb();
const emptyEnv = { ...env, DB: d1(empty), NOTIFY_URL: "https://notify.example/hook" };
await worker.scheduled({}, emptyEnv, {});
assert.equal(posts.length, 2);
env.NOTIFY_URL = undefined;
await worker.scheduled({}, env, {});
assert.equal(posts.length, 2);
globalThis.fetch = realFetch;

// a failed count write never breaks the redirect, even a synchronous throw
env.DB = {
  prepare() {
    throw new Error("d1 down");
  },
};
res = await call("/", { "user-agent": "curl/8.7.1" });
assert.equal(res.status, 302);
await flush();

// v2 databases pick up the counter from the migration
const v2 = new DatabaseSync(":memory:");
v2.exec("create table gets (at text not null, kind text not null, country text, agent text, path text, project text not null default '', test integer not null default 0)");
const stamp = `${writeDb.prepare("select date('now') d").get().d}T00:00:00.000Z`;
v2.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, 'curl', '', '', '/', '', 0)").run(stamp);
v2.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, 'curl', '', '', '/', '', 1)").run(stamp);
v2.prepare("insert into gets (at, kind, country, agent, path, project, test) values (?, 'browser', '', '', '/', 'burner', 0)").run(stamp);
v2.exec(readFileSync(new URL("./migrate-v3.sql", import.meta.url), "utf8"));
assert.equal(v2.prepare("select installs from counters where project = ''").get().installs, 1);
assert.equal(v2.prepare("select installs from counters where project = 'burner'").get(), undefined);

console.log("all checks passed");
