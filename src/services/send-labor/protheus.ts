import { format, parse } from 'date-fns';
import { z } from 'zod';
import { ENV } from '../../env';
import { httpJson } from '../../utils/http';
import { getSqlServerClient, mssql } from '../../utils/sqlServer';

// ----------------------------------------------------------------------

export type Interval = { start: Date; end: Date };

/** Labor line of the O.S.; end null = started and not finished yet. */
export type LaborLine = { start: Date; end: Date | null };

export type OrderState = {
  plano: string;
  situaca: string;
  termino: string;
};

const WsResponseSchema = z.object({
  ok: z.boolean(),
  codigo: z.number().optional(),
  erro: z.string().optional(),
  erros: z.array(z.string()).optional(),
  apontamentos: z
    .array(z.object({ recno: z.number().optional() }).loose())
    .optional(),
});

export type WsResponse = z.infer<typeof WsResponseSchema>;

// ----------------------------------------------------------------------

/** Current state of the O.S. (it may have been closed since phase 2). */
export const getOrderState = async ({
  filial,
  ordem,
}: {
  filial: string;
  ordem: string;
}): Promise<OrderState | null> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('filial', mssql.VarChar(8), filial);
  request.input('ordem', mssql.VarChar(16), ordem);
  const result = await request.query<OrderState>(`
    SELECT TOP 1 RTRIM(TJ_PLANO) AS plano, TJ_SITUACA AS situaca, TJ_TERMINO AS termino
    FROM PROTHEUS.dbo.STJ010
    WHERE D_E_L_E_T_ = ' ' AND RTRIM(TJ_FILIAL) = @filial AND RTRIM(TJ_ORDEM) = @ordem
    ORDER BY TJ_PLANO
  `);
  return result.recordset[0] ?? null;
};

/** Labor lines of the employee in the O.S. (by hand or by the bot). */
export const getOrderLabor = async ({
  filial,
  ordem,
  codfunc,
}: {
  filial: string;
  ordem: string;
  codfunc: string;
}): Promise<LaborLine[]> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('filial', mssql.VarChar(8), filial);
  request.input('ordem', mssql.VarChar(16), ordem);
  request.input('codfunc', mssql.VarChar(16), codfunc);
  const result = await request.query<{
    dtini: string;
    hoini: string;
    dtfim: string;
    hofim: string;
  }>(`
    SELECT TL_DTINICI AS dtini, TL_HOINICI AS hoini, TL_DTFIM AS dtfim, TL_HOFIM AS hofim
    FROM PROTHEUS.dbo.STL010
    WHERE D_E_L_E_T_ = ' ' AND TL_TIPOREG = 'M'
      AND RTRIM(TL_FILIAL) = @filial AND RTRIM(TL_ORDEM) = @ordem
      AND RTRIM(TL_CODIGO) = @codfunc
  `);
  return result.recordset.map((row) => {
    const start = parseProtheus(row.dtini, row.hoini);
    const end = parseProtheus(row.dtfim, row.hofim);
    return { start, end: end > start ? end : null }; // blank → Invalid Date → null
  });
};

/**
 * Another open O.S. where the employee started and did not finish yet. While
 * it exists nothing else is sent for the employee: the WS accepts a whole line
 * of a second O.S., and then refuses the end of the first one (conflict).
 */
export const getOtherOpenLabor = async ({
  filial,
  ordem,
  codfunc,
}: {
  filial: string;
  ordem: string;
  codfunc: string;
}): Promise<string | null> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('filial', mssql.VarChar(8), filial);
  request.input('ordem', mssql.VarChar(16), ordem);
  request.input('codfunc', mssql.VarChar(16), codfunc);
  const result = await request.query<{ ordem: string }>(`
    SELECT TOP 1 RTRIM(TL.TL_ORDEM) AS ordem
    FROM PROTHEUS.dbo.STL010 TL
    JOIN PROTHEUS.dbo.STJ010 TJ
      ON TJ.TJ_FILIAL = TL.TL_FILIAL AND TJ.TJ_ORDEM = TL.TL_ORDEM
     AND TJ.TJ_PLANO = TL.TL_PLANO AND TJ.D_E_L_E_T_ = ' '
    WHERE TL.D_E_L_E_T_ = ' ' AND TL.TL_TIPOREG = 'M' AND TL.TL_REPFIM = 'N'
      AND RTRIM(TL.TL_CODIGO) = @codfunc AND RTRIM(TL.TL_FILIAL) = @filial
      AND RTRIM(TL.TL_ORDEM) <> @ordem
      AND TJ.TJ_SITUACA = 'L' AND TJ.TJ_TERMINO <> 'S'
    ORDER BY TL.TL_DTINICI, TL.TL_HOINICI
  `);
  return result.recordset[0]?.ordem ?? null;
};

