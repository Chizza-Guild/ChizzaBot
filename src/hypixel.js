const HYPIXEL_REQUESTS_PER_MINUTE = 300;
const HYPIXEL_MIN_INTERVAL_MS = Math.ceil(60000 / (HYPIXEL_REQUESTS_PER_MINUTE * 0.8));
const MOJANG_MIN_INTERVAL_MS = 200;
const DEFAULT_RETRIES = 6;
const DEFAULT_TIMEOUT_MS = 30000;
const BASE_BACKOFF_MS = 1500;
const MAX_BACKOFF_MS = 30000;
const MAX_COOLDOWN_MS = 60000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function backoffDelay(attempt) {
	const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
	return Math.round(base * (0.75 + Math.random() * 0.5));
}

function parseRetryAfter(header) {
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
	const date = Date.parse(header);
	if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
	return null;
}

export function redactUrl(url) {
	try {
		const parsed = new URL(url);
		for (const secret of ["key", "apiKey", "apikey"]) {
			if (parsed.searchParams.has(secret)) parsed.searchParams.set(secret, "REDACTED");
		}
		return parsed.toString();
	} catch {
		return url;
	}
}

class RateLimiter {
	constructor(name, minIntervalMs) {
		this.name = name;
		this.minIntervalMs = minIntervalMs;
		this.nextStartAt = 0;
		this.cooldownUntil = 0;
		this.queue = Promise.resolve();
		this.stats = { requests: 0, retries: 0, rateLimited: 0, failures: 0 };
	}

	wait() {
		const start = async () => {
			const now = Date.now();
			const startAt = Math.max(now, this.nextStartAt, this.cooldownUntil);
			this.nextStartAt = startAt + this.minIntervalMs;
			if (startAt > now) await sleep(startAt - now);
		};
		const slot = this.queue.then(start, start);
		this.queue = slot.then(
			() => {},
			() => {}
		);
		return slot;
	}

	penalize(ms) {
		this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + ms);
	}
}

const limiters = [];

export function getRequestStats() {
	return limiters.map(limiter => ({ service: limiter.name, ...limiter.stats }));
}

export function logRequestStats() {
	for (const limiter of limiters) {
		const { requests, retries, rateLimited, failures } = limiter.stats;
		console.log(
			`Rate limit summary [${limiter.name}] — requests: ${requests}, retries: ${retries}, 429s: ${rateLimited}, gave up: ${failures} ` +
				`(paced 1 request / ${limiter.minIntervalMs}ms = ~${Math.floor(60000 / limiter.minIntervalMs)} per minute, Hypixel cap ${HYPIXEL_REQUESTS_PER_MINUTE})`
		);
	}
}

function createLimitedFetch(limiter, defaults = {}) {
	return async function limitedFetch(url, options = {}) {
		const retries = options.retries ?? defaults.retries ?? DEFAULT_RETRIES;
		const timeoutMs = options.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const safeUrl = redactUrl(url);
		let lastStatus = null;

		for (let attempt = 0; attempt <= retries; attempt++) {
			if (attempt > 0) limiter.stats.retries++;
			await limiter.wait();
			limiter.stats.requests++;

			try {
				const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });

				if (res.ok) return res;

				lastStatus = res.status;

				if (res.status === 429) {
					limiter.stats.rateLimited++;
					const waitMs = Math.min(MAX_COOLDOWN_MS, Math.max(parseRetryAfter(res.headers.get("retry-after")) ?? 0, backoffDelay(attempt)));
					limiter.penalize(waitMs);
					console.warn(`[${limiter.name}] 429 rate limited (attempt ${attempt + 1}/${retries + 1}): ${safeUrl} — pausing ${Math.ceil(waitMs / 1000)}s`);
					continue;
				}

				if (res.status >= 500) {
					console.warn(`[${limiter.name}] Server error (attempt ${attempt + 1}/${retries + 1}): ${safeUrl} — status ${res.status}`);
					if (attempt < retries) await sleep(backoffDelay(attempt));
					continue;
				}

				console.warn(`[${limiter.name}] Request rejected, not retryable: ${safeUrl} — status ${res.status}`);
				limiter.stats.failures++;
				return null;
			} catch (err) {
				lastStatus = err.name === "TimeoutError" ? `timeout after ${timeoutMs}ms` : err.message;
				console.warn(`[${limiter.name}] Request error (attempt ${attempt + 1}/${retries + 1}): ${safeUrl} — ${lastStatus}`);
				if (attempt < retries) await sleep(backoffDelay(attempt));
			}
		}

		limiter.stats.failures++;
		console.warn(`[${limiter.name}] Giving up after ${retries + 1} attempts: ${safeUrl}${lastStatus ? ` — last status: ${lastStatus}` : ""}`);
		return null;
	};
}

export const hypixelLimiter = new RateLimiter("Hypixel", HYPIXEL_MIN_INTERVAL_MS);
export const mojangLimiter = new RateLimiter("Mojang", MOJANG_MIN_INTERVAL_MS);

limiters.push(hypixelLimiter, mojangLimiter);

// The retry wrapper only covers obtaining the Response object. Reading the body can still
// fail mid-stream when Hypixel drops a large connection, and that error used to escape the
// member loop and silently drop that player for the whole run.
export async function readJson(res) {
	if (!res) return null;
	try {
		return await res.json();
	} catch (err) {
		console.warn(`[fetch] Could not read JSON body: ${err.message}`);
		return null;
	}
}

export const hypixelFetch = createLimitedFetch(hypixelLimiter);
export const mojangFetch = createLimitedFetch(mojangLimiter, { retries: 4 });
