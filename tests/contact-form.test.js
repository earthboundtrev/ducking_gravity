const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const {
  DEFAULT_INBOX,
  FIELD_TOO_LONG_ERROR,
  MAX_MESSAGE,
  MAX_NAME,
  MAX_SUBJECT,
  OUTBOUND_TIMEOUT_MS,
  UNKNOWN_CLIENT_IP,
  buildEmail,
  clientIpFromHeaders,
  createRateLimiter,
  defaultSendResendEmail,
  defaultVerifyCaptcha,
  handleContactForm,
  isAllowedOriginHeader,
  isAllowedSiteHostname,
  isJsonContentType,
  parseFormPayload,
  sanitizeDisplayName,
  stripHeaderNewlines,
} = require("../netlify/functions/lib/contact-form.js");
const client = require("../js/contact-form.js");

const WRAPPER_PATH = path.resolve(__dirname, "../netlify/functions/contact-form.mjs");

const VALID_PAYLOAD = {
  firstName: "Ada",
  lastName: "Lovelace",
  email: "ada@example.com",
  phone: "540-555-0100",
  subject: "Class question",
  message: "Do you have an evening silks class?",
  recaptchaToken: "test-token",
  source: "contact",
};

const CONFIGURED_ENV = {
  RECAPTCHA_SECRET_KEY: "recaptcha-test-secret",
  RESEND_API_KEY: "re_test_key_do_not_leak",
  RESEND_FROM: "Ducking Gravity <forms@duckinggravity.com>",
  CONTACT_INBOX: "duckinggravity@gmail.com",
};

function parseBody(response) {
  return JSON.parse(response.body);
}

function jsonRequest(body, headers = {}) {
  return new Request("https://duckinggravity.com/api/contact", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("parseFormPayload accepts the public contact fields (#20)", () => {
  const parsed = parseFormPayload(VALID_PAYLOAD);
  assert.deepEqual(parsed.fields, VALID_PAYLOAD);
});

test("parseFormPayload rejects missing or invalid fields (#20)", () => {
  assert.equal(parseFormPayload(null).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "not-an-email" }).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, recaptchaToken: "" }).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, firstName: "A" }).error, "Invalid form submission");
});

test("handleContactForm returns 503 without secrets and does not leak them (#20)", async () => {
  const logs = [];
  const sendCalls = [];
  const response = await handleContactForm(VALID_PAYLOAD, {
    env: {},
    log: (...args) => logs.push(args),
    sendResendEmail: async (payload) => {
      sendCalls.push(payload);
    },
    verifyCaptcha: async () => true,
  });

  assert.equal(response.statusCode, 503);
  const body = parseBody(response);
  assert.equal(body.error, "Contact form is not configured");
  assert.doesNotMatch(response.body, /re_test_key|recaptcha-test-secret|RESEND_API_KEY/);
  assert.equal(sendCalls.length, 0);
});

test("handleContactForm rejects captcha failure without calling Resend (#20)", async () => {
  const sendCalls = [];
  const response = await handleContactForm(VALID_PAYLOAD, {
    env: CONFIGURED_ENV,
    verifyCaptcha: async () => false,
    sendResendEmail: async (payload) => {
      sendCalls.push(payload);
    },
  });

  assert.equal(response.statusCode, 400);
  assert.equal(parseBody(response).error, "Verification failed");
  assert.equal(sendCalls.length, 0);
  assert.doesNotMatch(response.body, /re_test_key_do_not_leak|recaptcha-test-secret/);
});

