# Moves Forms

Moves Method's forms app, for any form (applications, surveys, quizzes, lead and feedback forms): every question type,
voice and video answers, uploads, logic, hidden fields from the link, per-form tracking. It's
[OpnForm](https://github.com/OpnForm/OpnForm) (AGPL-3.0) at a pinned commit with our changes in `patches/`, running on
Cloudflare at https://forms.movesmethodhq.com and framed in Moves HQ as Apps › Forms (HQ's docs/forms.md). The old
https://forms.movesmethodtest.com serves the same app: links people already have still open (a top-level page load
moves to the same path on the new host), and embeds, API calls and uploads there are never moved (`src/domainMove.ts`,
HQ's docs/domain-move.md).

This repo is public: OpnForm is AGPL-3.0, so our changes are published here. No secrets live in it.

## How it runs

- **One container** (`Dockerfile`, a Cloudflare Container): nginx on 8080 in front of the Laravel API (php-fpm) and the Nuxt
  app (3000), OpnForm's queue worker and scheduler, a local Redis (cache, sessions, queue) and a small SMTP relay
  (`container/start.sh`). A cron pings it every 4 minutes so it, and the database, stay awake.
- **Database**: Neon project "Moves Method Forms" (aws-eu-central-1), database `opnform`, role `opnform_app`. Migrations run
  on every start.
- **Files**: R2 bucket `movesmethod-forms`, through OpnForm's own S3 storage with a key scoped to that bucket. Uploads
  (voice and video answers too) go from the browser straight to R2 with a signed link; the bucket's CORS allows only
  the two Forms hosts (forms.movesmethodhq.com, forms.movesmethodtest.com). The browser calls the API on the host the
  page came from (`NUXT_PUBLIC_API_BASE=/api`); links the app writes (share links, emails) name the new host.
- **Email**: Laravel's mailer → the SMTP relay → `mail.internal`, which the Worker sends through Cloudflare Email Service
  from forms@login.movesmethodtest.com.
- **Sign-in** (`src/hq.ts`): Moves HQ is the one sign-in. A team page with no HQ pass goes to HQ's
  `/api/auth/sso?app=forms&bind=<hash>`, which comes back with a one-time ticket; the Worker redeems it over the `HQ_RPC`
  binding (HQ's `FormsRpc`) and goes on only when this browser holds the nonce whose hash it sent as `bind`
  (`__Host-forms_sso`, 10 minutes, `src/ssoBind.ts`: a ticket made for someone else and sent to this browser is refused).
  It asks OpnForm from inside for a session (`POST /api/moves/hq-session`, HMAC with `HQ_SESSION_SECRET`, patches/0002)
  and sets OpnForm's own `opnform_token` cookie plus a signed HQ pass naming the token's user and the HQ session,
  re-checked with HQ every minute (`checkForms` with that session): removed from Forms, or signed out of HQ, signs that
  browser out. Team API calls need a pass for the same user as their `Bearer` token. OpnForm's sign-up, password resets
  and other sign-ins are off; only the agent's test account (`PASSWORD_SIGNIN`) keeps password sign-in, its pass set only
  after OpnForm accepted the password, for that token, for 12 hours. Forms (`/forms/<slug>`), submitting them and their uploads stay public.

## Telemetry

Everything lands in Moves HQ › Admin › Telemetry (app `forms`, Analytics Engine `mm_telemetry`; HQ's docs/telemetry.md),
written by the Worker (`src/telemetry.ts`):

- `fn`: every request through the Worker (`GET /home`, `GET /api/open/forms`, `POST /api/forms/:id/answer`,
  `GET /forms/:id`…), ids, form slugs and query left out, with who (the HQ pass's email on team calls; empty for
  respondents), time, status and country. Not recorded: built files (Nuxt's `/_nuxt/`, `/_i18n/`, islands, payloads,
  images, fonts, form assets), the boot log and HQ's uptime probe.
- `job`: the keep-warm cron (`cron:keep-warm`, every 4 minutes), and from inside the container each queue job
  (`queue:<queue>:<Job>`: integrations, emails, view stats) and scheduled task (`schedule:<command>`).
- `api`: HQ's sign-in calls (`hq:redeemForms`, `hq:checkForms`), email (`email:send`, the container's mail through
  `mail.internal`), and from inside the container every outside call through Laravel's Http client (webhooks,
  Slack/Discord/Telegram integrations, IP location…: `slack:POST /services/:id`), ids and query out, status, ms.
  Not counted: the app's own R2 file calls (AWS SDK; uploads go from the browser straight to R2).
- `db`: Postgres statements ≥ 500 ms or failed, by verb and table (`SELECT forms`), never values (a failure says only
  its SQLSTATE).
- No `ai`: OpnForm's AI features need an OpenAI key, which this instance doesn't have.
- Container points (patches/0005, `MovesTelemetryServiceProvider`) go to the Worker at `http://telemetry.internal/points`
  (`containerPoints`, api/db/job only, source `container:api|cli`), by a fixed address and Host header (read-only
  `/etc/hosts`), after the response is sent, after each job and at exit.
- Browser: only team pages get `t.js`, with the signed-in person (`mmTelemetryUser`) from the Worker (`framed`,
  src/hq.ts): views, clicks, errors, vitals. **Forms respondents fill in (`/forms/<slug>`) never load it**, and a team
  member opening a form inside the app records no clicks there (`data-track-off`).
- Rate limits: d4 = % of the limit used when an answer says (HQ's convention), never "remaining".
- Never recorded: answers, form values, uploaded files, email content, tokens, cookies, query strings.

## Our changes (`patches/`)

| Patch | What |
|---|---|
| 0001-moves-unlock | Every AGPL feature on our instance (branding, custom code, roles, custom SMTP, external storage) and no seat cap. SSO stays license-gated: its code (`api/app/Enterprise`) is under OpnForm's EE license, and we sign in through HQ. |
| 0002-hq-session | `POST /api/moves/hq-session`: the Worker's signed request makes or finds the user, puts them in the one shared "Moves Method" workspace (HQ admins as its admins) and returns OpnForm's JWT. Tests: `api/tests/Feature/Moves/HqSessionTest.php`. |
| 0003-branding | The name "Moves Forms" and our icon (favicon, logo). |
| 0004-voice-and-video-recording | Two new question types, **Voice recording** and **Video recording**: the respondent records in the browser (or uploads a file), with a max length and size per question; the file uploads like a file answer and plays inline in submissions. Server checks the type (audio/video), one file, the size. Tests: `api/tests/Feature/Forms/MediaRecordingSubmissionTest.php`, `client/test/nuxt/recording-input.spec.ts`. |
| 0005-telemetry | `MovesTelemetryServiceProvider`: outside calls, slow or failed queries, queue jobs and scheduled tasks posted to the Worker (README "Telemetry"); on only when `MOVES_TELEMETRY_SINK` is set. Tests: `api/tests/Unit/Moves/MovesTelemetryTest.php`. |
| 0006-speed | `config/database.php`: each php-fpm worker keeps its database connection (`DB_PERSISTENT`) instead of a new TLS one to Neon per request. Each query is one round trip (`PGSQL_ATTR_DISABLE_PREPARES`), not three: prepare, execute and deallocate were ~90 ms a query from Dublin to Frankfurt. `MovesServerTiming`: a `Server-Timing` header on every answer (boot, db with its query count, app), durations only. |
| 0007-send-to-hiring | The "Send to Hiring" integration (`MovesHiringIntegration`, section "Moves HQ"): each submission becomes a candidate on the picked Hiring job (README "Hiring"). Tests: `api/tests/Unit/Moves/MovesHiringIntegrationTest.php`. |
| 0008-hiring-forms | `HiringFormsController` (`POST /api/moves/hiring-forms`, signed like hq-session): a Hiring job's forms (list, link, unlink) for Moves HQ Hiring (README "Forms in any app"). Tests: `api/tests/Feature/Moves/HiringFormsTest.php`. |
| 0009-hiring-retries | Send to Hiring tries again when Hiring is down or busy (5xx, 429, refused; 3, 6 then 12 s, never after a timeout), and `moves:retry-hiring` sends what still failed every 5 minutes for a day, at most 6 tries a submission (Brahim 2026-12-10: a submission during a Hiring deploy was lost). Tests: `api/tests/Unit/Moves/MovesHiringIntegrationTest.php`. |
| 0010-embed-mic | Every embed (the copy-paste iframe, the JS SDK, the popup) asks for the microphone and camera (`allow="microphone; camera"`), so voice and video answers record inside a landing page; without it the browser blocks them and only upload works (Brahim 2026-12-10). |

To change OpnForm: clone it at the pinned commit (see `Dockerfile`), `git apply patches/*.patch`, commit your change,
`git format-patch -1 --binary` it into `patches/` with the next number, and add it here.

## Deploy

Merging to `main` ships: Cloudflare Workers Builds (trigger "Forms: main → production") runs `bun install`, the tests and
the typecheck, then `wrangler deploy`, which builds the image on Cloudflare (not on devbox: its disk can't hold the Nuxt
build). Secrets stay on the Worker; set or change them with `wrangler secret put` (names in wrangler.jsonc). Watch it:
`cf --profile movesmethod builds list --external-script-id 70f49b5eeee54890b7bfafaad98c753d`.

By hand only if Builds is down (needs ~6 GB of disk and memory for the Nuxt build):

```bash
export CLOUDFLARE_API_TOKEN=$(jq -r .oauth_token ~/.config/cloudflare/config/movesmethod.json)   # Moves Method account
bun install && bun test tests/ && npx tsc --noEmit
npx wrangler deploy --secrets-file ~/.config/movesmethod/forms/secrets.json
```

## Speed and HQ's look

- The container runs in Western Europe (`constraints.regions`, the Durable Object's `locationHint`), next to Neon in
  Frankfurt; PHP has opcache on and keeps its database connections (0006); built files are cached at the edge.
- Team pages get HQ's font (Lato), its green for OpnForm's blue and HQ's dark mode (`src/theme.ts`): HQ frames the app with
  `?theme=light|dark`, kept in the `hq_theme` cookie. Forms respondents fill in are never changed.

## HQ's MCP (`src/mcp.ts`, `HqMcpRpc`)

Everything a person can see or do in Forms is reachable from Moves HQ's MCP (HQ's docs/app-mcp.md; Brahim 2026-12-11): Viktor,
Marco and people's own Claude call HQ's `app_functions`, `app_query` and `app_mutate`, and HQ calls this Worker's `HqMcpRpc`
entrypoint over its `APP_MCP_FORMS` service binding (nothing public can). OpnForm has no function registry, so `src/mcp.ts` is a
curated set of named functions (`app_functions` lists them with their arguments), each a call to OpnForm's own API *as the person*:

- **Access**: HQ's `checkForms` says whether they may use Forms (no: 403). Their OpnForm session is made the way a sign-in makes it
  (`POST /api/moves/hq-session`, same user, same shared workspace, an existing role is never lowered), kept 10 minutes. Every call
  carries that user's JWT, so OpnForm's own policies decide: their workspace's forms only, read-only members can't change anything.
- **Reads**: `me`, `workspace_members`, `forms`, `form`, `form_questions`, `submissions`, `submission`, `submissions_export` (CSV),
  `export_status`, `form_stats`, `form_stats_details`, `form_summary`, `integrations`, `form_versions`, `pdf_templates`. File, voice
  and video answers are OpnForm's own signed links (10 minutes). Never returned: a form's respondent password, the workspace's
  settings, an integration's keys, tokens and webhook addresses.
- **Changes** (a Read & write connection only, else 403 before anything is asked): `form_create`, `form_update`, `form_duplicate`,
  `form_delete`, `form_regenerate_link`, `question_add`, `question_update`, `question_remove`, `question_move`, `submission_update`,
  `submission_delete`, `submissions_delete`. Not covered: integrations' changes, workspace members and settings, PDF template edits,
  restoring versions, file uploads (they stay in the app).
- Telemetry: one `mcp` point per call (`hqMcp:<function>`, who = the person, source = who asked), never arguments or answers.
- Tests: `tests/mcp.test.ts` (a fake OpnForm: no access, read-only, the person's own token, hidden fields, each change).

## Hiring (`src/hiring.ts`, patch 0007)

A form's Integrations › **Send to Hiring** (section "Moves HQ") picks one of your open Hiring jobs and, optionally, which
questions hold the email, name and phone (else the first email, name-like and phone questions). Each submission then
becomes a candidate on that job, with every answer in a note on their profile (an existing candidate with the same email
gets the note). The app posts to `http://hq.internal/hiring/applicant` (an outbound handler, like telemetry); the Worker
hands it to Hiring over the `HIRING` service binding (movesmethod-hq-ats `FormsHiringRpc`), acting as the form's owner,
who must have Hiring in HQ. The job picker reads `GET /_moves/hiring/jobs` (team pages only). Another HQ app plugs in the
same way: a binding, a route for its choices, a path on `hq.internal`, an integration in a patch.

## Forms in any app (`src/embed.ts`, `src/hiringForms.ts`)

Any Moves app makes, edits and shows forms without opening Forms, with one script:

```html
<script src="https://forms.movesmethodhq.com/_moves/embed.js"></script>
<script>
  MovesForms.open({ onSaved: form => save(form.slug) });   // new form in an overlay; form = { id, slug, title, url }
  MovesForms.open({ form: "closer-x1", onClose: reload });  // edit one
  MovesForms.embed("#apply", "closer-x1");                  // a form to fill in, sized to its content
</script>
```

The overlay is the Forms editor in a frame: the person signs in through HQ as anywhere else (same site, so their Forms
session carries over), and it needs the Forms tool in HQ. It closes when the form is saved (OpenForm's own editor
event), on its Back button, Escape or ×. `theme` ("light" or "dark") follows the page's `dark` class otherwise.

**Hiring** uses it on each job (Application forms tab, movesmethod-hq-ats): "Create form" opens the overlay, and the
saved form is connected to the job (its Send to Hiring) over the `FORMS` binding's `HiringFormsRpc`: `forms(jobId)`,
`link(email, formId, jobId, jobTitle)`, `unlink(email, formId, jobId)`, answered by patch 0008 from inside the
container, and `canUse(email)` (HQ's `checkForms`), so the tab offers Create and Edit only to people HQ lets into Forms. Another app that wants its own connection adds an integration (0007 is the model) and an RPC like this one.
