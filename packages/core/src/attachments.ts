import { MAX_ATTACHMENTS_BYTES } from '@helpdesk/shared';
import { Ctx } from './db';
import { sha256 } from './crypto';
import { AppError } from './errors';

export interface UploadedFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

/** Stores files of a message; identical content shares one blob (content-addressed). */
export async function storeAttachments(ctx: Ctx, messageId: number, files: UploadedFile[]): Promise<void> {
  const total = files.reduce((s, f) => s + f.data.length, 0);
  if (total > MAX_ATTACHMENTS_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Вкладення разом більші за 10 МБ');
  for (const f of files) {
    const hash = sha256(f.data);
    await ctx.tx.$executeRaw`INSERT INTO attachment_blobs (sha256, data, size) VALUES (${hash}, ${f.data}, ${f.data.length}) ON CONFLICT DO NOTHING`;
    await ctx.tx.attachment.create({
      data: { messageId, filename: f.filename.slice(0, 255) || 'file', contentType: f.contentType.slice(0, 200) || 'application/octet-stream', size: f.data.length, sha256: hash },
    });
  }
}