test("handleContactForm happy path sends Reply-To mail via Resend (#20)", async () => {
  let sent;
  const response = await handleContactForm(
    { ...VALID_PAYLOAD, source: "birthday" },
    {
      env: CONFIGURED_ENV,
      verifyCaptcha: async (token, secret) => token === "test-token" && secret === CONFIGURED_ENV.RECAPTCHA_SECRET_KEY,
      sendResendEmail: async (payload, apiKey) => {
        sent = { payload, apiKey };
      },
    },
  );

  assert.equal(response.statusCode, 200);
  assert.deepEqual(parseBody(response), { ok: true });
  assert.equal(sent.apiKey, CONFIGURED_ENV.RESEND_API_KEY);
  assert.equal(sent.payload.reply_to, "ada@example.com");
  assert.deepEqual(sent.payload.to, [DEFAULT_INBOX]);
  assert.equal(sent.payload.from, CONFIGURED_ENV.RESEND_FROM);
  assert.match(sent.payload.subject, /^Birthday party inquiry: Class question$/);
  assert.match(sent.payload.text, /Do you have an evening silks class\?/);
  assert.doesNotMatch(response.body, /re_test_key_do_not_leak/);
});

test("buildEmail escapes HTML in visitor fields (#20)", () => {
  const email = buildEmail(
    {
      ...VALID_PAYLOAD,
      firstName: "<script>alert(1)</script>",
      message: "Hello <b>there</b>",
    },
    DEFAULT_INBOX,
    CONFIGURED_ENV.RESEND_FROM,
  );
  assert.match(email.html, /&lt;script&gt;/);
  assert.doesNotMatch(email.html, /<script>alert/);
});

test("handleContactForm logs omit message bodies and API keys (#20)", async () => {
  const logs = [];
  await handleContactForm(VALID_PAYLOAD, {
    env: CONFIGURED_ENV,
    verifyCaptcha: async () => true,
    sendResendEmail: async () => {
      const error = new Error("Resend request failed");
      error.status = 500;
      throw error;
    },
    log: (...args) => logs.push(JSON.stringify(args)),
  });
  const dumped = logs.join(" ");
  assert.doesNotMatch(dumped, /Do you have an evening silks class/);
  assert.doesNotMatch(dumped, /re_test_key_do_not_leak/);
  assert.doesNotMatch(dumped, /recaptcha-test-secret/);
});

test("handleContactForm rate-limits repeat posts from the same IP (#20)", async () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxHits: 2 });
  const options = {
    env: CONFIGURED_ENV,
    ip: "203.0.113.9",
    rateLimiter: limiter,
    now: 1_000,
    verifyCaptcha: async () => true,
    sendResendEmail: async () => ({ ok: true }),
  };

  assert.equal((await handleContactForm(VALID_PAYLOAD, options)).statusCode, 200);
  assert.equal((await handleContactForm(VALID_PAYLOAD, options)).statusCode, 200);
  const limited = await handleContactForm(VALID_PAYLOAD, options);
  assert.equal(limited.statusCode, 429);
});

test("clientIpFromHeaders prefers Netlify connection IP and ignores x-forwarded-for (#37 M1)", () => {
  assert.equal(
    clientIpFromHeaders({
      "x-nf-client-connection-ip": "198.51.100.4",
      "x-forwarded-for": "203.0.113.8, 198.51.100.4",
    }),
    "198.51.100.4",
  );
  assert.equal(
    clientIpFromHeaders({
      "x-forwarded-for": "203.0.113.8",
    }),
    UNKNOWN_CLIENT_IP,
  );
  assert.equal(clientIpFromHeaders({}), UNKNOWN_CLIENT_IP);
  assert.equal(clientIpFromHeaders(null), UNKNOWN_CLIENT_IP);
});

test("contact-form wrapper limits request bodies before buffering (#20)", async () => {
  const { readBodyWithLimit } = await import(pathToFileURL(WRAPPER_PATH).href);
  const accepted = await readBodyWithLimit(
    new Request("https://duckinggravity.com/api/contact", { method: "POST", body: "1234" }),
    4,
  );
  const rejected = await readBodyWithLimit(
    new Request("https://duckinggravity.com/api/contact", { method: "POST", body: "12345" }),
    4,
  );
  assert.deepEqual(accepted, { body: "1234", tooLarge: false });
  assert.deepEqual(rejected, { body: "", tooLarge: true });
});

test("shared client helper validates the same visitor fields (#20)", () => {
  assert.equal(client.validateName("Ada"), true);
  assert.equal(client.validateEmail("ada@example.com"), true);
  assert.equal(client.validatePhone("540-555-0100"), true);
  assert.equal(client.validatePhone("nope"), false);
  assert.equal(client.validateEmail("<ada@example.com>"), false);
});

