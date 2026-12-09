# DatoCMS Status Website

Read `README.md` first: stack, setup, environment variables, project
structure, data format, posting an update, tests, the pre-commit hook, and the
GitHub Pages mirror. This file adds only what the README does not say.

## Code

- Node 24 (`.nvmrc`).
- Interactive components are custom elements with an inline `<script>` in
  `.astro` files. No React or other UI framework.
- Environment variables are typed with `astro:env` in `astro.config.mjs`.
  Import them with `import { VAR } from 'astro:env/server'`.
- Valid components, impacts, and statuses live in `src/lib/schema.ts`. The Zod
  content schema, `i18n.ts`, and the TUI (`tui/`, its own `package.json`) all
  import it. Add new values there.
- Icons come from `lucide-static`, through `src/components/Icon.astro`.

## Data Model

- `isMaintenance` is determined by presence of `scheduledTime` field
- Incident date returns `scheduledTime` for maintenances, first update date for incidents
- All incidents sorted by date descending (newest first)
- `isUnresolved`: for incidents checks `status !== 'resolved'`; for maintenances checks `status !== 'completed' && status !== 'scheduled'`

A title follows the rules in README "Titles": sentence case, no emoji, no
brackets or capitals, "Supplier: …" and "Retrospective: …", no date or impact
word. Correct a title in the JSON and keep the file name, because the URL is
the file name.

## Server Endpoints

| Endpoint | Purpose |
|----------|---------|
| `/api/cloudwatch?graph=...&time=...` | CDA response time and API success rate from AWS CloudWatch |
| `/api/component-status?days=60` | Uptime/downtime per component from StatusCake API. `?days=1` is for the status badge in the footer of www.datocms.com |
| `/api/feeds` | Aggregated third-party RSS feeds |

### StatusCake Failures (`/api/component-status`)

