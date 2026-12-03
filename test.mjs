// node harness: runs the real worker against a fake D1, no cloudflare needed
import assert from "node:assert/strict";
import worker, { kind } from "./worker.js";

const rows = [];
const results = new Map(); // sql (or sql::bind) -> { all?: [], first?: {} }
const key = (sql, bind) => (bind ? sql + "::" + JSON.stringify(bind) : sql);
function fakeDb() {
  return {
    prepare(sql) {
      const self = {
        bind(...args) {
          self.insertArgs = args;
          self.selectBind = args;
          return self;
        },
        async run() {
          rows.push({ sql, args: self.insertArgs });
        },
        async all() {
          const hit = results.get(key(sql, self.selectBind)) || results.get(sql);
          return { results: hit?.all || [] };
        },
        async first() {
          const hit = results.get(key(sql, self.selectBind)) || results.get(sql);
          return hit?.first;
        },
      };
      return self;
    },
  };
}
const env = { TARGET: "https://example.com/install.sh", TITLE: "testproj", DB: fakeDb() };
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };

async function call(path, headers = {}) {
  const req = new Request(`https://get.test${path}`, { headers });
  return worker.fetch(req, env, ctx);
}

// kind(): the same classification both live workers use
assert.equal(kind("curl/8.7.1"), "curl");
assert.equal(kind("Wget/1.21"), "wget");
assert.equal(kind("Mozilla/5.0 (Macintosh)"), "browser");
assert.equal(kind("python-requests/2.31"), "bot");
assert.equal(kind(""), "none");
assert.equal(kind("WeirdClient/1"), "other");

// a plain hit redirects to TARGET and counts one row, no ip anywhere
let res = await call("/");
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/install.sh");
await Promise.all(waits);
const row = rows.at(-1);
assert.equal(row.args[0].endsWith("Z"), true); // iso time
assert.equal(row.args[1], "none");
assert.equal(row.args[2], ""); // country, absent without req.cf
assert.equal(row.args[3], "");
assert.equal(row.args[4], "/");
assert.equal(row.args[5], ""); // project, root
assert.equal(row.args[6], 0); // test

// a curl hit is classified
res = await call("/", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[1], "curl");
assert.equal(rows.at(-1).args[3], "curl/8.7.1");

// a deep path is kept, truncated
res = await call("/some/very/long/path/that/goes/on");
await Promise.all(waits);
assert.equal(rows.at(-1).args[4].length <= 40, true);