test("shared client resets reCAPTCHA after send success or failure (#20)", () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, "js/contact-form.js"), "utf8");
  assert.match(source, /finally \{\s*resetRecaptcha\(\);/);
});

test("form pages post through the shared helper and drop EmailJS (#20)", () => {
  const pages = ["index.html", "birthday.html", "birthday-parties.html"];
  for (const fileName of pages) {
    const html = fs.readFileSync(path.join(PROJECT_ROOT, fileName), "utf8");
    assert.match(html, /js\/contact-form\.js/);
    assert.match(html, /id="contact-form"/);
    assert.doesNotMatch(html, /@emailjs\/browser/);
    assert.doesNotMatch(html, /emailjs\.send/);
    assert.doesNotMatch(html, /EMAILJS_PUBLIC_KEY/);
    assert.doesNotMatch(html, /EMAILJS_SERVICE_ID/);
    assert.doesNotMatch(html, /EMAILJS_TEMPLATE_ID/);
    assert.match(html, /g-recaptcha/);
    assert.match(html, /www\.google\.com\/recaptcha\/api\.js/);
  }

  const indexHtml = fs.readFileSync(path.join(PROJECT_ROOT, "index.html"), "utf8");
  const birthdayHtml = fs.readFileSync(path.join(PROJECT_ROOT, "birthday.html"), "utf8");
  const partiesHtml = fs.readFileSync(path.join(PROJECT_ROOT, "birthday-parties.html"), "utf8");
  assert.match(indexHtml, /data-contact-source="contact"/);
  assert.match(birthdayHtml, /data-contact-source="birthday"/);
  assert.match(partiesHtml, /data-contact-source="birthday"/);
});

test("EmailJS build injection is gone from Netlify config (#20)", () => {
  const netlifyToml = fs.readFileSync(path.join(PROJECT_ROOT, "netlify.toml"), "utf8");
  const envExample = fs.readFileSync(path.join(PROJECT_ROOT, ".env.example"), "utf8");
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "inject-env.js")), false);
  assert.doesNotMatch(netlifyToml, /EMAILJS_/);
  assert.match(netlifyToml, /from = "\/api\/contact"/);
  assert.match(envExample, /RESEND_API_KEY=/);
  assert.match(envExample, /RECAPTCHA_SECRET_KEY=/);
  assert.doesNotMatch(envExample, /EMAILJS_/);
});

// --- #37 hardening follow-ups ---

test("M1: empty client IP is rate-limited via shared unknown bucket (#37)", async () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxHits: 2 });
  const options = {
    env: CONFIGURED_ENV,
    ip: "",
    rateLimiter: limiter,
    now: 5_000,
    verifyCaptcha: async () => true,
    sendResendEmail: async () => ({ ok: true }),
  };

  assert.equal((await handleContactForm(VALID_PAYLOAD, options)).statusCode, 200);
  assert.equal((await handleContactForm(VALID_PAYLOAD, { ...options, ip: null })).statusCode, 200);
  const limited = await handleContactForm(VALID_PAYLOAD, { ...options, ip: "   " });
  assert.equal(limited.statusCode, 429);
  assert.equal(limiter.size(), 1);
});

test("M1: rate limiter prunes expired entries (#37)", () => {
  const limiter = createRateLimiter({ windowMs: 1_000, maxHits: 8 });
  assert.equal(limiter.isLimited("198.51.100.1", 0), false);
  assert.equal(limiter.isLimited("198.51.100.2", 0), false);
  assert.equal(limiter.size(), 2);

  assert.equal(limiter.isLimited("198.51.100.3", 2_000), false);
  assert.equal(limiter.size(), 1);
});

