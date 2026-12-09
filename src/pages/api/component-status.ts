import type { APIRoute } from 'astro';
import {
  subDays,
  startOfDay,
  endOfDay,
  subMilliseconds,
  isSameDay,
  differenceInSeconds,
} from 'date-fns';
import { toDate, formatInTimeZone, getTimezoneOffset } from 'date-fns-tz';
import pMap from 'p-map';
import { STATUSCAKE_API_TOKEN } from 'astro:env/server';
import { missingVars, notConfigured } from '../../lib/apiErrors';
import {
  ACCEPTED_DAYS,
  COMPONENT_STATUS_DAYS,
} from '../../lib/componentStatus';

export const prerender = false;

const components = [
  {
    id: 'cda',
    checks: {
      asia: '6489758',
      europe: '6489760',
      southAmerica: '6489761',
      northAmerica: '6489762',
      africa: '7076631',
      oceania: '7076632',
    },
  },
  { id: 'cma', checks: { global: '6489764' } },
  { id: 'assets', checks: { global: '6489849' } },
  { id: 'administrativeAreas', checks: { global: '6489740' } },
  { id: 'dashboard', checks: { global: '6489780' } },
  { id: 'site', checks: { global: '6489782' } },
];

// StatusCake allows 5 requests per second for each account, and replies 429
// above it: https://developers.statuscake.com/guides/api/ratelimiting/
// There are 11 checks: start a request at most every 250 ms (4 per second, as
// StatusCake's own SDKs do), and let a request that failed try again.
const MAX_PARALLEL_REQUESTS = 3;
const REQUEST_INTERVAL_IN_MS = 250;
// StatusCake gives `x-ratelimit-reset` in whole seconds: wait a little longer,
// in case it rounds down.
const RATE_LIMIT_RESET_MARGIN_IN_MS = 100;
const MAX_ATTEMPTS = 3;
const FIRST_RETRY_DELAY_IN_MS = 300;
const ATTEMPT_TIMEOUT_IN_MS = 4000;

// Netlify stops a synchronous function after 10 seconds. Pro and Enterprise
// plans can ask Netlify to move this limit to 26 seconds; if that happens for
// this site, you can make the budget below larger. Stop the requests before
// the limit and give the data that is available: a reply that is not complete
// is better than a function that Netlify kills.
const TOTAL_BUDGET_IN_MS = 8000;

const serverTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function inUtc(date: Date): Date {
  return subMilliseconds(date, -getTimezoneOffset(serverTimezone));
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

const headers = { Authorization: `Bearer ${STATUSCAKE_API_TOKEN}` };

interface RateLimiter {
  /**
   * Resolves `true` when the next request can start without going over the
   * rate limit, or `false` at once when a pause ends after `endsAt`.
   */
  waitForTurn: (signal: AbortSignal, endsAt: number) => Promise<boolean>;
  /** Starts no request before `at` (ms since the epoch). */
  pauseUntil: (at: number) => void;
}

/** What all the requests of one reply share: the time budget and the rate limiter. */
interface Budget {
  signal: AbortSignal;
  endsAt: number;
  rateLimiter: RateLimiter;
}

/** Spaces the starts of the requests `intervalInMs` apart. */
function createRateLimiter(intervalInMs: number): RateLimiter {
  let nextStartAt = 0;
  let pausedUntil = 0;

  return {
    async waitForTurn(signal, endsAt) {
      // A 429 can pause the limiter while a request waits for its turn: that
      // request then takes a new turn after the pause.
      do {
        if (pausedUntil >= endsAt) return false;
        const now = Date.now();
        const startAt = Math.max(now, nextStartAt, pausedUntil);
        nextStartAt = startAt + intervalInMs;
        await sleep(startAt - now, signal);
      } while (Date.now() < pausedUntil && !signal.aborted);
      return true;
    },
    pauseUntil(at) {
      pausedUntil = Math.max(pausedUntil, at);
    },
  };
}

/** The wait that StatusCake asks for in a 429 reply, in ms. */
function rateLimitResetInMs(response: Response): number {
  const seconds = Number(response.headers.get('x-ratelimit-reset'));
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000 + RATE_LIMIT_RESET_MARGIN_IN_MS
    : 0;
}

/**
 * Gets the JSON of a StatusCake URL. Tries again after a 429, a 5xx, a timeout
 * or a network error, while the budget allows it.
 *
 * @throws When no attempt succeeds.
 */
async function request(url: string, budget: Budget): Promise<any> {
  let failure = 'no time left';
  let requestedWaitInMs = 0;

  for (
    let attempt = 1;
    attempt <= MAX_ATTEMPTS && !budget.signal.aborted;
    attempt += 1
  ) {
    if (attempt > 1) {
      // Wait longer at each attempt. The random part keeps the parallel
      // requests from trying again all at the same moment.
      const waitInMs = Math.max(
        requestedWaitInMs,
        FIRST_RETRY_DELAY_IN_MS * 2 ** (attempt - 2) + Math.random() * 250,
      );

      if (Date.now() + waitInMs >= budget.endsAt) {
        failure += ', and the next attempt is after the time budget';
        break;
      }

      await sleep(waitInMs, budget.signal);
    }

    if (!(await budget.rateLimiter.waitForTurn(budget.signal, budget.endsAt))) {
      failure = 'StatusCake asked to wait past the time budget';
      break;
    }

    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.any([
          budget.signal,
          AbortSignal.timeout(ATTEMPT_TIMEOUT_IN_MS),
        ]),
      });

      if (response.ok) {
        return await response.json();
      }

      failure = `HTTP ${response.status}`;
      requestedWaitInMs =
        response.status === 429 ? rateLimitResetInMs(response) : 0;

      // The limit is for the whole account: stop the other requests too. After
      // a wait past the budget, they give up at once.
      if (requestedWaitInMs > 0) {
        budget.rateLimiter.pauseUntil(Date.now() + requestedWaitInMs);
      }

      // Too many requests and server errors go away after some time. Other
      // codes, such as a bad token, give the same result at each attempt.
      if (response.status !== 429 && response.status < 500) {
        break;
      }
    } catch (error) {
      // There is no reply: the network failed, or the request took too much
      // time.
      failure = (error as Error).message;
    }
  }

  throw new Error(`${url} failed (${failure})`);
}

