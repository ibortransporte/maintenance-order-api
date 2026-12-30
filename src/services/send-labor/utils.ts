import { getSqlServerClient, mssql } from '../../utils/sqlServer';
import { DB_SCHEMA } from '../common';

// ----------------------------------------------------------------------

export type ReadyEntry = {
  id: number;
  plate: string;
  filial: string;
  ordem: string;
  codfunc: string;
  start_at: Date;
  end_at: Date;
  /** start → "iniciado" (only the start); end → "finalizado" (the end) */
  kind: 'start' | 'end';
  /** calls to the WS that failed so far */
  attempts: number;
};

// status of labor_entry in phase 3:
//   ready   → to send, or waiting for next_attempt_at after a failure (attempts, last_error)
//   sent    → written in the STL (response has the recno)
//   skipped → the O.S. already had labor of codfunc
//   error   → refused SEND_MAX_ATTEMPTS times or O.S. no longer open: needs a human
export type EntryStatus = 'ready' | 'sent' | 'skipped' | 'error';

// ----------------------------------------------------------------------

export const listReadyEntries = async (): Promise<ReadyEntry[]> => {
  const client = await getSqlServerClient();
  const result = await client.request().query<ReadyEntry>(`
    SELECT le.id, le.plate, le.filial, le.ordem, le.codfunc, le.start_at, le.end_at,
           le.attempts,
           CASE WHEN gm.event_type = 'start' THEN 'start' ELSE 'end' END AS kind
    FROM INTEGRATION.${DB_SCHEMA}.labor_entry le
    LEFT JOIN INTEGRATION.${DB_SCHEMA}.group_message gm
      ON gm.sync_message_id = le.end_message_id
    WHERE le.status = 'ready'
      AND (le.next_attempt_at IS NULL OR le.next_attempt_at <= SYSUTCDATETIME())
    ORDER BY le.end_at, le.ordem
  `);
  return result.recordset;
};

/** start/end are saved as sent (they may have been shifted to a free minute). */
export const updateEntry = async ({
  id,
  status,
  response,
  startAt,
  endAt,
  failure,
}: {
  id: number;
  status: EntryStatus;
  response: unknown;
  startAt?: Date;
  endAt?: Date;
  /** a failed call: counts one attempt */
  failure?: { error: string; nextAttemptAt: Date | null };
}): Promise<void> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('id', mssql.Int, id);
  request.input('status', mssql.NVarChar(16), status);
  request.input(
    'response',
    mssql.NVarChar(mssql.MAX),
    JSON.stringify(response),
  );
  request.input('start_at', mssql.DateTime2, startAt ?? null);
  request.input('end_at', mssql.DateTime2, endAt ?? null);
  request.input('failed', mssql.Bit, failure ? 1 : 0);
  request.input(
    'last_error',
    mssql.NVarChar(1000),
    failure?.error.slice(0, 1000) ?? null,
  );
  request.input(
    'next_attempt_at',
    mssql.DateTime2,
    failure?.nextAttemptAt ?? null,
  );
  await request.query(`
    UPDATE INTEGRATION.${DB_SCHEMA}.labor_entry SET
      status   = @status,
      response = @response,
      start_at = COALESCE(@start_at, start_at),
      end_at   = COALESCE(@end_at, end_at),
      attempts = attempts + @failed,
      last_error      = COALESCE(@last_error, last_error),
      next_attempt_at = @next_attempt_at,
      sent_at  = CASE WHEN @status = 'sent' THEN GETDATE() ELSE sent_at END
    WHERE id = @id
  `);
};
