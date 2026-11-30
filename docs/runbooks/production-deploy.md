# Runbook: production deploy

**Written:** 2026-11-30. **Owner:** the HospAI owner. **Status:** the workflow
(`.github/workflows/production-deploy.yml`) is written and has **never been run**. Its first real run
is untested: expect to fix something, and read each step's output instead of trusting a green tick.

## What it does and does not do

It is started by hand (`Actions` → `Production Deploy` → `Run workflow`, type `production` in the box).

It does, in order:

1. **Refuses** unless it runs from the `main` branch, the confirmation says `production`, and the
   newest CI run for that exact commit (a push to `main`, not a pull request) finished green.
2. **Checks the config** of both apps (`scripts/production-preflight.mjs`): production Clerk keys,
   the one allowed origin per app, a custom-domain route for each, and that no production resource
   (Worker name, database, KV, queue, bucket) is the same as staging's. It prints every problem it
   finds. With today's config it fails and lists what is missing.
3. Waits for the owner's approval of the `production` environment. That is true only once the environment has a required reviewer: until then GitHub creates `production` with **no protection** on the first run. Set the environment up (setup step 5) **before the first run**. Without the token secret the run stops before changing anything.
   Right after approval, the first deploy step refuses unless this commit is still the tip of `main` and this is attempt 1 of the run, so a late approval or a re-run can never put old code over new.
4. Builds both apps with their own production Clerk keys and checks the built files hold the right key
   and no staging key.
5. Checks that the three secrets exist **by name**. It cannot read their values.
6. Dry-runs both deploys, records the D1 Time Travel bookmark in the job summary, applies the
   pending platform database migrations, deploys the hotel Worker, then the Ops Console Worker.
7. Runs `pnpm smoke:production`: read-only GETs with no sign-in. It checks `/health`, the home page of
   each app (security headers, and the app's own Clerk origin in both `script-src` and `connect-src`
   of the CSP), and that one protected route per app answers 401 without a token.

It does **not**: set or change any secret, create any Cloudflare, Clerk or GitHub resource, provision a
customer, make a booking, sign in, or roll anything back. A failed run leaves whatever it already did.

## One-time setup (owner)

None of this can be done by the workflow. Do it in your own terminal and browser.

1. **Two Clerk production instances**, one for the hotel app and one for the Ops Console, each on a domain
   we own (a Clerk production instance does not work on `workers.dev`). Configure the Ops Console's the
   same way as its development instance (second factor required, invitation only; see
   `apps/web-admin/README.md`). Note each instance's publishable key (starts `pk_live_`) and, for the hotel
   app, its JWT public key (PEM).
2. **Two hostnames** on that domain, one per app. The hostname of each app must be on the same domain as
   its Clerk instance (the preflight checks this).
3. **Edit the two config files** (comments are allowed) and commit them through the normal CI:
   - `apps/pms-core/wrangler.jsonc`, `env.production`: `vars.CLERK_PUBLISHABLE_KEY`, `vars.CLERK_JWT_KEY`,
     `vars.CLERK_AUTHORIZED_PARTIES` (exactly one origin, `https://<hostname>`, no path, no trailing
     slash, no port), `vars.OPS_BOOTSTRAP_EMAILS` (only until the first operator exists), and
     `routes: [{ "pattern": "<hostname>", "custom_domain": true }]`.
   - `apps/web-admin/wrangler.jsonc`, `env.production`: `vars.CLERK_PUBLISHABLE_KEY`,
     `vars.CLERK_AUTHORIZED_PARTIES`, and the same kind of `route` for its own hostname.
4. **Set the three secrets** with Wrangler, each by typing or pasting when prompted, so nothing lands in
   shell history or a file:

   ```bash
   cd apps/pms-core
   pnpm exec wrangler secret put CLERK_SECRET_KEY --env production
   pnpm exec wrangler secret put HOSPAI_ORG_MASTER_KEY --env production
   cd ../web-admin
   pnpm exec wrangler secret put CLERK_SECRET_KEY --env production
   ```

   - `CLERK_SECRET_KEY` for each app is its **own** Clerk instance's secret key.
   - `HOSPAI_ORG_MASTER_KEY` is **new**: generate a fresh one, never staging's. It must be exactly
     **64 hex characters** (32 bytes; `packages/crypto-shredding/src/org-derive.ts`). Neither the
     preflight nor the smoke can check its value or format, so a wrong one shows up only at runtime.
     Generate it with `openssl rand -hex 32`. That **prints the key on screen**: run it privately, never in
     a shared or recorded terminal, and save it to the password manager first. Never paste it into chat,
     GitHub or a file in the repo. Keep an **offline backup** (the password manager entry and a printed
     copy in a safe place). **Never replace it after the first guest is saved**, and never lose it: every
     sealed guest record is unreadable without the key that sealed it.
   - If a Worker does not exist yet, Wrangler asks whether to create it so the secret can be added
     (that prompt exists in Wrangler 4.166; answer yes). Then the first deploy fills it in.
