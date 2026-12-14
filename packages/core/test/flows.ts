import { PrismaClient } from '@prisma/client';
import { getClockOffset, inTx, setClockOffset } from '../src/db';
import { addAgentMessage, releaseReply } from '../src/replies';
import { rules } from '../src/rules';

/** Agent reply that goes through the undo window and is released (clock moved forward by the window). */
export async function replyAndRelease(prisma: PrismaClient, ticketId: number, userId: number, body = 'Відповідь агента', setStatus?: 'waiting_customer' | 'resolved') {
  const { value: msg } = await inTx(prisma, (ctx) =>
    addAgentMessage(ctx, { ticketId, kind: 'reply', body, lastSeenMessageId: null, confirm: true, setStatus }, { kind: 'agent', userId }),
  );
  await setClockOffset(prisma, (await getClockOffset(prisma)) + rules.undoSendMs());
  const { value } = await inTx(prisma, (ctx) => releaseReply(ctx, msg.id));
  if (!value.released) throw new Error('reply was not released');
  return msg;
}