test("L2: oversized fields return 400 instead of truncating (#37)", () => {
  const longMessage = "m".repeat(MAX_MESSAGE + 1);
  const longSubject = "s".repeat(MAX_SUBJECT + 1);
  const longName = "n".repeat(MAX_NAME + 1);

  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, message: longMessage }).error, FIELD_TOO_LONG_ERROR);
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, subject: longSubject }).error, FIELD_TOO_LONG_ERROR);
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, firstName: longName }).error, FIELD_TOO_LONG_ERROR);

  const okAtLimit = parseFormPayload({ ...VALID_PAYLOAD, message: "m".repeat(MAX_MESSAGE) });
  assert.equal(okAtLimit.fields.message.length, MAX_MESSAGE);
});

test("L2: form inputs expose matching maxlength attributes (#37)", () => {
  const pages = ["index.html", "birthday.html", "birthday-parties.html"];
  for (const fileName of pages) {
    const html = fs.readFileSync(path.join(PROJECT_ROOT, fileName), "utf8");
    assert.match(html, /id="first-name"[^>]*maxlength="80"/);
    assert.match(html, /id="last-name"[^>]*maxlength="80"/);
    assert.match(html, /id="email"[^>]*maxlength="254"/);
    assert.match(html, /id="phone"[^>]*maxlength="40"/);
    assert.match(html, /id="subject"[^>]*maxlength="200"/);
    assert.match(html, /id="message"[^>]*maxlength="5000"/);
  }
});

test("L3: siteverify requires success===true and allowed hostname (#37)", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      async json() {
        return { success: true, hostname: "duckinggravity.com" };
      },
    };
  };
  assert.equal(await defaultVerifyCaptcha("tok", "sec", fetchImpl), true);
  assert.equal(calls[0].init.signal instanceof AbortSignal, true);

  assert.equal(
    await defaultVerifyCaptcha("tok", "sec", async () => ({
      ok: true,
      async json() {
        return { success: "true", hostname: "duckinggravity.com" };
      },
    })),
    false,
  );
  assert.equal(
    await defaultVerifyCaptcha("tok", "sec", async () => ({
      ok: true,
      async json() {
        return { success: true, hostname: "evil.example" };
      },
    })),
    false,
  );
  assert.equal(
    await defaultVerifyCaptcha("tok", "sec", async () => ({
      ok: true,
      async json() {
        return { success: true, hostname: "deploy-preview-99--duckinggravity.netlify.app" };
      },
    })),
    true,
  );
  assert.equal(
    await defaultVerifyCaptcha("tok", "sec", async () => ({
      ok: true,
      async json() {
        return { success: true, hostname: "localhost" };
      },
    })),
    true,
  );
});

test("L3: isAllowedSiteHostname covers apex, www, Netlify previews, and local harness (#37)", () => {
  assert.equal(isAllowedSiteHostname("duckinggravity.com"), true);
  assert.equal(isAllowedSiteHostname("www.duckinggravity.com"), true);
  assert.equal(isAllowedSiteHostname("duckinggravity.netlify.app"), true);
  assert.equal(isAllowedSiteHostname("deploy-preview-12--duckinggravity.netlify.app"), true);
  assert.equal(isAllowedSiteHostname("feature-branch--duckinggravity.netlify.app"), true);
  assert.equal(isAllowedSiteHostname("localhost"), true);
  assert.equal(isAllowedSiteHostname("127.0.0.1"), true);
  assert.equal(isAllowedSiteHostname("evil.com"), false);
  assert.equal(isAllowedSiteHostname("duckinggravity.com.evil.com"), false);
  assert.equal(isAllowedSiteHostname(""), false);
});

test("L4: stripHeaderNewlines removes CR/LF/LS/PS/NUL/controls (#37)", () => {
  assert.equal(stripHeaderNewlines("Hello\r\nWorld\u2028\u2029\u0000there"), "Hello World there");
  assert.equal(sanitizeDisplayName("Ada\r\nLovelace"), "Ada Lovelace");
  const parsed = parseFormPayload({
    ...VALID_PAYLOAD,
    firstName: "Ada\n",
    lastName: "Love\rlace",
    subject: "Hi\u2028there\u0000",
  });
  assert.equal(parsed.fields.firstName, "Ada");
  assert.equal(parsed.fields.lastName, "Love lace");
  assert.equal(parsed.fields.subject, "Hi there");
});

