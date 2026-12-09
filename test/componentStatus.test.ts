import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIContext } from 'astro';

vi.mock('astro:env/server', () => ({ STATUSCAKE_API_TOKEN: 'test-token' }));

const { GET } = await import('../src/pages/api/component-status');

const CDA_EUROPE = '6489760';
const CMA = '6489764';

type Handler = (checkId: string, call: number) => Response;

const periods = (data: unknown[]) => Response.json({ data });
const up = () => periods([{ status: 'up', created_at: '2026-01-01T00:00:00+00:00', ended_at: null }]);

const stubStatusCake = (handler: Handler) => {
  const calls: Record<string, number> = {};
  const seen: { url: string; authorization: string | null; at: number }[] = [];

  vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    const checkId = /uptime\/(\d+)\/periods/.exec(url)![1];
    calls[checkId] = (calls[checkId] ?? 0) + 1;
    seen.push({ url, authorization: new Headers(init?.headers).get('authorization'), at: Date.now() });
    return handler(checkId, calls[checkId]);
  });

  return { calls, seen };
};

/** Calls the endpoint, and runs its waits on the fake clock. */
const get = async (query = '?days=60', path = '/api/component-status') => {
  const href = `https://status.datocms.com${path}${query}`;
  // Astro gives a decoded `url`, and the request as the visitor sent it.
  const reply = GET({ url: new URL(decodeURI(href)), request: new Request(href) } as APIContext) as Promise<Response>;
  await vi.runAllTimersAsync();
  return reply;
};

/** A 429 reply as StatusCake gives it: https://developers.statuscake.com/guides/api/ratelimiting/ */
const tooManyRequests = (resetInSeconds: number) =>
  new Response('', { status: 429, headers: { 'x-ratelimit-reset': String(resetInSeconds) } });

