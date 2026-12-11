import { ENV } from '../../env';
import { FluxuError } from '../../utils/error';
import { getSqlServerClient, mssql } from '../../utils/sqlServer';
import { SyncMessage } from '../../utils/syncClient';
import { DB_SCHEMA } from '../common';

// ----------------------------------------------------------------------

// re-read a margin before the last saved message: a message that reached
// Sync late (media still processing, reconnect) is not lost. Duplicates are
// absorbed by the MERGE on sync_message_id.
const OVERLAP_MS = 30 * 60_000;

// SQL Server accepts at most 2100 parameters per request
const UPSERT_CHUNK_SIZE = 100;

// ----------------------------------------------------------------------

export type GroupMessage = {
  sync_message_id: string;
  conversation_id: string;
  wamid: string | null;
  content_type: string;
  text: string | null;
  sender_name: string | null;
  sender_phone: string | null;
  file_id: string | null;
  mime_type: string | null;
  is_deleted: boolean;
  sent_at: Date;
};

export const parseMessage = (raw: SyncMessage): GroupMessage => ({
  sync_message_id: raw.id,
  conversation_id: raw.conversation_id,
  wamid: raw.external_id ?? null,
  content_type: raw.content_type,
  text: raw.text?.trim() || null,
  sender_name: raw.sender?.name?.trim() || null,
  sender_phone: raw.sender?.phone_number ?? null,
  file_id: raw.media?.file_id ?? null,
  mime_type: raw.media?.mime_type ?? null,
  is_deleted: raw.is_deleted ?? false,
  sent_at: new Date(raw.created_at),
});

// ----------------------------------------------------------------------

/** Where to resume: last saved message minus the overlap, or the backfill. */
export const getSinceDate = async (conversationId: string): Promise<Date> => {
  const client = await getSqlServerClient();
  const result = await client
    .request()
    .input('conversation_id', mssql.NVarChar(64), conversationId).query<{
    last_sent_at: Date | null;
  }>(`
      SELECT MAX(sent_at) AS last_sent_at
      FROM INTEGRATION.${DB_SCHEMA}.group_message
      WHERE conversation_id = @conversation_id
    `);

  const last = result.recordset[0]?.last_sent_at;
  if (last) return new Date(last.getTime() - OVERLAP_MS);

  return new Date(Date.now() - ENV.SYNC_BACKFILL_DAYS * 24 * 60 * 60_000);
};

// ----------------------------------------------------------------------

/**
 * Inserts new messages and refreshes the mutable fields of known ones (media
 * that finished processing, edit, delete). Processing columns (plate, status)
 * are never touched here.
 */
export const upsertMessages = async (
  messages: GroupMessage[],
): Promise<void> => {
  if (messages.length === 0) return;

  const client = await getSqlServerClient();
  const transaction = new mssql.Transaction(client);
  await transaction.begin();

  try {
    for (let start = 0; start < messages.length; start += UPSERT_CHUNK_SIZE) {
      const chunk = messages.slice(start, start + UPSERT_CHUNK_SIZE);
      const request = new mssql.Request(transaction);

      const merges = chunk
        .map((item, i) => {
          const p = `p${i}`;
          request.input(`${p}_id`, mssql.NVarChar(64), item.sync_message_id);
          request.input(`${p}_conv`, mssql.NVarChar(64), item.conversation_id);
          request.input(`${p}_wamid`, mssql.NVarChar(128), item.wamid);
          request.input(`${p}_type`, mssql.NVarChar(32), item.content_type);
          request.input(`${p}_text`, mssql.NVarChar(mssql.MAX), item.text);
          request.input(`${p}_sname`, mssql.NVarChar(256), item.sender_name);
          request.input(`${p}_sphone`, mssql.NVarChar(32), item.sender_phone);
          request.input(`${p}_file`, mssql.NVarChar(64), item.file_id);
          request.input(`${p}_mime`, mssql.NVarChar(128), item.mime_type);
          request.input(`${p}_del`, mssql.Bit, item.is_deleted);
          request.input(`${p}_sent`, mssql.DateTime2, item.sent_at);
          return `
            MERGE INTEGRATION.${DB_SCHEMA}.group_message AS target
            USING (SELECT @${p}_id AS sync_message_id) AS source
              ON target.sync_message_id = source.sync_message_id
            WHEN MATCHED THEN
              UPDATE SET
                text       = @${p}_text,
                file_id    = @${p}_file,
                mime_type  = @${p}_mime,
                is_deleted = @${p}_del,
                synced_at  = GETDATE()
            WHEN NOT MATCHED THEN
              INSERT (sync_message_id, conversation_id, wamid, content_type, text,
                      sender_name, sender_phone, file_id, mime_type, is_deleted, sent_at)
              VALUES (@${p}_id, @${p}_conv, @${p}_wamid, @${p}_type, @${p}_text,
                      @${p}_sname, @${p}_sphone, @${p}_file, @${p}_mime, @${p}_del, @${p}_sent);`;
        })
        .join('\n');

      await request.query(merges);
    }

    await transaction.commit();
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // transaction may already be aborted by SQL Server
    }
    throw new FluxuError({
      status: 500,
      message: '(upsertMessages) Could not save the messages.',
      error,
    });
  }
};
