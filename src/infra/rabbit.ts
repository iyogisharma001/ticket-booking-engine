import amqp, { ChannelModel, ConfirmChannel } from 'amqplib';
import { config } from '../config';

let connection: ChannelModel | undefined;
let channel: ConfirmChannel | undefined;
export const EVENTS_QUEUE = 'booking.events';

export async function getChannel(): Promise<ConfirmChannel> {
  if (channel) return channel;
  const current = await amqp.connect(config.amqpUrl);
  connection = current;
  current.on('close', () => { connection = undefined; channel = undefined; });
  const currentChannel = await current.createConfirmChannel();
  channel = currentChannel;
  await currentChannel.assertQueue(EVENTS_QUEUE, { durable: true });
  return currentChannel;
}

export async function publishEvent(event: Record<string, unknown>): Promise<void> {
  const ch = await getChannel();
  ch.sendToQueue(EVENTS_QUEUE, Buffer.from(JSON.stringify(event)), { persistent: true, contentType: 'application/json', messageId: String(event.eventId ?? '') });
  await ch.waitForConfirms();
}