interface Component {
  id: string;
  status: string;
  totalDowntime: number;
  regions: { id: string; status: string; outagesPerDay: { date: string; downtime: number }[] }[];
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-03T12:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('/api/component-status', () => {
  it('reports every component up, and keeps the reply for 5 minutes', async () => {
    const { seen } = stubStatusCake(up);
    const response = await get('?days=60');
    const body: Component[] = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, s-maxage=300, stale-while-revalidate=600');
    expect(response.headers.get('netlify-cdn-cache-control')).toBe('public, durable, s-maxage=300, stale-while-revalidate=600');
    expect(body.map((c) => c.id)).toEqual(['cda', 'cma', 'assets', 'administrativeAreas', 'dashboard', 'site']);
    expect(body.every((c) => c.status === 'up' && c.totalDowntime === 0)).toBe(true);
    expect(body[0].regions.map((r) => r.id)).toEqual(['asia', 'europe', 'southAmerica', 'northAmerica', 'africa', 'oceania']);
    expect(seen).toHaveLength(11);
    expect(seen.every((request) => request.authorization === 'Bearer test-token')).toBe(true);
  });

  it('makes only the region of a failed check unknown', async () => {
    stubStatusCake((checkId) => (checkId === CDA_EUROPE ? new Response('', { status: 401 }) : up()));
    const response = await get();
    const body: Component[] = await response.json();
    const cda = body.find((c) => c.id === 'cda')!;

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, s-maxage=60');
    expect(response.headers.get('netlify-cdn-cache-control')).toBe('public, durable, s-maxage=60');
    expect(cda.status).toBe('up');
    expect(cda.regions.find((r) => r.id === 'europe')?.status).toBe('unknown');
    expect(cda.regions.filter((r) => r.status === 'up')).toHaveLength(5);
    expect(body.filter((c) => c.id !== 'cda').every((c) => c.status === 'up')).toBe(true);
  });

  it('does not show a failed check as an outage', async () => {
    stubStatusCake((checkId) => (checkId === CMA ? new Response('', { status: 401 }) : up()));
    const body: Component[] = await (await get()).json();

    expect(body.find((c) => c.id === 'cma')).toMatchObject({ status: 'unknown', totalDowntime: 0 });
  });

  it('replies 503 when no check gave data', async () => {
    stubStatusCake(() => new Response('', { status: 401 }));
    const response = await get();

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('netlify-cdn-cache-control')).toBe(false);
    expect(await response.json()).toEqual({ error: 'StatusCake gave no data for any check' });
  });

  it('does not try again after an error that a new attempt cannot fix', async () => {
    const { calls } = stubStatusCake((checkId) => (checkId === CMA ? new Response('', { status: 401 }) : up()));
    await get();

    expect(calls[CMA]).toBe(1);
  });

  it('tries again after a 429', async () => {
    const { calls } = stubStatusCake((checkId, call) =>
      checkId === CMA && call === 1 ? new Response('', { status: 429 }) : up(),
    );
    const body: Component[] = await (await get()).json();

    expect(calls[CMA]).toBe(2);
    expect(body.find((c) => c.id === 'cma')?.status).toBe('up');
  });

  it('reports a downtime, per day and in total', async () => {
    const now = Date.now();
    const started = new Date(now - 3 * 60 * 60 * 1000);
    const ended = new Date(now - 2 * 60 * 60 * 1000);
    stubStatusCake((checkId) =>
      checkId === CMA
        ? periods([
            { status: 'up', created_at: ended.toISOString(), ended_at: null },
            { status: 'down', created_at: started.toISOString(), ended_at: ended.toISOString() },
          ])
        : up(),
    );
    const body: Component[] = await (await get()).json();
    const cma = body.find((c) => c.id === 'cma')!;

    expect(cma.status).toBe('up');
    expect(cma.totalDowntime).toBe(3600);
    expect(cma.regions[0].outagesPerDay.reduce((sum, day) => sum + day.downtime, 0)).toBe(3600);
  });

  it('shows a check that is down now as an outage', async () => {
    stubStatusCake((checkId) =>
      checkId === CMA
        ? periods([{ status: 'down', created_at: new Date(Date.now() - 600_000).toISOString(), ended_at: null }])
        : up(),
    );
    const body: Component[] = await (await get()).json();
    const cma = body.find((c) => c.id === 'cma')!;

    expect(cma.status).toBe('down');
    expect(cma.totalDowntime).toBeGreaterThanOrEqual(600);
  });

  it('stays under the StatusCake limit of 5 requests per second', async () => {
    const { seen } = stubStatusCake(up);
    await get();

    const starts = seen.map((request) => request.at);
    const busiestSecond = Math.max(...starts.map((start) => starts.filter((at) => at >= start && at < start + 1000).length));
    expect(busiestSecond).toBeLessThanOrEqual(4);
  });

  it('gives data for every check when StatusCake enforces its limit', async () => {
    const accepted: number[] = [];
    stubStatusCake(() => {
      const now = Date.now();
      if (accepted.filter((at) => at > now - 1000).length >= 5) return tooManyRequests(1);
      accepted.push(now);
      return up();
    });
    const response = await get();
    const body: Component[] = await response.json();

    expect(response.headers.get('cache-control')).toBe('public, s-maxage=300, stale-while-revalidate=600');
    expect(body.flatMap((c) => c.regions).every((r) => r.status === 'up')).toBe(true);
  });

  it('waits as long as x-ratelimit-reset asks before trying again', async () => {
    const { seen } = stubStatusCake((checkId, call) => (checkId === CMA && call === 1 ? tooManyRequests(2) : up()));
    const body: Component[] = await (await get()).json();
    const cmaStarts = seen.filter((request) => request.url.includes(`/uptime/${CMA}/`)).map((request) => request.at);

    expect(cmaStarts).toHaveLength(2);
    expect(cmaStarts[1] - cmaStarts[0]).toBeGreaterThanOrEqual(2000);
    expect(body.find((c) => c.id === 'cma')?.status).toBe('up');
  });

  it('stops every check at once when the rate limit resets after the time budget', async () => {
    const { calls, seen } = stubStatusCake((checkId) => (checkId === CMA ? tooManyRequests(60) : up()));
    const started = Date.now();
    const body: Component[] = await (await get()).json();
    const refusedAt = seen.find((request) => request.url.includes(`/uptime/${CMA}/`))!.at;

    expect(calls[CMA]).toBe(1);
    expect(seen.filter((request) => request.at > refusedAt)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(body.find((c) => c.id === 'cma')?.status).toBe('unknown');
  });

  it('starts no other request while StatusCake asks to wait', async () => {
    const { seen } = stubStatusCake((checkId, call) => (checkId === CMA && call === 1 ? tooManyRequests(2) : up()));
    await get();

    const refusedAt = seen.find((request) => request.url.includes(`/uptime/${CMA}/`))!.at;
    // 2 s, and a margin in case StatusCake rounded the reset down.
    expect(seen.filter((request) => request.at > refusedAt && request.at < refusedAt + 2100)).toEqual([]);
  });

  it('sends the retries through the rate limit too', async () => {
    const { seen } = stubStatusCake((_checkId, call) => (call === 1 ? new Response('', { status: 503 }) : up()));
    await get();

    const starts = seen.map((request) => request.at);
    const busiestSecond = Math.max(...starts.map((start) => starts.filter((at) => at >= start && at < start + 1000).length));
    expect(seen).toHaveLength(22);
    expect(busiestSecond).toBeLessThanOrEqual(4);
  });

  it('stops a request that hangs when the time budget of 8 s ends', async () => {
    vi.stubGlobal(
      'fetch',
      (_input: URL | string, init?: RequestInit) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
    );
    const started = Date.now();
    const response = await get();

    expect(Date.now() - started).toBeLessThanOrEqual(8000);
    expect(response.status).toBe(503);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('time budget of 8000 ms ran out'));
  });

  it('varies the CDN cache on days only, and ignores the other query parameters', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { seen } = stubStatusCake(up);
    const response = await get('?days=60&x=1&utm_source=a&x=2');

    expect(response.status).toBe(200);
    expect(response.headers.get('netlify-vary')).toBe('query=days');
    expect(seen).toHaveLength(11);
    expect(seen.every((request) => request.url.endsWith('/periods?limit=100'))).toBe(true);
    expect(warn).toHaveBeenCalledWith('Ignored query parameters: ["x","utm_source"]');
  });