StatusCake allows 5 requests per second for each account
([rate limits](https://developers.statuscake.com/guides/api/ratelimiting/)),
and gives 429 above it. It also gives 5xx errors. The endpoint keeps the page
usable when this occurs:

- No more than 3 parallel requests, and at most 4 starts per second.
- 3 attempts, with a longer wait at each attempt. After a 429 the wait is at
  least `x-ratelimit-reset` seconds and 100 ms, and no other request starts
  during it, because the limit is for the account. If that wait ends after the
  time budget, every check that is not done stops at once. Only 429, 5xx, timeouts and network
  errors start a new attempt.
- One time budget of 8 s for all the checks together, below the 10 s limit of a
  Netlify function.
- A check that fails makes only its region `unknown`. It does not stop the
  other components, and it does not show a false outage. The reply stays in the
  CDN for 5 minutes, or 1 minute if some data is missing.
- If no check gives data, the endpoint replies 503 and the page shows a message
  that says the uptime monitor, not DatoCMS, is unavailable.

A visitor must not be able to start StatusCake requests by going around the
cache:

- The path must be exactly `/api/component-status`: an encoded letter or a
  trailing slash gets a 400.
- `Netlify-Vary: query=days` makes `days` the only query parameter of the cache
  key. The endpoint logs the other parameters, and ignores them.
- The query must have exactly one `days`, as raw text, with a value of
  `ACCEPTED_DAYS` in `src/lib/componentStatus.ts`: `60` for this page, `1` for
  the status badge in the footer of www.datocms.com. No second `days`, no
  encoded value. Another value gets a 400, and no StatusCake request. Thus the
  cache has two entries at most.
- `Netlify-CDN-Cache-Control` has `durable`: all the edge nodes share one
  cached reply, and do not each ask StatusCake for it.

## Look and brand

The page uses the DatoCMS brand (the `datocms-brand` skill), purple theme.

- The colours are custom properties at the start of `src/styles/global.css`.
  Use them, not a hex value. There is no grey: a neutral is the ink made
  lighter. No shadow, no gradient, no rounded box. Only a control (a button, a
  tab) is a pill.
- A status band has the accent of a theme as its ground and the ink of that
  theme as its text (`--color-*-ink`), never white. Fern is operational,
  Pollen minor, Ember major (and downtime bars), the negative red critical,
  Glacier maintenance.
- The dot of an incident (`ImpactDot.astro`) has a Lucide icon in the ink of
  its theme, and a label, so the colour is not the only sign of the impact:
  `info` no impact, `triangle-alert` minor, `octagon-alert` major,
  `octagon-x` critical, `wrench` maintenance.
- Fonts: ABC Oracle and Geist Mono come from `https://www.datocms.com/fonts/`
  (CORS is open). The licence does not let us keep a copy of ABC Oracle in
  this repository. Fallback faces with the metrics of ABC Oracle keep the
  layout when the font does not load. Two weights only: 400 and 500.
- The page is three full-width bands around the content, as on
  www.datocms.com: the hero band on the accent (`Header.astro`, with the
  header in it), then the closer on the inverse ground and the footer one
  step deeper (`Footer.astro`). Pages put `<Header>` and `<Footer>` outside
  `.page-container`, because each band has its own container.
- The homepage hero has a two-tone headline: the claim, then the quiet run
  in the same size. `src/lib/heroHeadline.ts` writes it from the incident
  files, not from the live checks.
- Text faces (`[•ᴗ•]`, `[•~•]`) end the quiet run of a headline, after a
  no-break space. The CSS draws them (`.face--<name>`) and plays them except
  with reduced motion. One face in each place, never the same face twice on a
  page, and no face next to an open incident.
- Icons: Lucide only. Add the name to `ICONS` in `src/components/Icon.astro`.
  An icon has `aria-hidden`: the text or the label of its link gives the
  meaning.
- Dark mode follows `prefers-color-scheme`. It changes the custom properties
  only, to the dark scheme of the website (`themes.purple.dark` in the
  `tokens.json` of the skill): a near-black ground in the hue of the accent,
  and the paper with a little of the accent as the text. It is never the
  inverse ground of the light scheme (Iris Deep): that is too heavy for a full
  page. A pill button keeps the accent and the ink of the light scheme.
  `--color-ink` is the text on an accent ground and does not change. The
  header logo is a `<picture>` with `/logo-icon-dark.svg` for dark mode.

## Page Titles

`Header.astro` is the `h1` of each page that uses `isPageTitle`. `pageName`
adds the name of the page: `DatoCMS Status: Incident history`, `DatoCMS
Status: Incident detail`, `DatoCMS Status: Maintenance`. Sections are `h2`, their parts `h3`, the items of a
part `h4`. The link back to the homepage says `Back to status page`.

## Dates and Times

- Every date and time on the site is in UTC. Use the functions in
  `src/lib/time.ts`. Do not use `format` from `date-fns`: it uses the zone of
  the machine, and the mirror gets its build on the laptop of the person who
  pushes.
- A timestamp is `timestampHtml(date)`: a `<time datetime>` element with the
  text `Sep 28, 20:57 UTC`, and an empty `<relative-time>` element. The browser
  fills that one with ` · 3 hr. ago` (`src/components/RelativeTime.astro`), and
  keeps it correct without a reload. It uses `Intl.RelativeTimeFormat`, not a
  library. Without JavaScript the UTC text stays alone.
- A date heading (a day, a month) has no relative time.
- Every date is a `<time datetime="..." data-format="...">` element: use
  `timeHtml(format, date)`. The name of the format lets the browser write the
  date again in local time.
- The visitor can switch the whole site between UTC and local time
  (`src/components/TimeMode.astro`, `src/lib/timeMode.ts`). The choice is in
  `localStorage`. The hint below a title is the switch: write it as
  `<p class="section-hint"><time-mode-hint>Dates &amp; times in UTC.</time-mode-hint></p>`.
  The server writes UTC, which is also the page without JavaScript.
- Local time uses the language and the habits of the browser. A day or a month
  has no local form: it stays in UTC, and says `(UTC)` in local mode.
- Groups stay UTC groups in local mode: the days of the incident history, the
  months of the history pages, the bars of the component status.
- Days and months are UTC days and months: the groups of the incident history,
  the history pages, and the bars of the component status.
- `/api/feeds` gives every supplier date in UTC. Imgix sends Pacific time.
- A stored date without a zone is read as UTC (`parseInstant`).
- The end-to-end tests build the site in Los Angeles time and run the browser
  in Tokyo time, so a test that expects a UTC text proves both.

## Tests

- Unit: `vitest.config.ts` uses Astro's Vite config, so `astro:*` imports resolve. Mock `astro:env/server` and `astro:content` with `vi.mock`.
- End-to-end: `e2e/prepare.ts` installs Chromium when it is missing, makes fixture data (`e2e/fixtures.ts`) and builds it into `e2e/.dist` with `STATUS_DATA_DIR`. `e2e/serve.ts` serves it without API routes. Give API replies with `mockApi` from `e2e/support.ts`.
- The end-to-end build is a production build: `import.meta.env.DEV` is false. Test the dev-only messages in unit tests.
- When you add behaviour, add a test for it. When you fix a defect, add the test that fails without the fix.

## RSS Supplier Path (disabled)

`src/lib/rssFeed.ts` reads a supplier that publishes only an RSS or Atom feed.
The code is commented out, and `rss-parser` and `htmlparser2` are not
installed, because no supplier uses it and its packages took `/api/feeds` down
two times. The note at the start of that file has the reason and the steps to
turn it on.

`test/rssFeed.test.ts` has its 19 tests, with `{ fails: true }` on the 2
`describe` blocks. They report "expected fail" while the path is off. Do not
delete them, and do not "fix" them: they are correct for the code that is
commented out.

`test/serverDependencies.test.ts` loads every package that the server code
imports in a runtime that cannot `require()` an ES module. That is how Netlify
runs the function. A package that fails there fails this test.

## Dependency Overrides

`package.json` has an `overrides` block. It is there only to remove Dependabot
alerts in build-time packages that `@astrojs/netlify` pulls in. Neither package
runs in production: this site does not use Astro image optimization, and
`@netlify/dev` only runs the local dev server.

| Override | Reason |
|----------|--------|
| `@netlify/vite-plugin: ^3.0.1` | The adapter asks for `^2.12.3`, which pulls in `@netlify/functions-dev@1` and its vulnerable `extract-zip`. Version 3 does not use `extract-zip`. |
| `sharp: ^0.35.4` | `ipx` asks for `^0.34.3`, which has the libvips and libheif advisories. |

Remove each override when `@astrojs/netlify` moves to the newer version by
itself. After you remove one, do `npm install` and `npm audit` to make sure the
alert does not come back.
