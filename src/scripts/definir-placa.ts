// Sets by hand the plate of a photo that neither reader got, and returns the
// message to the queue. Only messages in "error" or "review" without labor entry.
//
//   TS_NODE_PROJECT=tsconfig.json npx ts-node --transpile-only src/scripts/definir-placa.ts
//     → lists the messages waiting for a plate (last 30 days)
//   ... src/scripts/definir-placa.ts <message id> <plate>
//     → simulates: shows what the bot will do, writes nothing
//   ... src/scripts/definir-placa.ts <message id> <plate> --gravar
//     → writes; the bot in production processes it within 2 minutes
//
// Check the plate in the photo first: a wrong one points the labor in another
// truck and, with PROTHEUS_CLOSE_ORDER=true, closes its O.S. for good.

// the simulation is the real phase 2 (processOne), which must not save
process.env.PROCESS_DRY_RUN = 'true';
process.env.BOT_SAVE_JOBS = 'false';

import type { PendingMessage } from '../services/process-messages/utils';

// ----------------------------------------------------------------------

type Message = PendingMessage & { entries: number };

const main = async () => {
  const args = process.argv.slice(2);
  const save = args.includes('--gravar');
  const [id, rawPlate, ...rest] = args.filter((arg) => arg !== '--gravar');

  const { ENV } = await import('../env');
  const { DB_SCHEMA } = await import('../services/common');
  const { getSqlServerClient, mssql } = await import('../utils/sqlServer');
  const { cleanPlate, matchFleet } =
    await import('../services/process-messages/classify');
  const { getFleet } = await import('../services/process-messages/protheus');
  const { processOne } = await import('../services/process-messages');
  if (!ENV.PROCESS_DRY_RUN) throw new Error('Must run in dry run');

  const client = await getSqlServerClient();
  const table = `INTEGRATION.${DB_SCHEMA}.group_message`;

  if (!id) {
    const result = await client.request().query(`
      SELECT sync_message_id AS id, CONVERT(varchar(16), DATEADD(HOUR, -3, sent_at), 120) AS brt,
             sender_name AS quem, LEFT(text, 40) AS legenda, status, plate_read AS lido
      FROM ${table} WITH (NOLOCK)
      WHERE status IN ('error', 'review') AND plate IS NULL
        AND sent_at >= DATEADD(DAY, -30, SYSUTCDATETIME())
      ORDER BY sent_at`);
    console.table(result.recordset);
    return;
  }
  if (!rawPlate || rest.length > 0)
    throw new Error(
      'Uso: definir-placa.ts <id da mensagem> <placa> [--gravar]',
    );

  // 1) message: only one that stopped and never became a labor entry
  const request = client.request();
  request.input('id', mssql.NVarChar(64), id);
  const result = await request.query<Message>(`
    SELECT sync_message_id, content_type, text, sender_name, sender_phone, file_id, sent_at,
           status, plate, plate_source, plate_read, event_type,
           (SELECT COUNT(*) FROM INTEGRATION.${DB_SCHEMA}.labor_entry le
             WHERE le.end_message_id = @id OR le.start_message_id = @id) AS entries
    FROM ${table} WHERE sync_message_id = @id AND is_deleted = 0`);
  const message = result.recordset[0];
  if (!message) throw new Error(`Mensagem ${id} não encontrada`);
  if (message.status !== 'error' && message.status !== 'review')
    throw new Error(`Mensagem está "${message.status}", não "error"/"review"`);
  if (message.entries > 0)
    throw new Error('Mensagem já gerou apontamento: não reprocessar');

  // 2) plate: exactly as in the fleet, nothing is guessed here
  const fleet = await getFleet();
  const plate = cleanPlate(rawPlate);
  if (!fleet.has(plate)) {
    const near = matchFleet(plate, new Set(fleet.keys()));
    throw new Error(
      `Placa ${plate} não está na frota (ST9)${near ? `; seria ${near.plate}?` : ''}`,
    );
  }

  // 3) what the bot will do
  console.info(
    `Mensagem: "${message.text ?? ''}" de ${message.sender_name ?? '-'}, status ${message.status}`,
  );
  console.info(`Placa: ${message.plate ?? '(nenhuma)'} → ${plate}\nSimulação:`);
  await processOne(
    { ...message, status: 'pending', plate, plate_source: 'manual' },
    fleet,
  );
  if (!save) {
    console.info('Nada gravado. Para gravar, repita com --gravar.');
    return;
  }

  // 4) back to the queue, if nobody touched it meanwhile
  const update = client.request();
  update.input('id', mssql.NVarChar(64), id);
  update.input('status', mssql.NVarChar(32), message.status);
  update.input('plate', mssql.NVarChar(16), plate);
  const updated = await update.query(`
    UPDATE ${table} SET plate = @plate, plate_source = 'manual', status = 'pending',
           review_reason = NULL, error = NULL
    WHERE sync_message_id = @id AND status = @status
      AND NOT EXISTS (SELECT 1 FROM INTEGRATION.${DB_SCHEMA}.labor_entry le
                      WHERE le.end_message_id = @id OR le.start_message_id = @id)`);
  if (updated.rowsAffected[0] !== 1)
    throw new Error('Nada gravado: a mensagem mudou durante a execução');
  console.info('Gravado. O bot processa em até 2 minutos.');
};

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
