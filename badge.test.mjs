// node badge test: pure string checks, no deps
import assert from "node:assert/strict";
import { badgeSvg } from "./badge.js";

// minimal well-formedness check: tags balance, attribute quotes pair up,
// text nodes hold no raw < > or bare &
function assertWellFormed(svg) {
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>\/]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
  const stack = [];
  let last = 0;
  let m;
  while ((m = tagRe.exec(svg))) {
    const text = svg.slice(last, m.index);
    assert.doesNotMatch(text, /[<>]/);
    assert.doesNotMatch(text, /&(?!amp;|lt;|gt;|quot;|#\d+;)/);
    const [, close, name, , selfClose] = m;
    if (close) assert.equal(stack.pop(), name, `mismatched </${name}>`);
    else if (!selfClose) stack.push(name);
    last = tagRe.lastIndex;
  }
  const tail = svg.slice(last);
  assert.doesNotMatch(tail, /[<>]/);
  assert.equal(stack.length, 0, `unclosed tags: ${stack.join(",")}`);
  assert.equal((svg.match(/"/g) || []).length % 2, 0, "unbalanced quotes");
}

const widthOf = (svg) => Number(svg.match(/<svg[^>]*\swidth="(\d+)"/)[1]);

const base = badgeSvg("installs", 1204, "#365a40");
assert.equal(typeof base, "string");
assert.ok(base.startsWith("<svg"));
assert.ok(base.endsWith("</svg>"));
assertWellFormed(base);
assert.ok(base.includes("1204"));
assert.ok(base.includes("installs"));
assert.ok(base.includes('fill="#365a40"'));

const special = badgeSvg("a&b <c>", 5, "#365a40");
assert.ok(special.includes("a&amp;b &lt;c&gt;"));
assert.ok(!special.includes("a&b <c>"));
assertWellFormed(special);

const badColor = badgeSvg("installs", 1, "red");
assert.ok(badColor.includes('fill="#365a40"'));
assert.ok(!badColor.includes('fill="red"'));
const shortHex = badgeSvg("installs", 1, "#fff");
assert.ok(shortHex.includes('fill="#365a40"'));

const empty = badgeSvg("", 0);
assert.ok(empty.startsWith("<svg") && empty.endsWith("</svg>"));
assert.ok(empty.includes(">installs<"));
assert.ok(empty.includes(">0<"));
assertWellFormed(empty);

assert.ok(widthOf(badgeSvg("installs", 1204, "#365a40")) > widthOf(badgeSvg("installs", 1, "#365a40")));
assert.ok(widthOf(badgeSvg("installs", 1000000, "#365a40")) > widthOf(badgeSvg("installs", 1204, "#365a40")));

console.log("all checks passed");
