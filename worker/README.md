# The site's Worker, and Meet

`personal-blog` is one Cloudflare Worker with the built Astro site (`dist/`) as
its assets. It answers two hosts:

| Host | What it serves |
| --- | --- |
| `dineshadhi.com` | The blog, straight from the assets, exactly as before. `/meet` and `/meet/<code>` redirect to the meet host. |
| `meet.dineshadhi.com` | Meet: video calls over Media over QUIC. `/` starts or joins a meeting, `/join/<code>` is a meeting (old `/<code>` and `/r/<code>` links redirect there), `/api/config` and `/api/meet…` are its API. Any other page redirects to the same path on `dineshadhi.com`. |

Meet is built on moqqy's meet library ([github.com/dineshadhi/moqqy](https://github.com/dineshadhi/moqqy),
MIT OR Apache-2.0), the same library and app as
[moqqy-meet](https://github.com/dineshadhi/moqqy-meet), restyled in the blog's design.

| Path | What it is |
| --- | --- |
| `worker/index.js` | The Worker: picks the host, redirects, security headers for Meet |
| `worker/meet.js` | The library's `/api/meet` handler and `MeetRoom` Durable Object, plus the blog's settings: relay URL, Turnstile for creating, and taking over meetings made before the library |
| `src/pages/meet/index.astro`, `src/layouts/MeetLayout.astro`, `src/styles/meet.css` | The meeting page, in the blog's header, footer and colours |
| `public/meet/app/` | The app from moqqy-meet: home, pre-join preview, the call, chat (`meet.js`), the relay check (`relay-check.js`) and how tiles are sized (`fit.js`) |
| `public/meet/moqqy/` | moqqy's web library (MoQ client and the meet library), copied unchanged by `node scripts/sync-moqqy.mjs`; `--check` tests the copy |
| `test/` | Unit tests (`npm test`) |
| `e2e/meet.mjs` | Two people in one meeting in headless Chrome through `wrangler dev`, with screenshots |

## How a call works

Each meeting is one Durable Object, named by its code (nine letters like
`kfr-tmb-wad`). Over a WebSocket it tells everyone who is in the call, whether
their camera and microphone are on, which tracks they publish, and the chat.
Pictures and sound never go through it: each person publishes them to the MoQ
relay, and everyone subscribes to the others'.

    meeting namespace       dineshadhi/meet/<code>
    one person's namespace  dineshadhi/meet/<code>/<person>
    their tracks            audio, video, screen

The namespace starts with `dineshadhi/`, so these meetings never meet the ones
on moqqy.com, even on the same relay with the same code.

## Settings

| Name | Kind | What it does |
| --- | --- | --- |
| `MEET_RELAY_BASE` | var, in `wrangler.jsonc` | The relay, `https://draft-18.cloudflare.mediaoverquic.com` |
| `MEET_RELAY_TOKEN` | secret | A relay token that can publish and subscribe. Without it, calls have chat and presence but no video or sound. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | secrets | A Turnstile widget for `meet.dineshadhi.com`. Creating a meeting needs a passing check; joining one needs nothing. Without them, people can join meetings but nobody can create one. |

## Deploys

GitHub Actions deploys the Worker on every push to main, once the checks pass
(`.github/workflows/check.yml`, job `deploy`). `wrangler deploy` creates the
Worker if it doesn't exist, attaches `dineshadhi.com` and `meet.dineshadhi.com`
as custom domains and creates the `MeetRoom` Durable Object. The job then
copies `MEET_RELAY_TOKEN`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`
from the repository's GitHub secrets to the Worker, leaving out any that
aren't set. It needs two more repository secrets:

- `CLOUDFLARE_API_TOKEN`: an API token from Cloudflare's "Edit Cloudflare
  Workers" template, for the whole account (a token limited to one Worker
  can't create it) and the dineshadhi.com zone. It needs Account > Workers
  Scripts: Edit and Zone > Workers Routes: Edit.
- `CLOUDFLARE_ACCOUNT_ID`: the account that holds dineshadhi.com.

Secrets set in the dashboard are kept by later deploys; a GitHub secret of the
same name replaces them on the next deploy. Deleting a GitHub secret doesn't
delete the Worker's copy.

## Run it locally

```sh
npm test                 # unit tests
npm run build            # the site, into dist/
npx wrangler dev --local-upstream meet.dineshadhi.com   # Meet at http://localhost:8787
node e2e/meet.mjs        # two people in one meeting, screenshots in ./meet-screenshots
```

`localhost` is a secure origin, so the camera and WebTransport work there
without a certificate.
