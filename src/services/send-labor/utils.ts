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
};

// status of labor_entry in phase 3:
//   ready   → to send (also: O.S. in use / WS down, retried on the next run)
//   sent    → written in the STL (response has the recno)
//   skipped → the O.S. already had labor of codfunc
//   error   → refused by the WS or O.S. no longer open: needs a human
export type EntryStatus = 'ready' | 'sent' | 'skipped' | 'error';

// ----------------------------------------------------------------------

export const listReadyEntries = async (): Promise<ReadyEntry[]> => {
  const client = await getSqlServerClient();
  const result = await client.request().query<ReadyEntry>(`
    SELECT id, plate, filial, ordem, codfunc, start_at, end_at
    FROM INTEGRATION.${DB_SCHEMA}.labor_entry
    WHERE status = 'ready'
    ORDER BY end_at, ordem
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
}: {
  id: number;
  status: EntryStatus;
  response: unknown;
  startAt?: Date;
  endAt?: Date;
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
  await request.query(`
    UPDATE INTEGRATION.${DB_SCHEMA}.labor_entry SET
      status   = @status,
      response = @response,
      start_at = COALESCE(@start_at, start_at),
      end_at   = COALESCE(@end_at, end_at),
      sent_at  = CASE WHEN @status = 'sent' THEN GETDATE() ELSE sent_at END
    WHERE id = @id
  `);
};
