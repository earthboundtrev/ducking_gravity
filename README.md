# Ducking Gravity — Marketing site

Public marketing website for **[duckinggravity.com](https://duckinggravity.com)** — the studio’s brochure site for programs, class listings, summer camps, memberships, and contact.

This repo is the **companion site** to **[SmartAstro](https://smartastro.app)** (studio operations: scheduling, bookings, calendar, admin). Class sign-up links on this site point visitors to SmartAstro; SmartAstro can push class availability and weekly popup updates here so the marketing site stays current without manual HTML edits.

**SmartAstro source:** [gitlab.com/earthboundtrev/astro](https://gitlab.com/earthboundtrev/astro)

---

## About the studio

This site was built for and is in active use by **Ducking Gravity — An Aerial Arts Studio**, a real studio in **Culpeper, Virginia** (15532E Montanus Dr, Culpeper, VA 22701). Copy on the live pages describes an inclusive aerial arts community that celebrates movement while promoting physical and emotional well-being, with mixed-level classes and coaching for first-timers through experienced aerialists.

Program pages cover silks and open aerials, lyra, junior aerials, summer camps, birthday parties, events, memberships, homeschool programming, and more.

---

## What’s in the repo

- **Static, multi-page HTML** — each major offering has its own page (e.g. `silks.html`, `summercamps.html`, `memberships.html`) plus `index.html` with a homepage popup carousel.
- **Contact / inquiry forms** via a Netlify Function + **Resend** (API key stays server-side).
- **Google reCAPTCHA v2** on forms; the token is verified server-side before send.
- **Netlify** hosting (see `netlify.toml`).
- **SmartAstro sync receiver** — Netlify Function at `/api/smartastro-availability` accepts authenticated payloads from SmartAstro for:
  - full/open status updates on linked class slots
  - weekly homepage popup `replaceWeek` rollover (all-classes, silks, lyra)
  - `upsertSlot` insertion of new classes into managed list/table destinations
- **Client sync** — `js/smartastro-availability.js` fetches sync state and updates slot buttons (`Sign up!` / `Class Full`) and dynamically inserted rows without changing page layout.
- **Assets** — logos, photos, and media (many served from R2/CDN URLs in HTML).

There is no app database in this project; class sync state lives in **Netlify Blobs**. Studio data and scheduling live in SmartAstro.

---

## Local setup

1. `npm install`
2. Copy `.env.example` to `.env` and add server-only form values (`RESEND_API_KEY`, `RESEND_FROM`, `RECAPTCHA_SECRET_KEY`). Local `netlify dev` reads these for `/api/contact`.
3. Run tests: `npm test`

---

## Deploy (Netlify)

In **Site configuration → Environment variables**, set:

| Variable | Purpose |
|----------|---------|
| `RESEND_API_KEY` | Server-only key for contact/birthday form mail |
| `RESEND_FROM` | Verified Resend From address (e.g. `Ducking Gravity <forms@your-domain>`) |
| `CONTACT_INBOX` | Studio inbox (defaults to `duckinggravity@gmail.com` if unset) |
| `RECAPTCHA_SECRET_KEY` | Server-only reCAPTCHA v2 secret for siteverify |
| `MARKETING_SYNC_SHARED_SECRET` | Shared secret for SmartAstro → site sync (must match SmartAstro env) |

Publish directory: repo root (see `netlify.toml`). After production verify, EmailJS can be cancelled.

Enable **Netlify Blobs** for the SmartAstro sync function. The receiver uses a Functions 2.0 ES module entry at `netlify/functions/smartastro-availability.mjs`, so Netlify injects Blob credentials automatically. It opens the store with strong consistency because managed-slot updates read, merge, and rewrite shared JSON state; do not reintroduce the Functions v1 `connectLambda(event)` path, which cannot supply the uncached Blob endpoint required for strong reads.

---

## SmartAstro integration

Configured in SmartAstro Admin → Scheduled Jobs → **Marketing site sync** (see the [astro](https://gitlab.com/earthboundtrev/astro) repo). SmartAstro scans configured page URLs, discovers `data-smartastro-schedule-id` / calendar links, and POSTs signed JSON to the webhook URL (typically `https://duckinggravity.com/api/smartastro-availability`).

GET on that endpoint returns the current sync manifest (popup and managed destination schedule IDs) for discovery and verification.

### Replay protection (#233)

The receiver **fail-closes** on bad auth and enforces replay resistance before applying payloads:

| Check | Behavior |
|-------|----------|
| `X-SmartAstro-Timestamp` | Reject if missing or outside ±5 minutes of server time → **401** |
| `X-SmartAstro-Signature` | HMAC-SHA256 over `{timestamp}.{rawBody}`; constant-time compare → **401** on mismatch |
| `X-SmartAstro-Idempotency-Key` | Dedupe within a **24-hour** retention window (up to 100 keys stored); repeats return **200** with `{ duplicate: true }` and do not re-apply the payload |

Unit tests in `tests/smartastro-availability.test.js` cover timestamp windows and idempotency dedupe. SmartAstro integration docs: [marketing-site-sync.md](https://gitlab.com/earthboundtrev/astro/-/blob/main/docs/integrations/marketing-site-sync.md) in the astro repo.

---

## How This Codebase Is Built

Changes to this site are written with AI coding agents (Cursor / Grok Build cloud agents), coordinated by a lean Grok Bot team. Trevor owns requirements, product decisions, and release gates for major changes.

### Workflow evolution

| Era | Effective | Handoff chain | What changed |
|-----|-----------|---------------|--------------|
| Pre-team (solo + AI) | Project start → 12/17/2026 | Trevor → Cursor | Direct conversational edits and fixes with no dedicated test, security, or ticket-filing roles |
| **Ducking Gravity Grok Bot team** | **12/18/2026** | Requirements Analyst → Lead Developer (PR) → Tester + Security Reviewer → Trevor merges | Added a 4-bot team and a local full-flow test harness (mocked reCAPTCHA + local Resend mail capture) so forms and site changes are tested end-to-end without touching live `duckinggravity.com` or `main` |
| **Two-tier merge workflow** | **12/29/2026** | Tier 1: PR → Tester sign-off → Lead Developer merges; Tier 2: PR → Tester + Security Reviewer → Trevor merges | Straightforward static content updates (like removing passed events) merge after Tester harness sign-off; backend/security-sensitive work stays gated on Security Reviewer + Trevor |

### Ducking Gravity Grok Bot team

| Role | What it does |
|------|--------------|
| **Lead Developer** | Drives cloud-agent PRs off `main`, runs `npm test` and the local test harness, coordinates Tester/Security review, merges Tier 1 PRs after Tester sign-off (and Tier 2 PRs only after Security Reviewer + Trevor's explicit approval), and cleans up merged branches |
| **Tester** | Validates static updates (homepage popup, Events & Camps, responsive layout) and form/feature PRs (`index.html`, `birthday.html`, `birthday-parties.html`) end-to-end on the local harness and gives explicit pass/fail sign-off |
| **Security Reviewer** | Audits backend and security-sensitive PRs (Netlify Functions, server-side secret isolation, reCAPTCHA enforcement, rate limiting, abuse guards, security headers) for this public repo |
| **Requirements Analyst** | Turns bug findings, security findings, and ideas into clean, deduplicated GitHub Issues on `earthboundtrev/ducking_gravity`, keeping ticket filing separate from implementation, testing, and security review |

### PR & merge flow

1. All work happens on feature/PR branches off `main` (never direct pushes to `main`, which auto-deploys live to Netlify).
2. **Tier 1 (straightforward static updates, e.g., removing passed events):** Lead Developer opens PR and runs `npm test` → Tester validates on the local harness and signs off → Lead Developer merges to `main` and cleans up the branch.
3. **Tier 2 (major, structural, or backend/security-sensitive changes, e.g., EmailJS-to-Resend migration, Netlify Functions, forms, redirects/headers):** requires Tester verification, Security Reviewer sign-off, and Trevor's explicit merge approval.
4. **Docs-only policy:** README/documentation-only changes do not require pipeline testing.

### What this is not

- Not a replacement for `npm test`
- Not direct pushes to `main` or testing against live `duckinggravity.com`, real Resend, or real reCAPTCHA
- Not an automated issue firehose

---

## Note on secrets

Do not commit `.env`. Use `.env.example` as the template only. `RESEND_API_KEY`, `RECAPTCHA_SECRET_KEY`, and `MARKETING_SYNC_SHARED_SECRET` are server-side only on Netlify — never in client HTML. `RESEND_FROM` must be a sender address verified on the studio Resend account.
