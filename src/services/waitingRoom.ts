import { randomUUID } from 'node:crypto';
import { redis } from '../infra/redis';
import { config } from '../config';

const JOIN_SCRIPT = `
  local existing = redis.call('GET', KEYS[2])
  if existing then return existing end
  local seq = redis.call('INCR', KEYS[3])
  local member = ARGV[1] .. ':' .. ARGV[2]
  redis.call('ZADD', KEYS[1], seq, member)
  redis.call('SET', KEYS[2], member, 'EX', 3600)
  redis.call('EXPIRE', KEYS[1], 3600)
  redis.call('EXPIRE', KEYS[3], 3600)
  return member
`;

export async function joinWaitingRoom(showId: string, userId: string): Promise<Record<string, unknown>> {
  const queueKey = `waiting:${showId}`;
  const memberKey = `waiting-member:${showId}:${userId}`;
  const sequenceKey = `waiting-seq:${showId}`;
  const token = randomUUID();
  const member = String(await redis.eval(JOIN_SCRIPT, 3, queueKey, memberKey, sequenceKey, userId, token));
  return waitingStatus(showId, userId, member);
}

async function waitingStatus(showId: string, userId: string, member: string): Promise<Record<string, unknown>> {
  const rank = await redis.zrank(`waiting:${showId}`, member);
  if (rank === null) return { showId, userId, state: 'EXPIRED' };
  const position = rank + 1;
  const admitted = rank < config.waitingRoomCapacity;
  return { showId, userId, state: admitted ? 'ADMITTED' : 'WAITING', position, estimatedWaitSeconds: admitted ? 0 : Math.ceil((position - config.waitingRoomCapacity) / 20) * 60 };
}

export async function checkWaitingRoom(showId: string, userId: string): Promise<Record<string, unknown>> {
  const member = await redis.get(`waiting-member:${showId}:${userId}`);
  if (!member) return { showId, userId, state: 'NOT_JOINED' };
  return waitingStatus(showId, userId, member);
}

export async function assertAdmitted(showId: string, userId: string): Promise<void> {
  const member = await redis.get(`waiting-member:${showId}:${userId}`);
  if (!member) throw new Error('WAITING_ROOM_REQUIRED');
  const rank = await redis.zrank(`waiting:${showId}`, member);
  if (rank === null || rank >= config.waitingRoomCapacity) throw new Error('WAITING_ROOM_NOT_ADMITTED');
}
