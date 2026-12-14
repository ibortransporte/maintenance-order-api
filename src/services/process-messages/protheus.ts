import { format } from 'date-fns';
import { getSqlServerClient, mssql } from '../../utils/sqlServer';

// ----------------------------------------------------------------------

// Read-only queries on Protheus (MNT). Writing goes through the WS ExecAuto
// (phase 3) — never UPDATE/INSERT here: the X3_VALID of STL only run there.
// NOLOCK: a long Protheus transaction (e.g. O.S. closed in batch) locks STJ010
// for minutes and the classification timed out. send-labor rechecks the O.S.
// with committed reads before writing.

export type OpenOrder = { filial: string; ordem: string };

// ----------------------------------------------------------------------

/** plate → asset codes (T9_CODBEM). A plate may belong to more than one asset. */
export const getFleet = async (): Promise<Map<string, string[]>> => {
  const client = await getSqlServerClient();
  const result = await client.request().query<{
    plate: string;
    codbem: string;
  }>(`
    SELECT RTRIM(T9_PLACA) AS plate, RTRIM(T9_CODBEM) AS codbem
    FROM PROTHEUS.dbo.ST9010 WITH (NOLOCK)
    WHERE D_E_L_E_T_ = ' ' AND RTRIM(T9_PLACA) <> ''
  `);

  const fleet = new Map<string, string[]>();
  for (const row of result.recordset) {
    const plate = row.plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    fleet.set(plate, [...(fleet.get(plate) ?? []), row.codbem]);
  }
  return fleet;
};

/**
 * Open (released, TJ_SITUACA = L, as the WS requires) O.S. of the service (PV0001) for the assets, created up to the day of
 * the event. The Treviso plate often has 2 open PV0001 and the manual process
 * points both, so all of them are returned.
 */
export const getOpenOrders = async ({
  codbens,
  service,
  until,
}: {
  codbens: string[];
  service: string;
  until: Date;
}): Promise<OpenOrder[]> => {
  if (codbens.length === 0) return [];

  const client = await getSqlServerClient();
  const request = client.request();
  request.input('service', mssql.VarChar(16), service);
  request.input('until', mssql.VarChar(8), format(until, 'yyyyMMdd'));
  const params = codbens.map((codbem, i) => {
    request.input(`b${i}`, mssql.VarChar(32), codbem);
    return `@b${i}`;
  });

  const result = await request.query<OpenOrder>(`
    SELECT RTRIM(TJ_FILIAL) AS filial, RTRIM(TJ_ORDEM) AS ordem
    FROM PROTHEUS.dbo.STJ010 WITH (NOLOCK)
    WHERE D_E_L_E_T_ = ' '
      AND RTRIM(TJ_CODBEM) IN (${params.join(', ')})
      AND RTRIM(TJ_SERVICO) = @service
      AND TJ_TERMINO <> 'S'
      AND TJ_SITUACA = 'L'
      AND TJ_DTORIGI <= @until
    ORDER BY TJ_ORDEM
  `);
  return result.recordset;
};

/** O.S. (of the list) that already have a labor entry of the employee. */
export const getOrdersWithLabor = async ({
  orders,
  codfunc,
}: {
  orders: OpenOrder[];
  codfunc: string;
}): Promise<Set<string>> => {
  if (orders.length === 0) return new Set();

  const client = await getSqlServerClient();
  const request = client.request();
  request.input('codfunc', mssql.VarChar(16), codfunc);
  const conditions = orders.map((order, i) => {
    request.input(`f${i}`, mssql.VarChar(8), order.filial);
    request.input(`o${i}`, mssql.VarChar(16), order.ordem);
    return `(RTRIM(TL_FILIAL) = @f${i} AND RTRIM(TL_ORDEM) = @o${i})`;
  });

  const result = await request.query<{ ordem: string }>(`
    SELECT DISTINCT RTRIM(TL_ORDEM) AS ordem
    FROM PROTHEUS.dbo.STL010 WITH (NOLOCK)
    WHERE D_E_L_E_T_ = ' '
      AND TL_TIPOREG = 'M'
      AND RTRIM(TL_CODIGO) = @codfunc
      AND (${conditions.join(' OR ')})
  `);
  return new Set(result.recordset.map((row) => row.ordem));
};
