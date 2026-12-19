"use strict";

const EMAIL_RE = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PHONE_RE = /^\(?([0-9]{3})\)?[-. ]?([0-9]{3})[-. ]?([0-9]{4})$/;
const MAX_NAME = 80;
const MAX_EMAIL = 254;
const MAX_PHONE = 40;
const MAX_SUBJECT = 200;
const MAX_MESSAGE = 5000;
const OUTBOUND_TIMEOUT_MS = 8000;
const VALID_SOURCES = new Set(["contact", "birthday"]);
const DEFAULT_INBOX = "duckinggravity@gmail.com";
const FIELD_TOO_LONG_ERROR = "One or more fields are too long";
const UNKNOWN_CLIENT_IP = "unknown";

/** Apex, www, local harness, and Netlify production/preview hostnames. */
const EXACT_ALLOWED_HOSTNAMES = new Set([
  "duckinggravity.com",
  "www.duckinggravity.com",
  "duckinggravity.netlify.app",
  "localhost",
  "127.0.0.1",
]);

function jsonHeaders() {
  return {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
}

function result(statusCode, body) {
  return {
    statusCode,
    headers: jsonHeaders(),
    body: JSON.stringify(body),
  };
}

/**
 * Trim a string field and reject when it exceeds max length (no silent truncation).
 * @returns {{ value: string } | { error: string }}
 */
function takeStringField(value, max) {
  if (typeof value !== "string") {
    return { value: "" };
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    return { error: FIELD_TOO_LONG_ERROR };
  }
  return { value: trimmed };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Strip CR/LF, Unicode line separators, NUL, and other controls from header-bound values. */
function stripHeaderNewlines(value) {
  return String(value)
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .trim();
}

/** Normalize CR/LF and strip other controls from display names used in the email body. */
function sanitizeDisplayName(value) {
  return stripHeaderNewlines(value);
}

function isAllowedSiteHostname(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  const host = hostname.toLowerCase().trim();
  if (!host) return false;
  if (EXACT_ALLOWED_HOSTNAMES.has(host)) return true;
  // Netlify branch deploys / deploy-preview-N--duckinggravity.netlify.app
  if (host.endsWith("--duckinggravity.netlify.app")) return true;
  return false;
}

/**
 * When Origin is present, it must match an allowed site hostname.
 * Missing Origin is allowed (same-origin browser posts and non-browser clients).
 * The literal Origin value "null" is rejected.
 */
function isAllowedOriginHeader(origin) {
  if (origin == null || origin === "") return true;
  const raw = String(origin).trim();
  if (!raw || raw.toLowerCase() === "null") return false;
  try {
    const url = new URL(raw);
    return isAllowedSiteHostname(url.hostname);
  } catch {
    return false;
  }
}

function isJsonContentType(contentType) {
  if (!contentType || typeof contentType !== "string") return false;
  return /^application\/json\s*(;|$)/i.test(contentType.trim());
}

function createRateLimiter({ windowMs = 10 * 60 * 1000, maxHits = 8 } = {}) {
  const hits = new Map();

  function pruneExpired(now) {
    for (const [key, entry] of hits) {
      if (!entry || now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }

  return {
    isLimited(key, now = Date.now()) {
      pruneExpired(now);
      const bucket = key && String(key).trim() ? String(key).trim() : UNKNOWN_CLIENT_IP;
      const entry = hits.get(bucket);
      if (!entry || now >= entry.resetAt) {
        hits.set(bucket, { count: 1, resetAt: now + windowMs });
        return false;
      }
      entry.count += 1;
      return entry.count > maxHits;
    },
    /** Test/ops helper: number of tracked buckets after last prune. */
    size() {
      return hits.size;
    },
  };
}

function parseFormPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Invalid form submission" };
  }

  const firstNameField = takeStringField(raw.firstName, MAX_NAME);
  if (firstNameField.error) return { error: firstNameField.error };
  const lastNameField = takeStringField(raw.lastName, MAX_NAME);
  if (lastNameField.error) return { error: lastNameField.error };
  const emailField = takeStringField(raw.email, MAX_EMAIL);
  if (emailField.error) return { error: emailField.error };
  const phoneField = takeStringField(raw.phone, MAX_PHONE);
  if (phoneField.error) return { error: phoneField.error };
  const subjectField = takeStringField(raw.subject, MAX_SUBJECT);
  if (subjectField.error) return { error: subjectField.error };
  const messageField = takeStringField(raw.message, MAX_MESSAGE);
  if (messageField.error) return { error: messageField.error };

  const firstName = sanitizeDisplayName(firstNameField.value);
  const lastName = sanitizeDisplayName(lastNameField.value);
  const email = emailField.value;
  const phone = phoneField.value;
  const subject = stripHeaderNewlines(subjectField.value);
  const message = messageField.value;
  const recaptchaToken = typeof raw.recaptchaToken === "string" ? raw.recaptchaToken.trim() : "";
  const source = VALID_SOURCES.has(raw.source) ? raw.source : "contact";

  if (firstName.length < 2 || lastName.length < 2) {
    return { error: "Invalid form submission" };
  }
  if (!EMAIL_RE.test(email)) {
    return { error: "Invalid form submission" };
  }
  if (!PHONE_RE.test(phone)) {
    return { error: "Invalid form submission" };
  }
  if (!subject || !message) {
    return { error: "Invalid form submission" };
  }
  if (!recaptchaToken) {
    return { error: "Invalid form submission" };
  }

  return {
    fields: {
      firstName,
      lastName,
      email,
      phone,
      subject,
      message,
      recaptchaToken,
      source,
    },
  };
}

function buildEmail(fields, inbox, fromAddress) {
  const fullName = `${fields.firstName} ${fields.lastName}`;
  const prefix = fields.source === "birthday" ? "Birthday party inquiry" : "Website inquiry";
  const subject = stripHeaderNewlines(`${prefix}: ${fields.subject}`);
  const text = [
    `From: ${fullName}`,
    `Email: ${fields.email}`,
    `Phone: ${fields.phone}`,
    `Source: ${fields.source}`,
    "",
    fields.message,
  ].join("\n");

  const html = [
    `<p><strong>From:</strong> ${escapeHtml(fullName)}</p>`,
    `<p><strong>Email:</strong> ${escapeHtml(fields.email)}</p>`,
    `<p><strong>Phone:</strong> ${escapeHtml(fields.phone)}</p>`,
    `<p><strong>Source:</strong> ${escapeHtml(fields.source)}</p>`,
    `<p>${escapeHtml(fields.message).replace(/\n/g, "<br>")}</p>`,
  ].join("");

  return {
    from: fromAddress,
    to: [inbox],
    reply_to: fields.email,
    subject,
    text,
    html,
  };
}

async function defaultVerifyCaptcha(token, secret, fetchImpl) {
  const body = new URLSearchParams();
  body.set("secret", secret);
  body.set("response", token);
  const response = await fetchImpl("https://www.google.com/recaptcha/api/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
  });
  if (!response.ok) return false;
  const data = await response.json();
  if (!data || data.success !== true) return false;
  return isAllowedSiteHostname(data.hostname);
}

async function defaultSendResendEmail(payload, apiKey, fetchImpl) {
  const response = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error("Resend request failed");
    error.status = response.status;
    throw error;
  }
  return { ok: true };
}

