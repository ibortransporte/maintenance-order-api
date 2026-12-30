import { FluxuError } from '../../utils/error';
import { getSqlServerClient, mssql } from '../../utils/sqlServer';
import { DB_SCHEMA } from '../common';
import { EventType } from './classify';

// ----------------------------------------------------------------------

export type MessageStatus =
  'pending' | 'ignored' | 'waiting' | 'done' | 'review' | 'error';

export type PendingMessage = {
  sync_message_id: string;
  content_type: string;
  text: string | null;
  sender_name: string | null;
  sender_phone: string | null;
  file_id: string | null;
  sent_at: Date;
  status: MessageStatus;
  plate: string | null;
  plate_source: string | null;
  plate_read: string | null;
  event_type: EventType | null;
};

export type MessageUpdate = {
  status: MessageStatus;
  event_type?: EventType | null;
  plate?: string | null;
  plate_source?: string | null;
  plate_read?: string | null;
  review_reason?: string | null;
  error?: string | null;
};

export type LaborEntry = {
  end_message_id: string;
  start_message_id: string | null;
  plate: string;
  filial: string;
  ordem: string;
  codfunc: string;
  start_at: Date;
  end_at: Date;
  status: 'ready' | 'skipped';
};

// ----------------------------------------------------------------------

/** pending + waiting (end events still looking for an O.S.), oldest first */
export const listMessagesToProcess = async (
  from: Date | null,
): Promise<PendingMessage[]> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('from', mssql.DateTime2, from ?? new Date(0));
  const result = await request.query<PendingMessage>(`
    SELECT sync_message_id, content_type, text, sender_name, sender_phone, file_id, sent_at,
           status, plate, plate_source, plate_read, event_type
    FROM INTEGRATION.${DB_SCHEMA}.group_message
    WHERE status IN ('pending', 'waiting') AND is_deleted = 0 AND sent_at >= @from
    ORDER BY sent_at
  `);
  return result.recordset;
};

export type StartMessage = {
  sync_message_id: string;
  sent_at: Date;
  sender_name: string | null;
  sender_phone: string | null;
};

/**
 * Latest "start" of the plate before the end, inside the window, not used by
 * another labor entry yet.
 */
export const findStartMessage = async ({
  plate,
  endAt,
  windowHours,
}: {
  plate: string;
  endAt: Date;
  windowHours: number;
}): Promise<StartMessage | null> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('plate', mssql.NVarChar(16), plate);
  request.input('end', mssql.DateTime2, endAt);
  request.input(
    'start',
    mssql.DateTime2,
    new Date(endAt.getTime() - windowHours * 3600_000),
  );
  const result = await request.query<StartMessage>(`
    SELECT TOP 1 gm.sync_message_id, gm.sent_at, gm.sender_name, gm.sender_phone
    FROM INTEGRATION.${DB_SCHEMA}.group_message gm
    WHERE gm.plate = @plate AND gm.event_type = 'start' AND gm.status IN ('done', 'waiting')
      AND gm.sent_at < @end AND gm.sent_at >= @start
      AND NOT EXISTS (
        SELECT 1 FROM INTEGRATION.${DB_SCHEMA}.labor_entry le
        WHERE le.start_message_id = gm.sync_message_id
      )
    ORDER BY gm.sent_at DESC
  `);
  return result.recordset[0] ?? null;
};

// ----------------------------------------------------------------------

/** The start was already paired with an end. */
export const isStartUsed = async (messageId: string): Promise<boolean> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('id', mssql.NVarChar(64), messageId);
  const result = await request.query(`
    SELECT TOP 1 1 AS found FROM INTEGRATION.${DB_SCHEMA}.labor_entry
    WHERE start_message_id = @id
  `);
  return result.recordset.length > 0;
};

