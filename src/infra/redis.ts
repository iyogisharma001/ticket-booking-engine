import Redis from 'ioredis';
import { config } from '../config';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: true });
redis.on('error', (error) => console.error('Redis error', error.message));

export async function connectRedis(): Promise<void> {
  if (redis.status === 'wait') await redis.connect();
}

const LOCK_SCRIPT = `
  for i, key in ipairs(KEYS) do
    local value = redis.call('GET', key)
    if value and value ~= ARGV[1] then return 0 end
  end
  for i, key in ipairs(KEYS) do redis.call('SET', key, ARGV[1], 'EX', ARGV[2]) end
  return 1
`;

const RELEASE_SCRIPT = `
  local released = 0
  for i, key in ipairs(KEYS) do
    if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key); released = released + 1 end
  end
  return released
`;

export async function lockSeats(showId: string, seatIds: string[], holdId: string, ttlSeconds: number): Promise<boolean> {
  const keys = seatIds.map((seatId) => `seat-lock:${showId}:${seatId}`);
  const result = await redis.eval(LOCK_SCRIPT, keys.length, ...keys, holdId, String(ttlSeconds));
  return Number(result) === 1;
}

export async function unlockSeats(showId: string, seatIds: string[], holdId: string): Promise<void> {
  if (!seatIds.length) return;
  const keys = seatIds.map((seatId) => `seat-lock:${showId}:${seatId}`);
  await redis.eval(RELEASE_SCRIPT, keys.length, ...keys, holdId);
}

export async function refreshSeatLocks(showId: string, seatIds: string[], holdId: string, ttlSeconds: number): Promise<boolean> {
  const keys = seatIds.map((seatId) => `seat-lock:${showId}:${seatId}`);
  const script = `
    for i, key in ipairs(KEYS) do if redis.call('GET', key) ~= ARGV[1] then return 0 end end
    for i, key in ipairs(KEYS) do redis.call('EXPIRE', key, ARGV[2]) end
    return 1
  `;
  return Number(await redis.eval(script, keys.length, ...keys, holdId, String(ttlSeconds))) === 1;
}