/**
 * Labor intervals of the employee around the day (STL open O.S. + STT closed
 * ones). The WS refuses overlapping hours of the same employee, so the bot
 * shifts the minute like the manual process does.
 */
export const getEmployeeIntervals = async ({
  codfunc,
  around,
}: {
  codfunc: string;
  around: Date;
}): Promise<Interval[]> => {
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('codfunc', mssql.VarChar(16), codfunc);
  request.input(
    'from',
    mssql.VarChar(8),
    format(around.getTime() - 86_400_000, 'yyyyMMdd'),
  );
  request.input(
    'to',
    mssql.VarChar(8),
    format(around.getTime() + 86_400_000, 'yyyyMMdd'),
  );
  const result = await request.query<{
    dtini: string;
    hoini: string;
    dtfim: string;
    hofim: string;
  }>(`
    SELECT TL_DTINICI AS dtini, TL_HOINICI AS hoini, TL_DTFIM AS dtfim, TL_HOFIM AS hofim
    FROM PROTHEUS.dbo.STL010
    WHERE D_E_L_E_T_ = ' ' AND TL_TIPOREG = 'M' AND RTRIM(TL_CODIGO) = @codfunc
      AND TL_DTINICI BETWEEN @from AND @to
    UNION ALL
    SELECT TT_DTINICI, TT_HOINICI, TT_DTFIM, TT_HOFIM
    FROM PROTHEUS.dbo.STT010
    WHERE D_E_L_E_T_ = ' ' AND TT_TIPOREG = 'M' AND RTRIM(TT_CODIGO) = @codfunc
      AND TT_DTINICI BETWEEN @from AND @to
  `);

  return result.recordset
    .map((row) => ({
      start: parseProtheus(row.dtini, row.hoini),
      end: parseProtheus(row.dtfim, row.hofim),
    }))
    .filter(
      (i) => !Number.isNaN(i.start.getTime()) && !Number.isNaN(i.end.getTime()),
    );
};

// ----------------------------------------------------------------------

/**
 * POST {PROTHEUS_REST_URL}/{PROTHEUS_LABOR_PATH}. The WS answers HTTP 2xx with ok true/false.
 * - only start: opens the labor line ("iniciado");
 * - only end: completes the open line of the employee in the O.S.;
 * - both: writes the whole line (there was no start line);
 * - none, with closeOrder: only closes the O.S. (the labor is already written).
 * closeOrder closes the whole O.S., not only the labor.
 */
export const sendLaborToWs = async ({
  ordem,
  plano,
  codfunc,
  start,
  end,
  closeOrder,
}: {
  ordem: string;
  plano: string;
  codfunc: string;
  start?: Date;
  end?: Date;
  closeOrder?: boolean;
}): Promise<{ request: unknown; response: WsResponse }> => {
  const request = {
    ordem,
    plano,
    ...((end || closeOrder) && { encerrarOS: closeOrder ?? false }),
    apontamentos: [
      {
        funcionario: codfunc,
        ...(start && {
          tarefa: '0',
          dataInicio: format(start, 'yyyy-MM-dd'),
          horaInicio: format(start, 'HH:mm'),
          observacao: ENV.LABOR_NOTE,
        }),
        ...(end && {
          dataFim: format(end, 'yyyy-MM-dd'),
          horaFim: format(end, 'HH:mm'),
        }),
        ...(start && end && { usaCalendario: 'N' }),
      },
    ],
  };

  const auth = Buffer.from(
    `${ENV.PROTHEUS_REST_USER}:${ENV.PROTHEUS_REST_PASSWORD}`,
  ).toString('base64');

  const response = WsResponseSchema.parse(
    await httpJson({
      url: `${ENV.PROTHEUS_REST_URL}/${ENV.PROTHEUS_LABOR_PATH}`,
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        tenantId: ENV.PROTHEUS_TENANT_ID,
      },
      body: request,
      timeoutMs: 60_000,
      // a retry after a timeout could write twice: planEntry covers the next run
      retries: 0,
    }),
  );
  return { request, response };
};

// ----------------------------------------------------------------------

/** Protheus date (yyyyMMdd) + hour (HH:mm), local time (TZ of the process) */
const parseProtheus = (date: string, hour: string) =>
  parse(`${date.trim()} ${hour.trim()}`, 'yyyyMMdd HH:mm', new Date());
