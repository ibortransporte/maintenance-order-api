// Start → end → close against the HOMOLOGATION WS, with the client of the bot.
// Writes in PROTHEUS_H: two O.S. get labor and are closed.
//
//   PROTHEUS_REST_URL=http://192.168.2.230:8101/rest PROTHEUS_LABOR_PATH=WS_APONTAMENTO_MO \
//   TS_NODE_PROJECT=tsconfig.json npx ts-node --transpile-only src/scripts/testar-homologacao.ts

import { ENV } from '../env';
import { sendLaborToWs } from '../services/send-labor/protheus';
import { getSqlServerClient } from '../utils/sqlServer';

// ----------------------------------------------------------------------

const HOMOLOGATION_URL = 'http://192.168.2.230:8101/rest';
const CODFUNC = '1002';

type Order = { ordem: string; plano: string };

const query = async <T>(sql: string): Promise<T[]> =>
  (await (await getSqlServerClient()).request().query<T>(sql)).recordset;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

const main = async () => {
  if (ENV.PROTHEUS_REST_URL !== HOMOLOGATION_URL)
    throw new Error(`Only runs against ${HOMOLOGATION_URL}`);

  const [a, b] = await query<Order>(`
    SELECT TOP 2 RTRIM(J.TJ_ORDEM) AS ordem, RTRIM(J.TJ_PLANO) AS plano
    FROM PROTHEUS_H.dbo.STJ010 J WITH (NOLOCK)
    WHERE J.D_E_L_E_T_ = ' ' AND RTRIM(J.TJ_FILIAL) = '0101' AND RTRIM(J.TJ_SERVICO) = 'PV0001'
      AND J.TJ_SITUACA = 'L' AND J.TJ_TERMINO = 'N'
      AND NOT EXISTS (
        SELECT 1 FROM PROTHEUS_H.dbo.STL010 T WITH (NOLOCK)
        WHERE T.D_E_L_E_T_ = ' ' AND T.TL_ORDEM = J.TJ_ORDEM AND T.TL_TIPOREG = 'M'
      )
    ORDER BY J.TJ_ORDEM DESC
  `);
  if (!a || !b) throw new Error('No two open O.S. without labor');

  const show = async () => {
    const orders = `('${a.ordem}', '${b.ordem}')`;
    console.table(
      await query(`
        SELECT RTRIM(TL_ORDEM) AS ordem, TL_SEQRELA AS seq, TL_DTINICI AS dt_ini, TL_HOINICI AS h_ini,
               TL_DTFIM AS dt_fim, TL_HOFIM AS h_fim, TL_QUANTID AS qtd, TL_REPFIM AS repfim
        FROM PROTHEUS_H.dbo.STL010 WITH (NOLOCK)
        WHERE D_E_L_E_T_ = ' ' AND TL_TIPOREG = 'M' AND TL_ORDEM IN ${orders}
        ORDER BY R_E_C_N_O_`),
    );
    console.table(
      await query(`
        SELECT RTRIM(TJ_ORDEM) AS ordem, TJ_SITUACA AS situacao, TJ_TERMINO AS termino
        FROM PROTHEUS_H.dbo.STJ010 WITH (NOLOCK)
        WHERE D_E_L_E_T_ = ' ' AND TJ_ORDEM IN ${orders}`),
    );
  };

  const send = async (
    title: string,
    order: Order,
    hours: { start?: Date; end?: Date; closeOrder?: boolean },
  ) => {
    const { request, response } = await sendLaborToWs({
      ordem: order.ordem,
      plano: order.plano,
      codfunc: CODFUNC,
      ...hours,
    });
    console.info(`\n## ${title}\nENVIADO ${JSON.stringify(request)}`);
    console.info(`RETORNO ${JSON.stringify(response)}`);
    await show();
    return response.ok;
  };

  if (!(await send('1) início da A', a, { start: minutesAgo(40) }))) return;
  const together = await send('2) início da B com a A aberta', b, {
    start: minutesAgo(30),
  });
  await send('3) fim da A, sem encerrar', a, {
    end: minutesAgo(20),
    closeOrder: false,
  });
  if (
    !together &&
    !(await send('2b) início da B, A finalizada', b, { start: minutesAgo(15) }))
  )
    return;
  await send('4) fim da B, encerrando a O.S.', b, {
    end: minutesAgo(5),
    closeOrder: true,
  });
  await send('5) só encerrar a A, já finalizada', a, { closeOrder: true });
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