// a ?t= hit matching TEST_TAG is counted as a test row, others are not
env.TEST_TAG = "mark";
res = await call("/?t=mark", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/install.sh"); // the tag never reaches the target
assert.equal(rows.at(-1).args[6], 1);
res = await call("/?t=wrong", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[6], 0);
res = await call("/", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[6], 0);
// no TEST_TAG configured: nothing is ever marked
env.TEST_TAG = undefined;
res = await call("/?t=mark", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[6], 0);
env.TEST_TAG = "mark";

// stats.json aggregates the fake daily rows and the top countries, real hits only
results.set(
  "select date(at) d, kind, count(*) n from gets where test = 0 and project = ? and at >= date('now', '-29 days') group by d, kind order by d",
  { all: [
    { d: "2026-12-01", kind: "curl", n: 3 },
    { d: "2026-12-01", kind: "browser", n: 1 },
    { d: "2026-12-02", kind: "curl", n: 2 },
  ] },
);
results.set(
  "select country, count(*) n from gets where test = 0 and project = ? and at >= date('now', '-29 days') and country != '' group by country order by n desc limit 10",
  { all: [
    { country: "US", n: 4 },
    { country: "DE", n: 2 },
  ] },
);
results.set("select count(*) n from gets where test = 0 and project = ?", { first: { n: 42 } });
res = await call("/stats.json");
assert.equal(res.status, 200);
const j = await res.json();
assert.equal(j.title, "testproj");
assert.equal(j.total, 42);
assert.equal(j.last30, 6);
assert.equal(j.byKind.curl, 5);
assert.equal(j.byKind.browser, 1);
assert.equal(j.byKind.wget, 0);
assert.deepEqual(j.byCountry, [
  ["US", 4],
  ["DE", 2],
]);
assert.equal(j.days.length, 2);
assert.equal(j.days[0].total, 4);

// ?all=1 drops the test filter and reads the unfiltered queries
results.set(
  "select date(at) d, kind, count(*) n from gets where project = ? and at >= date('now', '-29 days') group by d, kind order by d",
  { all: [{ d: "2026-12-01", kind: "curl", n: 30 }] },
);
results.set(
  "select country, count(*) n from gets where project = ? and at >= date('now', '-29 days') and country != '' group by country order by n desc limit 10",
  { all: [{ country: "US", n: 30 }] },
);
results.set("select count(*) n from gets where project = ?", { first: { n: 50 } });
res = await call("/stats.json?all=1");
const all = await res.json();
assert.equal(all.total, 50);
assert.equal(all.last30, 30);
assert.equal(all.byCountry[0][0], "US");

// the badge: curl+wget by default, kind=all for every hit, never counted
const rowsBeforeBadge = rows.length;
results.set("select count(*) n from gets where test = 0 and project = ? and kind in ('curl', 'wget')", { first: { n: 17 } });
results.set("select count(*) n from gets where project = ? and kind in ('curl', 'wget')", { first: { n: 18 } });
results.set("select count(*) n from gets where test = 0 and project = ?", { first: { n: 19 } });
res = await call("/badge");
assert.equal(res.status, 200);
assert.equal(res.headers.get("content-type"), "image/svg+xml");
assert.equal(res.headers.get("cache-control"), "max-age=300");
let svg = await res.text();
assert.equal(svg.includes(">17<"), true);
assert.equal(svg.includes(">installs<"), true);
res = await call("/badge?kind=all");
svg = await res.text();
assert.equal(svg.includes(">19<"), true);
res = await call("/badge?all=1&kind=all");
svg = await res.text();
assert.equal(svg.includes(">50<"), true); // the unfiltered total from earlier
res = await call("/badge?label=burner&color=%23365a40");
svg = await res.text();
assert.equal(svg.includes(">burner<"), true);
assert.equal(svg.includes('fill="#365a40"'), true);
assert.equal(rows.length, rowsBeforeBadge); // badge reads count nothing
// the badge obeys STATS_TOKEN like the other stats routes, then it's back off
env.STATS_TOKEN = "sekret";
res = await call("/badge");
assert.equal(res.status, 404);
res = await call("/badge?token=sekret");
assert.equal(res.status, 200);
env.STATS_TOKEN = undefined;
// put the fixture back for the html test below
results.set("select count(*) n from gets where test = 0 and project = ?", { first: { n: 42 } });

// the html page renders the same numbers, the countries and escapes the title
env.TITLE = 'a<b>"c"';
res = await call("/stats");
const html = await res.text();
assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
assert.equal(html.includes("a&lt;b&gt;"), true);
assert.equal(html.includes("42 total"), true);
assert.equal(html.includes("--h:"), true); // bars
assert.equal(html.includes("top countries"), true);
assert.equal(html.includes("<td>US</td>"), true);

// STATS_TOKEN gates both stats routes, 404 so the gate isn't advertised
env.STATS_TOKEN = "sekret";
res = await call("/stats.json");
assert.equal(res.status, 404);
res = await call("/stats.json?token=wrong");
assert.equal(res.status, 404);
res = await call("/stats.json?token=sekret");
assert.equal(res.status, 200);
res = await call("/stats?token=sekret");
assert.equal(res.status, 200);
// and never gates the install redirect
res = await call("/");
assert.equal(res.status, 302);

// multi-project: one worker, several projects, root unchanged
env.STATS_TOKEN = undefined;
env.TITLE = "testproj";
env.PROJECTS = JSON.stringify({ burner: "https://example.com/burner-get.sh", homebeat: "https://example.com/homebeat-install.sh" });
res = await call("/burner", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(res.status, 302);
assert.equal(res.headers.get("location"), "https://example.com/burner-get.sh");
assert.equal(rows.at(-1).args[5], "burner");
res = await call("/homebeat", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[5], "homebeat");
// the bare path stays the root project
res = await call("/", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(rows.at(-1).args[5], "");
// per-project stats and badge read only that project's rows
const burnerDaily = "select date(at) d, kind, count(*) n from gets where test = 0 and project = ? and at >= date('now', '-29 days') group by d, kind order by d";
results.set(burnerDaily + '::["burner"]', { all: [{ d: "2026-12-02", kind: "curl", n: 2 }] });
results.set(
  "select country, count(*) n from gets where test = 0 and project = ? and at >= date('now', '-29 days') and country != '' group by country order by n desc limit 10" + '::["burner"]',
  { all: [] },
);
results.set("select count(*) n from gets where test = 0 and project = ?" + '::["burner"]', { first: { n: 7 } });
results.set(
  "select count(*) n from gets where test = 0 and project = ? and kind in ('curl', 'wget')" + '::["burner"]',
  { first: { n: 6 } },
);
res = await call("/burner/stats.json");
let pj = await res.json();
assert.equal(pj.title, "burner");
assert.equal(pj.total, 7);
assert.equal(pj.last30, 2);
res = await call("/burner/badge");
svg = await res.text();
assert.equal(svg.includes(">6<"), true);
// root stats still read the root fixtures
res = await call("/stats.json");
pj = await res.json();
assert.equal(pj.title, "testproj");
assert.equal(pj.total, 42);
// a project named "stats" can't exist: the route is reserved
env.PROJECTS = JSON.stringify({ stats: "https://example.com/x.sh" });
res = await call("/");
assert.equal(res.status, 500);
// and a worker with no TARGET answers 500 instead of redirecting nowhere
env.PROJECTS = undefined;
const targetBak = env.TARGET;
env.TARGET = undefined;
res = await call("/");
assert.equal(res.status, 500);
env.TARGET = targetBak;

// milestone pings and the daily digest. the worker posts json to NOTIFY_URL
// (any endpoint that accepts a json POST). with fetch stubbed, no network
const posts = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  posts.push({ url: String(url), body: JSON.parse(opts.body) });
  return new Response("ok");
};
const milestoneSql = "select count(*) n from gets where test = 0 and project = ? and kind in ('curl', 'wget')";
env.NOTIFY_URL = "https://notify.example/hook";
env.NOTIFY_EVERY = "100";
results.set(milestoneSql + '::[""]', { first: { n: 100 } });
res = await call("/", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(posts.length, 1);
assert.equal(posts[0].url, "https://notify.example/hook");
assert.equal(posts[0].body.type, "tally-milestone");
assert.equal(posts[0].body.project, "");
assert.equal(posts[0].body.count, 100);
// 101 is not a milestone, and a non-install hit (browser) never pings either
results.set(milestoneSql + '::[""]', { first: { n: 101 } });
res = await call("/", { "user-agent": "Mozilla/5.0" });
await Promise.all(waits);
assert.equal(posts.length, 1);
// without NOTIFY_EVERY, no per-hit pings even on a round number
env.NOTIFY_EVERY = undefined;
results.set(milestoneSql + '::[""]', { first: { n: 200 } });
res = await call("/", { "user-agent": "curl/8.7.1" });
await Promise.all(waits);
assert.equal(posts.length, 1);

// the daily digest: one json post per day of yesterday's installs per project
results.set(
  "select project, count(*) n from gets where test = 0 and kind in ('curl', 'wget') and date(at) = date('now', '-1 day') group by project",
  { all: [
    { project: "", n: 3 },
    { project: "burner", n: 5 },
  ] },
);
await worker.scheduled({}, env, {});
assert.equal(posts.length, 2);
assert.equal(posts[1].body.type, "tally-daily");
assert.deepEqual(posts[1].body.projects, [
  { project: "", installs: 3 },
  { project: "burner", installs: 5 },
]);
assert.equal(posts[1].body.date, new Date(Date.now() - 86400000).toISOString().slice(0, 10));
// an empty day posts nothing
results.set(
  "select project, count(*) n from gets where test = 0 and kind in ('curl', 'wget') and date(at) = date('now', '-1 day') group by project",
  { all: [] },
);
await worker.scheduled({}, env, {});
assert.equal(posts.length, 2);
// and with no NOTIFY_URL the cron is a no-op
env.NOTIFY_URL = undefined;
await worker.scheduled({}, env, {});
assert.equal(posts.length, 2);
globalThis.fetch = realFetch;
env.NOTIFY_EVERY = undefined;

// a failed count write never breaks the redirect, even a synchronous throw
env.DB = {
  prepare() {
    throw new Error("d1 down");
  },
};
res = await call("/", { "user-agent": "curl/8.7.1" });
assert.equal(res.status, 302);

console.log("all checks passed");
