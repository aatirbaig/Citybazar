import { AppError } from '../common/errors';

/** Small fixed-window limiter for sensitive endpoints (per-process; use Redis when horizontally scaled). */
export class RateLimiter {
  private hits = new Map<string, { n: number; resetAt: number }>();
  constructor(private readonly max: number, private readonly windowMs: number) {}
  check(key: string) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.resetAt < now) { this.hits.set(key, { n: 1, resetAt: now + this.windowMs }); return; }
    if (++h.n > this.max) throw new AppError(429, 'RATE_LIMITED', 'Too many requests; try again later');
  }
}
