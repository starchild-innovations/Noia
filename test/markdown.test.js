// Model output is shown as HTML. These tests check that it is cleaned first,
// and that no part of the page turns Markdown into HTML any other way.
const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const root = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function filesUnder(dir, extensions) {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...filesUnder(rel, extensions));
    else if (extensions.some((ext) => entry.name.endsWith(ext))) found.push(rel);
  }
  return found;
}

describe("renderMarkdown", () => {
  let render;
  let dom;

  before(async () => {
    const { createMarkdownRenderer } = await import("../client/lib/markdown.mjs");
    dom = new JSDOM("<!doctype html><html><body></body></html>");
    render = createMarkdownRenderer(dom.window);
  });

  const parse = (html) => {
    const box = dom.window.document.createElement("div");
    box.innerHTML = html;
    return box;
  };

  it("keeps ordinary Markdown", () => {
    const box = parse(render("# Heading\n\nSome **bold** text and a list:\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |"));
    assert.equal(box.querySelector("h1").textContent, "Heading");
    assert.equal(box.querySelector("strong").textContent, "bold");
    assert.equal(box.querySelectorAll("li").length, 2);
    assert.equal(box.querySelectorAll("td").length, 2);
  });

  it("removes event handlers such as onerror", () => {
    const html = render("Example markup: <img src=x onerror=\"document.title='XSS-RAN'\"> and <b onclick=\"steal()\">text</b>");
    assert.doesNotMatch(html, /onerror|onclick|XSS-RAN|steal\(/i);
    const box = parse(html);
    for (const el of box.querySelectorAll("*")) {
      for (const attr of el.getAttributeNames()) assert.ok(!attr.startsWith("on"), attr);
    }
  });

  it("removes script, style, frames and forms", () => {
    const html = render("<script>document.title='SCRIPT-RAN'</script><style>body{display:none}</style><iframe src=\"https://example.org\"></iframe><form action=\"/api/agents\"><input name=\"name\"><button>go</button></form>ok");
    const box = parse(html);
    assert.equal(box.querySelectorAll("script, style, iframe, form, input, button").length, 0);
    assert.doesNotMatch(html, /SCRIPT-RAN/);
    assert.match(box.textContent, /ok/);
  });

  it("removes javascript: links, written as Markdown or as HTML", () => {
    const html = render("[click me](javascript:document.title='LINK-RAN') and <a href=\"javascript:document.title='LINK2-RAN'\">raw</a> and <a href=\"JaVaScRiPt:alert(1)\">mixed</a>");
    assert.doesNotMatch(html, /javascript:/i);
    for (const a of parse(html).querySelectorAll("a")) assert.equal(a.getAttribute("href"), null);
  });

  it("keeps web links and opens them in a new tab", () => {
    const a = parse(render("[a paper](https://example.org/paper)")).querySelector("a");
    assert.equal(a.getAttribute("href"), "https://example.org/paper");
    assert.equal(a.getAttribute("target"), "_blank");
    assert.equal(a.getAttribute("rel"), "noopener noreferrer");
  });

  it("removes inline styles", () => {
    const html = render("<p style=\"position:fixed;inset:0\">cover</p>");
    assert.doesNotMatch(html, /style=/);
  });

  it("shows plain text when there is no sanitizer to use", async () => {
    const { createMarkdownRenderer } = await import("../client/lib/markdown.mjs");
    const plain = createMarkdownRenderer(null);
    const html = plain("**x** <img src=x onerror=alert(1)>");
    assert.equal(html, "<pre class=\"plain-markdown\">**x** &lt;img src=x onerror=alert(1)&gt;</pre>");
  });

  it("handles empty input", () => {
    assert.equal(render(""), "");
    assert.equal(render(null), "");
    assert.equal(render(undefined), "");
  });
});

describe("Every place that shows model output uses the cleaner", () => {
  it("the Svelte page parses Markdown only inside client/lib/markdown.mjs", () => {
    for (const rel of filesUnder("client", [".svelte", ".js", ".mjs"])) {
      if (rel === "client/lib/markdown.mjs") continue;
      assert.doesNotMatch(read(rel), /marked\.parse\(/, `${rel} calls marked.parse directly`);
    }
  });

  it("every {@html} in the Svelte page is fed by renderMarkdown", () => {
    let count = 0;
    for (const rel of filesUnder("client", [".svelte"])) {
      const source = read(rel);
      for (const match of source.matchAll(/\{@html\s+([^}]+)\}/g)) {
        count += 1;
        const expr = match[1].trim();
        if (/^renderMarkdown\(/.test(expr)) continue;
        // A variable: every assignment to it must come from renderMarkdown.
        assert.match(expr, /^[A-Za-z_$][\w$]*$/, `${rel}: {@html ${expr}}`);
        const assignments = [...source.matchAll(new RegExp(`(?:\\$:\\s*|\\b)${expr}\\s*=\\s*([^;\\n]+)`, "g"))]
          .map((m) => m[1].trim())
          .filter((value) => value !== '""');
        assert.ok(assignments.length > 0, `${rel}: no assignment found for ${expr}`);
        for (const value of assignments) {
          assert.match(value, /^renderMarkdown\(/, `${rel}: ${expr} = ${value}`);
        }
      }
    }
    assert.ok(count >= 3, `expected the three known {@html} uses, found ${count}`);
  });

  it("the fallback page parses Markdown only inside its renderMarkdown, and loads the sanitizer", () => {
    const app = read("public/app.js");
    assert.equal((app.match(/marked\.parse\(/g) || []).length, 1);
    assert.match(app, /return DOMPurify\.sanitize\(marked\.parse\(source\), SANITIZE_OPTIONS\);/);
    const page = read("public/index.html");
    assert.match(page, /<script src="\/vendor\/purify\.min\.js"><\/script>/);
    // No inline script: the Content-Security-Policy would block it.
    assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)[^>]*>/);
    assert.match(fs.readFileSync(path.join(root, "public/vendor/purify.min.js"), "utf8").slice(0, 200), /DOMPurify/);
  });

  it("the fallback page's cleaner removes the same things", () => {
    // Run public/app.js's renderMarkdown with the vendored sanitizer in a test DOM.
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { runScripts: "outside-only" });
    dom.window.eval(read("public/vendor/marked.min.js"));
    dom.window.eval(read("public/vendor/purify.min.js"));
    const app = read("public/app.js").replace(/\r\n/g, "\n");
    const start = app.indexOf("marked.use({ breaks: true, gfm: true });");
    const end = app.indexOf("function renderMarkdown(text)");
    const endOfFn = app.indexOf("\n}\n", end) + 3;
    assert.ok(start > 0 && end > start && endOfFn > end);
    const escapeFn = "function escapeHtml(v){return String(v).replace(/[&<>\"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}";
    dom.window.eval(`${escapeFn}\n${app.slice(start, endOfFn)}\nwindow.__render = renderMarkdown;`);
    const html = dom.window.__render("**bold** <img src=x onerror=\"document.title='XSS-RAN'\"> [x](javascript:alert(1)) <script>1</script> [ok](https://example.org/)");
    assert.doesNotMatch(html, /onerror|javascript:|<script/i);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /href="https:\/\/example\.org\/"/);
    assert.match(html, /target="_blank"/);
  });
});

describe("The page's stream handling", () => {
  it("closes the event stream before fetching the finished run", () => {
    const source = read("client/lib/sse.js");
    const start = source.indexOf('source.addEventListener("run-complete"');
    const end = source.indexOf('source.addEventListener("run-cancelled"');
    assert.ok(start > 0 && end > start);
    const handler = source.slice(start, end);
    const closeAt = handler.indexOf("source.close();");
    const awaitAt = handler.indexOf("await ");
    assert.ok(closeAt > 0, "run-complete handler does not close the stream");
    assert.ok(awaitAt > closeAt, "the stream must be closed before the first await");
  });
});