function clientIpFromHeaders(headers) {
  if (!headers) return UNKNOWN_CLIENT_IP;
  const nf = headers["x-nf-client-connection-ip"] || headers["X-NF-Client-Connection-Ip"];
  if (nf) {
    const ip = String(nf).split(",")[0].trim();
    if (ip) return ip;
  }
  // Do not trust spoofable x-forwarded-for; count missing Netlify IP as unknown.
  return UNKNOWN_CLIENT_IP;
}

async function handleContactForm(rawPayload, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const log = options.log || function () {};
  const now = typeof options.now === "number" ? options.now : Date.now();
  const ip = options.ip != null ? options.ip : "";
  const rateLimiter = options.rateLimiter;

  const recaptchaSecret = env.RECAPTCHA_SECRET_KEY;
  const resendKey = env.RESEND_API_KEY;
  const fromAddress = env.RESEND_FROM;
  const inbox = env.CONTACT_INBOX || DEFAULT_INBOX;

  if (!recaptchaSecret || !resendKey || !fromAddress) {
    return result(503, { error: "Contact form is not configured" });
  }

  if (rateLimiter && rateLimiter.isLimited(ip, now)) {
    return result(429, { error: "Too many requests. Please try again later." });
  }

  const parsed = parseFormPayload(rawPayload);
  if (parsed.error) {
    return result(400, { error: parsed.error });
  }

  const verifyCaptcha = options.verifyCaptcha || defaultVerifyCaptcha;
  let captchaOk = false;
  try {
    captchaOk = await verifyCaptcha(parsed.fields.recaptchaToken, recaptchaSecret, fetchImpl);
  } catch (_err) {
    log("contact-form captcha verify failed");
    return result(400, { error: "Verification failed" });
  }
  if (!captchaOk) {
    return result(400, { error: "Verification failed" });
  }

  const emailPayload = buildEmail(parsed.fields, inbox, fromAddress);
  const sendResendEmail = options.sendResendEmail || defaultSendResendEmail;
  try {
    await sendResendEmail(emailPayload, resendKey, fetchImpl);
  } catch (err) {
    log("contact-form send failed", { status: err && err.status });
    return result(502, { error: "Unable to send message" });
  }

  return result(200, { ok: true });
}

module.exports = {
  DEFAULT_INBOX,
  FIELD_TOO_LONG_ERROR,
  MAX_EMAIL,
  MAX_MESSAGE,
  MAX_NAME,
  MAX_PHONE,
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
};
