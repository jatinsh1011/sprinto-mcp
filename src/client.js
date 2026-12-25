// A small, read-only client for the Sprinto Developer API (docs.sprinto.com/api-reference).
// Two ways in, both with an `api-key` header:
//   GraphQL:  POST {base}/dev-api/graphql                                         {query, variables}
//   Execute:  POST {base}/api/external/schema/queries/<queryName>/execute       {args}
// The API allows 10 requests a minute (Pagination page, vendor export cookbook), so every call goes through one limiter.
export const REGIONS = {
  us: "https://app.sprinto.com",
  eu: "https://eu.sprinto.com",
  in: "https://in.sprinto.com",
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Sliding window: at most `limit` calls in any `windowMs`. A call that finds the window full waits for the oldest
// call to leave it, but never longer than `maxWaitMs`; then it fails with the wait it would have needed, so an agent
// learns to batch its questions instead of hanging on a tool call.
export function createLimiter({ limit = 10, windowMs = 60_000, maxWaitMs = 30_000, now = Date.now, sleep } = {}) {
  const stamps = [];
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const prune = () => {
    const t = now();
    while (stamps.length && t - stamps[0] >= windowMs) stamps.shift();
  };
  return {
    limit,
    windowMs,
    left() {
      prune();
      return Math.max(0, limit - stamps.length);
    },
    async take() {
      prune();
      if (stamps.length >= limit) {
        const ms = windowMs - (now() - stamps[0]);
        if (ms > maxWaitMs) {
          throw new ApiError(429, `Sprinto allows ${limit} requests a minute and this minute's are used; ` +
            `the next one frees up in ${Math.ceil(ms / 1000)}s. Ask again then, or ask fewer, broader questions.`);
        }
        await wait(ms);
        prune();
      }
      stamps.push(now());
    },
  };
}

const READ_ONLY = /^\s*(#[^\n]*\n\s*)*(query\b|\{)/;

export function createClient({ apiKey, baseUrl = REGIONS.us, timeoutMs = 15_000, fetchImpl = fetch, limiter = createLimiter(),
                               cacheMs = 60_000, now = Date.now } = {}) {
  if (!apiKey) throw new Error("a Sprinto Developer API key is required");
  const base = baseUrl.replace(/\/+$/, "");
  const cache = new Map();

  async function post(path, body) {
    await limiter.take();
    let res;
    try {
      res = await fetchImpl(base + path, {
        method: "POST",
        headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // A timeout or a dropped connection is an error the agent sees, never an empty result.
      throw new ApiError(0, e.name === "TimeoutError" ? `Sprinto did not answer within ${timeoutMs / 1000}s` : `could not reach Sprinto: ${e.message}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new ApiError(429, `Sprinto's rate limit (10 requests a minute) was hit${after ? `; retry after ${after}s` : ""}.`);
    }
    if (!res.ok) {
      const why = data?.errors?.[0]?.message || data?.message || data?.error || text.slice(0, 200) || res.statusText;
      throw new ApiError(res.status, typeof why === "string" ? why : JSON.stringify(why));
    }
    return data;
  }

  // Answers are kept for `cacheMs`: an agent that asks the same thing twice in a conversation spends no second call.
  async function cached(key, load, ttl = cacheMs) {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.value;
    const value = await load();
    cache.set(key, { at: now(), value });
    return value;
  }

  return {
    baseUrl: base,
    callsLeft: () => limiter.left(),

    // GraphQL reads only. Errors come back with HTTP 200 ("Saved view not found", "You do not have access to vendors",
    // "first must be between 1 and 500"): they are thrown, so a failed query never reads as an empty list.
    graphql(query, variables = {}) {
      if (!READ_ONLY.test(query)) return Promise.reject(new Error("this server only reads: mutations are not sent"));
      return cached(`gql:${query}:${JSON.stringify(variables)}`, async () => {
        const body = await post("/dev-api/graphql", { query, variables });
        if (body?.errors?.length) throw new ApiError(200, body.errors.map((e) => e.message).join("; "));
        if (!body || body.data == null) throw new ApiError(200, "Sprinto returned no data");
        return body.data;
      });
    },

    // The read-only "execute" queries (Framework Health & Vendor Data APIs). `isSuccess: false` is an error too.
    execute(queryName, args = {}, { ttlMs } = {}) {
      return cached(`exec:${queryName}:${JSON.stringify(args)}`, async () => {
        const body = await post(`/api/external/schema/queries/${encodeURIComponent(queryName)}/execute`, { args });
        if (!body || body.isSuccess === false) {
          const why = body?.message || body?.error?.message || body?.error || "isSuccess was false";
          throw new ApiError(200, `${queryName}: ${typeof why === "string" ? why : JSON.stringify(why)}`);
        }
        return body.data;
      }, ttlMs);
    },
  };
}