interface Period {
  status: string;
  startedAt: Date;
  endedAt: Date | null;
}

async function getPeriods(
  checkId: string,
  days: number,
  budget: Budget,
): Promise<Period[]> {
  const findPeriodsSince = inUtc(startOfDay(subDays(new Date(), days)));

  const response = await request(
    `https://api.statuscake.com/v1/uptime/${checkId}/periods?limit=100`,
    budget,
  );

  return response.data
    .map((period: any) => ({
      status: period.status,
      startedAt: toDate(period.created_at),
      endedAt: period.ended_at ? toDate(period.ended_at) : null,
    }))
    .filter((period: Period) => {
      return (
        period.startedAt >= findPeriodsSince ||
        !period.endedAt ||
        period.endedAt >= findPeriodsSince
      );
    });
}

function filterDowntimePeriods(periods: Period[]): Period[] {
  return periods.filter((period) => period.status === 'down');
}

function splitPeriodsInBetweenDays(periods: Period[]): Period[] {
  const result: Period[] = [];

  for (const period of periods) {
    if (!period.endedAt || isSameDay(period.startedAt, period.endedAt)) {
      result.push(period);
    } else {
      result.push({
        status: period.status,
        startedAt: period.startedAt,
        endedAt: inUtc(endOfDay(period.startedAt)),
      });
      result.push({
        status: period.status,
        startedAt: inUtc(startOfDay(period.endedAt)),
        endedAt: period.endedAt,
      });
    }
  }

  return result;
}

function sumOfDowntimeInSeconds(periods: Period[]): number {
  return periods.reduce(
    (acc, period) =>
      acc +
      // A downtime that continues has no end date: count it until now.
      differenceInSeconds(period.endedAt || new Date(), period.startedAt),
    0,
  );
}

function calculateDowntimesPerDay(periods: Period[]) {
  const result: Record<string, number> = {};

  for (const period of splitPeriodsInBetweenDays(periods)) {
    const date = formatInTimeZone(period.startedAt, 'Etc/UTC', 'yyyy-MM-dd');
    if (!result[date]) result[date] = 0;
    result[date] += differenceInSeconds(
      period.endedAt || new Date(),
      period.startedAt,
    );
  }

  return Object.entries(result).map(([date, downtime]) => ({ date, downtime }));
}