/** O.S. (of the list) where the bot pointed the start of the employee. */
export const getOrdersWithBotStart = async ({
  orders,
  codfunc,
}: {
  orders: { filial: string; ordem: string }[];
  codfunc: string;
}): Promise<Set<string>> => {
  if (orders.length === 0) return new Set();

  const client = await getSqlServerClient();
  const request = client.request();
  request.input('codfunc', mssql.NVarChar(16), codfunc);
  const conditions = orders.map((order, i) => {
    request.input(`f${i}`, mssql.NVarChar(8), order.filial);
    request.input(`o${i}`, mssql.NVarChar(16), order.ordem);
    return `(le.filial = @f${i} AND le.ordem = @o${i})`;
  });
  const result = await request.query<{ ordem: string }>(`
    SELECT DISTINCT le.ordem
    FROM INTEGRATION.${DB_SCHEMA}.labor_entry le
    JOIN INTEGRATION.${DB_SCHEMA}.group_message gm
      ON gm.sync_message_id = le.end_message_id AND gm.event_type = 'start'
    WHERE le.codfunc = @codfunc AND le.status IN ('ready', 'sent')
      AND (${conditions.join(' OR ')})
  `);
  return new Set(result.recordset.map((row) => row.ordem));
};

// ----------------------------------------------------------------------

/** Updates the message and inserts its labor entries in one transaction. */
export const saveResult = async ({
  messageId,
  update,
  entries = [],
}: {
  messageId: string;
  update: MessageUpdate;
  entries?: LaborEntry[];
}): Promise<void> => {
  const client = await getSqlServerClient();
  const transaction = new mssql.Transaction(client);
  await transaction.begin();

  try {
    for (const entry of entries) {
      const request = new mssql.Request(transaction);
      request.input('end_id', mssql.NVarChar(64), entry.end_message_id);
      request.input('start_id', mssql.NVarChar(64), entry.start_message_id);
      request.input('plate', mssql.NVarChar(16), entry.plate);
      request.input('filial', mssql.NVarChar(8), entry.filial);
      request.input('ordem', mssql.NVarChar(16), entry.ordem);
      request.input('codfunc', mssql.NVarChar(16), entry.codfunc);
      request.input('start_at', mssql.DateTime2, entry.start_at);
      request.input('end_at', mssql.DateTime2, entry.end_at);
      request.input('status', mssql.NVarChar(16), entry.status);
      // the unique (end_message_id, ordem) makes a re-run harmless
      await request.query(`
        IF NOT EXISTS (
          SELECT 1 FROM INTEGRATION.${DB_SCHEMA}.labor_entry
          WHERE end_message_id = @end_id AND ordem = @ordem
        )
        INSERT INTO INTEGRATION.${DB_SCHEMA}.labor_entry
          (end_message_id, start_message_id, plate, filial, ordem, codfunc, start_at, end_at, status)
        VALUES (@end_id, @start_id, @plate, @filial, @ordem, @codfunc, @start_at, @end_at, @status)
      `);
    }

    const request = new mssql.Request(transaction);
    request.input('id', mssql.NVarChar(64), messageId);
    request.input('status', mssql.NVarChar(32), update.status);
    request.input('event_type', mssql.NVarChar(16), update.event_type ?? null);
    request.input('plate', mssql.NVarChar(16), update.plate ?? null);
    request.input(
      'plate_source',
      mssql.NVarChar(16),
      update.plate_source ?? null,
    );
    request.input(
      'plate_read',
      mssql.NVarChar(16),
      update.plate_read?.slice(0, 16) ?? null,
    );
    request.input(
      'review_reason',
      mssql.NVarChar(256),
      update.review_reason?.slice(0, 256) ?? null,
    );
    request.input('error', mssql.NVarChar(mssql.MAX), update.error ?? null);
    await request.query(`
      UPDATE INTEGRATION.${DB_SCHEMA}.group_message SET
        status        = @status,
        event_type    = @event_type,
        plate         = @plate,
        plate_source  = @plate_source,
        plate_read    = @plate_read,
        review_reason = @review_reason,
        error         = @error,
        processed_at  = GETDATE()
      WHERE sync_message_id = @id
    `);

    await transaction.commit();
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // transaction may already be aborted by SQL Server
    }
    throw new FluxuError({
      status: 500,
      message: `(saveResult) Could not save message ${messageId}.`,
      error,
    });
  }
};
