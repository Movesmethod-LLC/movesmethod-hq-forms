# Moves Forms

Moves Method's forms app, for any form (applications, surveys, quizzes, lead and feedback forms): every question type,
voice and video answers, uploads, logic, hidden fields from the link, per-form tracking. It's
[OpnForm](https://github.com/OpnForm/OpnForm) (AGPL-3.0) at a pinned commit with our changes in `patches/`, running on
Cloudflare at https://forms.movesmethodtest.com and framed in Moves HQ as Apps › Forms (HQ's docs/forms.md).

This repo is public: OpnForm is AGPL-3.0, so our changes are published here. No secrets live in it.

## How it runs

- **One container** (`Dockerfile`, a Cloudflare Container): nginx on 8080 in front of the Laravel API (php-fpm) and the Nuxt
  app (3000), OpnForm's queue worker and scheduler, a local Redis (cache, sessions, queue) and a small SMTP relay
  (`container/start.sh`). A cron pings it every 4 minutes so it, and the database, stay awake.
- **Database**: Neon project "Moves Method Forms" (aws-eu-central-1), database `opnform`, role `opnform_app`. Migrations run
  on every start.
- **Files**: R2 bucket `movesmethod-forms`, through OpnForm's own S3 storage with a key scoped to that bucket. Uploads
  (voice and video answers too) go from the browser straight to R2 with a signed link; the bucket's CORS allows only
  forms.movesmethodtest.com.
- **Email**: Laravel's mailer → the SMTP relay → `mail.internal`, which the Worker sends through Cloudflare Email Service
  from forms@login.movesmethodtest.com.
- **Sign-in** (`src/hq.ts`): Moves HQ is the one sign-in. A team page with no HQ pass goes to HQ's
  `/api/auth/sso?app=forms`, which comes back with a one-time ticket; the Worker redeems it over the `HQ_RPC` binding
  (HQ's `FormsRpc`), asks OpnForm from inside for a session (`POST /api/moves/hq-session`, HMAC with
  `HQ_SESSION_SECRET`, patches/0002) and sets OpnForm's own `opnform_token` cookie plus a signed HQ pass, re-checked
  with HQ every minute. OpnForm's sign-up, password resets and other sign-ins are off; only the agent's test account
  (`PASSWORD_SIGNIN`) keeps password sign-in. Forms (`/forms/<slug>`), submitting them and their uploads stay public.

## Our changes (`patches/`)

| Patch | What |
|---|---|
| 0001-moves-unlock | Every AGPL feature on our instance (branding, custom code, roles, custom SMTP, external storage) and no seat cap. SSO stays license-gated: its code (`api/app/Enterprise`) is under OpnForm's EE license, and we sign in through HQ. |
| 0002-hq-session | `POST /api/moves/hq-session`: the Worker's signed request makes or finds the user, puts them in the one shared "Moves Method" workspace (HQ admins as its admins) and returns OpnForm's JWT. Tests: `api/tests/Feature/Moves/HqSessionTest.php`. |
| 0003-branding | The name "Moves Forms" and our icon (favicon, logo). |
| 0004-voice-and-video-recording | Two new question types, **Voice recording** and **Video recording**: the respondent records in the browser (or uploads a file), with a max length and size per question; the file uploads like a file answer and plays inline in submissions. Server checks the type (audio/video), one file, the size. Tests: `api/tests/Feature/Forms/MediaRecordingSubmissionTest.php`, `client/test/nuxt/recording-input.spec.ts`. |

To change OpnForm: clone it at the pinned commit (see `Dockerfile`), `git apply patches/*.patch`, commit your change,
`git format-patch -1 --binary` it into `patches/` with the next number, and add it here.

## Deploy

```bash
export CLOUDFLARE_API_TOKEN=$(jq -r .oauth_token ~/.config/cloudflare/config/movesmethod.json)   # Moves Method account
bun install && bun test tests/ && npx tsc --noEmit
npx wrangler deploy --secrets-file ~/.config/movesmethod/forms/secrets.json   # secrets: see wrangler.jsonc
```

The image builds locally (Docker); the Nuxt build needs ~6 GB of memory.
