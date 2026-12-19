const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const NETLIFY_TOML = fs.readFileSync(path.join(PROJECT_ROOT, "netlify.toml"), "utf8");

/**
 * Split netlify.toml into [[headers]] / [[redirects]] table bodies (best-effort).
 * Enough for asserting required security config without a TOML dependency.
 */
function extractTables(toml, tableName) {
  const marker = `[[${tableName}]]`;
  const parts = toml.split(marker).slice(1);
  return parts.map((part) => {
    const nextHeader = part.search(/\n\[\[/);
    return (nextHeader === -1 ? part : part.slice(0, nextHeader)).trim();
  });
}

function redirectRule(body) {
  const from = body.match(/from\s*=\s*"([^"]+)"/)?.[1];
  const to = body.match(/to\s*=\s*"([^"]+)"/)?.[1];
  const status = Number(body.match(/status\s*=\s*(\d+)/)?.[1] || NaN);
  const force = /^\s*force\s*=\s*true\s*$/m.test(body);
  return { from, to, status, force, body };
}

function headersForAll() {
  const tables = extractTables(NETLIFY_TOML, "headers");
  const match = tables.find((body) => /for\s*=\s*"\/\*"/m.test(body));
  assert.ok(match, "expected a [[headers]] block for /*");
  return match;
}

function headerValue(headersBody, name) {
  // Match either `Name = "value"` under [headers.values] or multiline Toml strings
  const re = new RegExp(
    `^\\s*${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\s*=\\s*"([^"]*)"`,
    "m",
  );
  const m = headersBody.match(re);
  assert.ok(m, `missing header ${name}`);
  return m[1];
}

function cspDirective(csp, name) {
  const parts = csp.split(";").map((part) => part.trim());
  const match = parts.find((part) => part === name || part.startsWith(`${name} `));
  assert.ok(match, `CSP missing directive ${name}`);
  return match;
}

test("security headers block exists for /* (#39)", () => {
  const headers = headersForAll();
  assert.match(headers, /\[headers\.values\]/);

  const csp = headerValue(headers, "Content-Security-Policy");
  const xfo = headerValue(headers, "X-Frame-Options");
  const xcto = headerValue(headers, "X-Content-Type-Options");
  const referrer = headerValue(headers, "Referrer-Policy");
  const permissions = headerValue(headers, "Permissions-Policy");

  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);

  const scriptSrc = cspDirective(csp, "script-src");
  assert.match(scriptSrc, /'self'/);
  assert.match(scriptSrc, /'unsafe-inline'/);
  assert.match(scriptSrc, /https:\/\/www\.google\.com/);
  assert.match(scriptSrc, /https:\/\/www\.gstatic\.com/);

  const styleSrc = cspDirective(csp, "style-src");
  assert.match(styleSrc, /'unsafe-inline'/);
  assert.match(styleSrc, /https:\/\/fonts\.googleapis\.com/);
  assert.match(styleSrc, /https:\/\/www\.gstatic\.com/);

  const fontSrc = cspDirective(csp, "font-src");
  assert.match(fontSrc, /https:\/\/fonts\.gstatic\.com/);

  const imgSrc = cspDirective(csp, "img-src");
  assert.match(imgSrc, /https:\/\/pub-e15e2775d3f24830848d85fb53d029c8\.r2\.dev/);
  assert.match(imgSrc, /https:\/\/www\.gstatic\.com/);
  assert.match(imgSrc, /https:\/\/www\.google\.com/);

  const connectSrc = cspDirective(csp, "connect-src");
  assert.match(connectSrc, /'self'/);
  assert.match(connectSrc, /https:\/\/www\.google\.com/);
  assert.match(connectSrc, /https:\/\/www\.gstatic\.com/);
  assert.match(connectSrc, /https:\/\/recaptcha\.google\.com/);

  const frameSrc = cspDirective(csp, "frame-src");
  assert.match(frameSrc, /https:\/\/www\.google\.com/);
  assert.match(frameSrc, /https:\/\/www\.gstatic\.com/);
  assert.match(frameSrc, /https:\/\/recaptcha\.google\.com/);

  assert.equal(xfo, "DENY");
  assert.equal(xcto, "nosniff");
  assert.equal(referrer, "strict-origin-when-cross-origin");
  assert.match(permissions, /camera=\(\)/);
  assert.match(permissions, /geolocation=\(\)/);
  assert.match(permissions, /microphone=\(\)/);
  assert.match(permissions, /payment=\(\)/);
});

test("non-public paths are force-404 blocked (#38)", () => {
  const redirects = extractTables(NETLIFY_TOML, "redirects").map(redirectRule);

  const requiredBlocked = [
    "/netlify/*",
    "/tests/*",
    "/scripts/*",
    "/partials/*",
    "/netlify.toml",
    "/package.json",
    "/package-lock.json",
    "/README.md",
    "/.env",
    "/.env.example",
    "/.env.*",
    "/.cursor/*",
    "/.github/*",
    "/.git/*",
    "/.gitignore",
    "/.htaccess",
  ];

  for (const from of requiredBlocked) {
    const rule = redirects.find((r) => r.from === from);
    assert.ok(rule, `missing block redirect for ${from}`);
    assert.equal(rule.status, 404, `${from} should return 404`);
    assert.equal(rule.force, true, `${from} must use force = true`);
    assert.equal(rule.to, "/404.html", `${from} should rewrite to /404.html`);
  }

  // Netlify Functions live under /.netlify/functions/* — never block that prefix.
  for (const rule of redirects) {
    assert.ok(
      !rule.from?.startsWith("/.netlify"),
      `must not block Netlify Functions path: ${rule.from}`,
    );
  }
});

test("existing public redirects and API proxies stay intact (#38/#39)", () => {
  const redirects = extractTables(NETLIFY_TOML, "redirects").map(redirectRule);

  const summercamps = redirects.find((r) => r.from === "/summercamps");
  assert.ok(summercamps);
  assert.equal(summercamps.to, "/summercamps.html");
  assert.equal(summercamps.status, 200);

  const availability = redirects.find((r) => r.from === "/api/smartastro-availability");
  assert.ok(availability);
  assert.equal(availability.to, "/.netlify/functions/smartastro-availability");
  assert.equal(availability.status, 200);

  const contact = redirects.find((r) => r.from === "/api/contact");
  assert.ok(contact);
  assert.equal(contact.to, "/.netlify/functions/contact-form");
  assert.equal(contact.status, 200);

  for (const from of ["/lyra.html", "/lyra", "/homeschool.html", "/homeschool"]) {
    const rule = redirects.find((r) => r.from === from);
    assert.ok(rule, `missing redirect for ${from}`);
    assert.equal(rule.to, "/index.html");
    assert.equal(rule.status, 301);
    assert.equal(rule.force, true);
  }

  const catchAll = redirects.find((r) => r.from === "/*");
  assert.ok(catchAll, "SPA catch-all /* must remain");
  assert.equal(catchAll.to, "/index.html");
  assert.equal(catchAll.status, 200);

  // Block rules must appear before the catch-all so they win first-match.
  const catchAllIndex = redirects.findIndex((r) => r.from === "/*");
  const firstBlockIndex = redirects.findIndex((r) => r.from === "/netlify/*");
  assert.ok(firstBlockIndex !== -1 && firstBlockIndex < catchAllIndex);
});

test("publish stays root while functions directory is unchanged (#38)", () => {
  assert.match(NETLIFY_TOML, /publish\s*=\s*"\."/);
  assert.match(NETLIFY_TOML, /directory\s*=\s*"netlify\/functions"/);
});