async function getStats(days: number) {
  // One time budget for all the checks together. When it ends, the checks that
  // are not done stop immediately and become `unknown`.
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`time budget of ${TOTAL_BUDGET_IN_MS} ms ran out`),
      ),
    TOTAL_BUDGET_IN_MS,
  );
  const budget: Budget = {
    signal: controller.signal,
    endsAt: Date.now() + TOTAL_BUDGET_IN_MS,
    rateLimiter: createRateLimiter(REQUEST_INTERVAL_IN_MS),
  };

  // Put all the checks in one flat list, then do them a few at a time.
  const checks = components.flatMap(({ id: componentId, checks }) =>
    Object.entries(checks).map(([regionId, checkId]) => ({
      componentId,
      regionId,
      checkId,
    })),
  );

  const results = await pMap(
    checks,
    async ({ componentId, regionId, checkId }) => {
      // A check that fails must not stop the checks of the other components.
      const allPeriods = await getPeriods(checkId, days, budget).catch(
        (error) => {
          console.error(
            `StatusCake check ${checkId} (${componentId}/${regionId}) failed: ${error.message}`,
          );
          return null;
        },
      );
      const downtimePeriods = filterDowntimePeriods(allPeriods ?? []);

      return {
        componentId,
        region: {
          id: regionId,
          // Show a check that failed as `unknown`, not as an outage: a
          // StatusCake problem is not a DatoCMS problem, and this page must
          // not report a false outage.
          status: allPeriods ? allPeriods[0]?.status || 'up' : 'unknown',
          outagesPerDay: calculateDowntimesPerDay(downtimePeriods),
        },
        totalDowntime: sumOfDowntimeInSeconds(downtimePeriods),
      };
    },
    { concurrency: MAX_PARALLEL_REQUESTS },
  ).finally(() => clearTimeout(timer));

  return components.map(({ id }) => {
    const componentResults = results.filter(
      (result) => result.componentId === id,
    );
    const regions = componentResults.map((result) => result.region);
    const knownRegions = regions.filter(
      (region) => region.status !== 'unknown',
    );
    const problematicRegion = knownRegions.find(
      (region) => region.status !== 'up',
    );

    return {
      id,
      status:
        problematicRegion?.status ??
        (knownRegions.length > 0 ? 'up' : 'unknown'),
      regions,
      totalDowntime: Math.max(
        ...componentResults.map((result) => result.totalDowntime),
        0,
      ),
    };
  });
}

/**
 * A JSON reply. `cdnLifetime`, such as `s-maxage=300`, keeps it in the Netlify
 * CDN; `null` keeps it out of every cache.
 */
function jsonResponse(
  body: unknown,
  status: number,
  cdnLifetime: string | null,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      // Only `days` makes a new cache entry: other query parameters get the
      // same cached reply, and do not start a new group of StatusCake requests.
      'Netlify-Vary': 'query=days',
      ...(cdnLifetime
        ? {
            'Cache-Control': `public, ${cdnLifetime}`,
            // `durable` shares one copy between all the edge nodes, so that
            // each node does not ask StatusCake for the same data again.
            'Netlify-CDN-Cache-Control': `public, durable, ${cdnLifetime}`,
          }
        : { 'Cache-Control': 'no-store' }),
    },
  });
}

export const GET: APIRoute = async ({ request }) => {
  const missing = missingVars({ STATUSCAKE_API_TOKEN });
  if (missing.length > 0) {
    return notConfigured(missing);
  }

  // The CDN keys the cache on the URL as the visitor wrote it: each spelling,
  // such as `/api/component-statu%73` or `?days=%36%30`, would make a new
  // entry. Astro's `url` is decoded; `request.url` is not.
  const url = new URL(request.url);
  if (url.pathname !== '/api/component-status') {
    return jsonResponse(
      { error: 'Ask for /api/component-status?days=60' },
      400,
      null,
    );
  }

  // A second `days` would make a new cache entry too.
  const daysParams = url.search
    .slice(1)
    .split('&')
    .filter((param) => param.split('=')[0] === 'days');
  // Compare the raw text: an encoded value or a sign would make a new cache
  // entry.
  const days =
    daysParams.length === 1
      ? ACCEPTED_DAYS.find((value) => daysParams[0] === `days=${value}`)
      : undefined;
  if (days === undefined) {
    return jsonResponse(
      {
        error: `Ask for ${ACCEPTED_DAYS.map((value) => `?days=${value}`).join(' or ')}`,
      },
      400,
      null,
    );
  }

  const ignored = [...new Set(url.searchParams.keys())].filter(
    (name) => name !== 'days',
  );
  if (ignored.length > 0) {
    // JSON keeps a name that a visitor sent with a line break on one line.
    console.warn(`Ignored query parameters: ${JSON.stringify(ignored)}`);
  }

  const body = await getStats(days);

  // No check gave data at all: tell the client, and do not keep this reply in
  // the CDN.
  if (body.every((component) => component.status === 'unknown')) {
    return jsonResponse(
      { error: 'StatusCake gave no data for any check' },
      503,
      null,
    );
  }

  const isComplete = body.every((component) =>
    component.regions.every((region) => region.status !== 'unknown'),
  );

  // Keep the reply in the CDN, because each visitor must not start a new group
  // of 11 StatusCake requests. Data that is not complete stays for less time,
  // so that it goes away quickly.
  return jsonResponse(
    body,
    200,
    isComplete ? 's-maxage=300, stale-while-revalidate=600' : 's-maxage=60',
  );
};