  it('accepts days=1, which the status badge of www.datocms.com asks for', async () => {
    const { seen } = stubStatusCake(up);
    const response = await get('?days=1');

    expect(response.status).toBe(200);
    expect(response.headers.get('netlify-vary')).toBe('query=days');
    expect(seen).toHaveLength(11);
    expect((await response.json()).map((component: { status: string }) => component.status)).toEqual(Array(6).fill('up'));
  });

  it.each([
    ['another value', '?days=61'],
    ['no days', ''],
    ['a second days', '?days=60&days=1'],
    ['the same days two times', '?days=1&days=1'],
    ['a value that starts with an accepted value', '?days=10'],
    ['an encoded value', '?days=%36%30'],
    ['a value with a sign', '?days=+60'],
    ['a value with a second =', '?days=60='],
    ['a ; separator', '?days=60;x'],
    ['days without a value', '?days'],
  ])('refuses %s, without asking StatusCake', async (_name, query) => {
    const { seen } = stubStatusCake(up);
    const response = await get(query);

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Ask for ?days=60 or ?days=1' });
    expect(seen).toEqual([]);
  });

  it.each([
    ['an encoded letter', '/api/component-statu%73'],
    ['a trailing slash', '/api/component-status/'],
  ])('refuses a path with %s, without asking StatusCake', async (_name, path) => {
    const { seen } = stubStatusCake(up);
    const response = await get('?days=60', path);

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(seen).toEqual([]);
  });
});
