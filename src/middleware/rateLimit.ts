import { NextFunction, Request, Response } from 'express';
import { redis } from '../infra/redis';
import { config } from '../config';

const LIMIT_SCRIPT = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
  local ttl = redis.call('TTL', KEYS[1])
  return {count, ttl}
`;
const localWindows = new Map<string, { count: number; expires: number }>();

async function increment(key: string): Promise<{ count: number; reset: number }> {
  try {
    const result = await redis.eval(LIMIT_SCRIPT, 1, key, String(config.rateWindowSeconds)) as [number, number];
    return { count: Number(result[0]), reset: Number(result[1]) };
  } catch {
    const now = Date.now();
    let entry = localWindows.get(key);
    if (!entry || entry.expires <= now) { entry = { count: 0, expires: now + config.rateWindowSeconds * 1000 }; localWindows.set(key, entry); }
    entry.count++;
    if (localWindows.size > 10_000) for (const [k, v] of localWindows) if (v.expires <= now) localWindows.delete(k);
    return { count: entry.count, reset: Math.ceil((entry.expires - now) / 1000) };
  }
}

export async function rateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = String(req.authUser?.id ?? req.header('x-user-id') ?? req.body?.userId ?? 'anonymous').slice(0, 128);
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  try {
    const [user, address] = await Promise.all([increment(`rate:user:${userId}`), increment(`rate:ip:${ip}`)]);
    res.setHeader('X-RateLimit-User-Remaining', String(Math.max(0, config.userRateMax - user.count)));
    res.setHeader('X-RateLimit-IP-Remaining', String(Math.max(0, config.ipRateMax - address.count)));
    if (user.count > config.userRateMax || address.count > config.ipRateMax) {
      res.setHeader('Retry-After', String(Math.max(user.reset, address.reset)));
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Request rate limit exceeded' } });
      return;
    }
    next();
  } catch (error) { next(error); }
}