test("L4: email validation rejects angle brackets and malformed addresses (#37)", () => {
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "<ada@example.com>" }).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "ada@example" }).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "ada example@example.com" }).error, "Invalid form submission");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "ada@example.com" }).fields.email, "ada@example.com");
  assert.equal(parseFormPayload({ ...VALID_PAYLOAD, email: "ada.o'neill+class@example.com" }).fields.email, "ada.o'neill+class@example.com");
});

test("L5: outbound Resend fetch uses AbortSignal.timeout (#37)", async () => {
  let seen;
  await defaultSendResendEmail(
    { from: "a", to: ["b"], subject: "c", text: "d" },
    "re_test",
    async (_url, init) => {
      seen = init;
      return { ok: true };
    },
  );
  assert.equal(seen.signal instanceof AbortSignal, true);
  assert.equal(OUTBOUND_TIMEOUT_MS, 8000);
});

test("L5: captcha timeout fails closed without sending mail (#37)", async () => {
  const sendCalls = [];
  const response = await handleContactForm(VALID_PAYLOAD, {
    env: CONFIGURED_ENV,
    verifyCaptcha: async () => {
      throw new DOMException("The operation was aborted", "TimeoutError");
    },
    sendResendEmail: async (payload) => {
      sendCalls.push(payload);
    },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(parseBody(response).error, "Verification failed");
  assert.equal(sendCalls.length, 0);
});

test("L5: Resend timeout returns generic 502 (#37)", async () => {
  const response = await handleContactForm(VALID_PAYLOAD, {
    env: CONFIGURED_ENV,
    verifyCaptcha: async () => true,
    sendResendEmail: async () => {
      throw new DOMException("The operation was aborted", "TimeoutError");
    },
  });
  assert.equal(response.statusCode, 502);
  assert.equal(parseBody(response).error, "Unable to send message");
  assert.doesNotMatch(response.body, /TimeoutError|aborted|Resend/);
});

test("L1: Content-Type must be application/json (#37)", () => {
  assert.equal(isJsonContentType("application/json"), true);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("text/plain"), false);
  assert.equal(isJsonContentType(""), false);
  assert.equal(isJsonContentType(null), false);
});

test("L1: Origin allowlist rejects foreign origins when present (#37)", () => {
  assert.equal(isAllowedOriginHeader(undefined), true);
  assert.equal(isAllowedOriginHeader(""), true);
  assert.equal(isAllowedOriginHeader("https://duckinggravity.com"), true);
  assert.equal(isAllowedOriginHeader("https://www.duckinggravity.com"), true);
  assert.equal(isAllowedOriginHeader("https://deploy-preview-1--duckinggravity.netlify.app"), true);
  assert.equal(isAllowedOriginHeader("http://localhost:8888"), true);
  assert.equal(isAllowedOriginHeader("http://127.0.0.1:8888"), true);
  assert.equal(isAllowedOriginHeader("https://evil.example"), false);
  assert.equal(isAllowedOriginHeader("null"), false);
});

test("L1: wrapper enforces Content-Type and Origin before handling (#37)", async () => {
  const contactForm = (await import(pathToFileURL(WRAPPER_PATH).href)).default;

  const badType = await contactForm(
    new Request("https://duckinggravity.com/api/contact", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(VALID_PAYLOAD),
    }),
  );
  assert.equal(badType.status, 415);

  const badOrigin = await contactForm(
    jsonRequest(VALID_PAYLOAD, { Origin: "https://evil.example" }),
  );
  assert.equal(badOrigin.status, 403);

  // Missing Origin + JSON Content-Type reaches handler; unconfigured env in this
  // process yields 503 (secrets not loaded) rather than Origin/CT rejection.
  const noOrigin = await contactForm(jsonRequest(VALID_PAYLOAD));
  assert.equal(noOrigin.status, 503);
  assert.equal((await noOrigin.json()).error, "Contact form is not configured");
});