5. **GitHub `production` environment** (Settings → Environments): limit deployment branches to `main`, add
   yourself as a required reviewer, and add the secret `CLOUDFLARE_API_TOKEN_PRODUCTION` to that
   environment. The name differs from staging's token on purpose, so a missing production token can never
   fall back to staging's. The token needs the same permissions as the staging token plus access to the
   zone of the new domain (custom domains and routes). Check Cloudflare's current documentation for the
   exact permission list; this runbook does not state it.

   **Plan limit:** on a GitHub Free organisation, environment reviewers and branch rules work only on
   public repositories. If the repository becomes private, the environment's protection rules and its
   secrets are ignored on that plan, and the workflow would need a repository-level secret of the same
   name. A repository-level secret is readable by a workflow on **any branch**, so the main-only check
   inside this workflow file would not protect it, and anyone with write access could use the token.
   Decide that before making the repository private.

   **The repository is public**, so workflow logs and job summaries are public too. They contain no
   secrets, but they do show Worker names, config vars and the D1 bookmark.

Check without deploying: `pnpm preflight:production` prints every remaining problem.

## Each deploy

1. Merge to `main`, wait for CI to go green on that commit.
2. Run the workflow from `main`, type `production`, approve the `production` environment when GitHub asks. Approve soon: if `main` moves on first, the deploy refuses (start a new run).
3. Read the job summary: it shows the D1 bookmark taken before the migration. Keep it until the smoke has
   passed and the hotel has used the system for a while.
4. Look at both sites yourself in a browser. The smoke is not a sign-in test.

## If it fails

The summary of a failed run says which of these applies. A job timeout or cancellation can stop the summary step from running at all; if there is no summary, look at the step list of the run: a green or red **Apply D1 migrations**, **Deploy hotel Worker** or **Deploy Ops Console Worker** step means that part ran (a failed deploy step may still have uploaded the code).

- **Before the migration** (config, secrets, build, dry-run, bookmark steps): nothing changed. Read the
  step's message, fix it, start a new run (don't use Re-run jobs: a re-run is refused). A secret-list failure on a Worker that does not exist yet means the
  one-time setup (step 4) is not done.
- **After the migration, before both Workers deployed**: the platform database may be ahead of the running
  code. Check whether the new migration is additive before assuming the old code still works. Fix the cause and run the
  workflow as a new run (applying migrations again is safe: applied ones are skipped). Do not restore the
  database just because a deploy step failed.
- **After the deploy** (the smoke failed): both Workers are live. Find which check failed (the log names it
  and says why, without response bodies). A CSP failure on the Clerk origin means the live Worker is not
  using the key in this commit's config (see the last section). Check that the new version is the one
  serving the site, then fix forward with a new commit, or roll the Worker back (next section).

## Rollback limits

- A Worker rollback (`wrangler rollback`, or the previous version in the Cloudflare dashboard) swaps the
  code. It does **not** undo D1 migrations, and it does not undo Durable Object migrations or data.
- **D1 Time Travel restores the whole platform database** to the bookmark and **loses every write made
  after it**: new customers, hotels, entitlements, operator actions. It does not touch the hotels' own
  data inside Durable Objects, so it can leave the two out of step. Use it only on the owner's explicit
  decision, after looking at what would be lost. Time Travel itself is untested here.

## Sign-in and the Content-Security-Policy

Both Workers build their Content-Security-Policy from their own `CLERK_PUBLISHABLE_KEY`: the Clerk
origin in that key, plus Cloudflare Turnstile, in both `script-src` and `connect-src`. No other
environment's Clerk host is ever listed. If a key is missing or invalid, only Turnstile is allowed, so
sign-in fails closed: the browser blocks Clerk's script.

Two checks cover the key, and neither proves that it works:

- **Before the deploy**, the preflight rejects a missing key, a test key, a staging key, the same key in
  both apps, and a key whose domain does not match the app's address.
- **After the deploy**, the smoke checks that each live site allows the Clerk origin in the key from this
  commit's config. Both sides come from the same config, so a wrong key that passes the preflight passes
  the smoke too.

Only a real sign-in proves the key is right, so sign in to both sites after every deploy.

**Decide before the first deploy.** [Clerk's CSP guide](https://clerk.com/docs/guides/secure/best-practices/csp-headers)
(read 2026-11-30) also lists as required: `https://*.protect.clerk.com` (its abuse and fraud checks) in
`script-src`, `connect-src` (with `:*`) and `frame-src`; Turnstile in `frame-src`; `blob:` in `worker-src`;
`https://img.clerk.com` in `img-src`; and `'unsafe-inline'` in `style-src`. Neither app's policy allows these.

- On 2026-11-30, in a local production build with a test key, Clerk loaded and the Sign in button was
  enabled. The browser blocked the Protect script, Clerk's `blob:` workers and Clerk's telemetry (Clerk
  collects SDK telemetry from development instances only). Nobody signed in during that test.
- Clerk's pages do not say that blocking these stops sign-in. Its
  [Protect guide](https://clerk.com/docs/guides/protect/getting-started) says that instances created on or
  after 2026-10-27 require Device Intelligence checks by default, and that **browser sign-ups are blocked**
  when a CSP stops those checks from running. New production instances would have that default.
- Allowing more hosts loosens the policy in both apps and changes the rule in AGENTS.md §1, so it needs
  the owner's decision. Until then, check the Protect settings of each new instance.
