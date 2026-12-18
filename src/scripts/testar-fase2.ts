// Tests of phase 2 (sender → employee). Writes nothing: forces PROCESS_DRY_RUN
// and BOT_SAVE_JOBS=false before loading the ENV.
//
//   TS_NODE_PROJECT=tsconfig.json npx ts-node --transpile-only src/scripts/testar-fase2.ts [from] [to] ["DD/MM HH:MM=PLATE" ...]
//
// 1) asserts of the pure rules (phone, classification, ENV);
// 2) replays the photos of the period (default: last 2 days) through the real
//    phase 2 (processOne in dry run). The log shows status | plate | O.S./employee.
//    Photos without a stored plate go through OCR (plate-reader → OpenAI), unless
//    the plate is given for the minute it was sent: "18/12 16:25=SQY4A95".

process.env.PROCESS_DRY_RUN = 'true';
process.env.BOT_SAVE_JOBS = 'false';

import assert from 'node:assert/strict';

// ----------------------------------------------------------------------

const JULIO = '553299503924';
const DIEGO = '553291425396';

const main = async () => {
  const { ENV } = await import('../env');
  const { normalizePhone } = await import('../utils/phone');
  const { classifyMessage } =
    await import('../services/process-messages/classify');
  assert.equal(ENV.PROCESS_DRY_RUN, true, 'must run in dry run');
  assert.equal(ENV.BOT_SAVE_JOBS, false, 'must not save jobs');

  // 1a) phone: Sync gives it without the 9th digit; config may have it
  assert.equal(normalizePhone('5532991425396'), DIEGO);
  assert.equal(normalizePhone('+55 32 99142-5396'), DIEGO);
  assert.equal(normalizePhone(DIEGO), DIEGO);
  assert.equal(normalizePhone('553195033842'), '553195033842');
  assert.equal(normalizePhone(''), '');

  // 1b) ENV defaults (skipped when SENDER_EMPLOYEES is given, e.g. to test review)
  if (!process.env.SENDER_EMPLOYEES) {
    assert.equal(ENV.SENDER_EMPLOYEES.get(DIEGO), '1003');
    assert.equal(ENV.SENDER_EMPLOYEES.get('553284312328'), '1002');
    assert.equal(ENV.SENDER_EMPLOYEES.get('553195033842'), '1002');
    assert.equal(ENV.SENDER_EMPLOYEES.has(JULIO), false);
  }
  assert.deepEqual(ENV.IGNORED_SENDERS, [JULIO]);

  // 1c) classification
  const classify = (
    text: string | null,
    senderPhone: string | null,
    contentType = 'image',
  ) =>
    classifyMessage({
      contentType,
      text,
      senderPhone,
      ignoredSenders: ENV.IGNORED_SENDERS,
    });
  const event = (eventType: 'start' | 'end') => ({ kind: 'event', eventType });

  assert.deepEqual(classify('Liberado', JULIO), {
    kind: 'ignored',
    reason: 'ignored sender',
  });
  assert.equal(classify('Liberado', '5532999503924').kind, 'ignored');
  assert.deepEqual(classify('Serviço iniciado', DIEGO), event('start'));
  assert.deepEqual(classify('Serviço finalizado', DIEGO), event('end'));
  assert.deepEqual(classify('Iniciado', DIEGO), event('start'));
  assert.deepEqual(classify('SHC0G48 liberado', DIEGO), event('end'));
  // unknown sender: still an event (the employee is checked at the end → review)
  assert.deepEqual(classify('Liberado', '553288699549'), event('end'));
  assert.deepEqual(classify('Finalizado', null), event('end'));
  assert.equal(classify('Parte dos filtros liberada', DIEGO).kind, 'ignored');
  assert.equal(classify('Subir p treviso', DIEGO).kind, 'ignored');
  assert.equal(classify(null, DIEGO).kind, 'ignored');
  assert.equal(classify('Liberado', DIEGO, 'video').kind, 'ignored');
  console.info('[testar-fase2] asserts OK');

  // 2) replay of the period
  const { getSqlServerClient, mssql } = await import('../utils/sqlServer');
  const { DB_SCHEMA } = await import('../services/common');
  const { getFleet } = await import('../services/process-messages/protheus');
  const { processOne } = await import('../services/process-messages');

  const from = new Date(process.argv[2] ?? Date.now() - 2 * 86400000);
  const to = new Date(process.argv[3] ?? Date.now());
  const givenPlates = new Map(
    process.argv.slice(4).map((arg) => {
      const [minute, plate] = arg.split('=');
      return [minute.trim(), plate.trim().toUpperCase()];
    }),
  );
  const minuteOf = (date: Date) =>
    date
      .toLocaleString('pt-BR', { timeZone: ENV.TZ })
      .replace(/^(\d{2}\/\d{2})\/\d{4},? (\d{2}:\d{2}).*$/, '$1 $2');
  const client = await getSqlServerClient();
  const request = client.request();
  request.input('from', mssql.DateTime2, from);
  request.input('to', mssql.DateTime2, to);
  const result = await request.query<
    Parameters<typeof processOne>[0] & { real_status: string }
  >(`
    SELECT sync_message_id, content_type, text, sender_name, sender_phone, file_id,
           sent_at, 'pending' AS status, status AS real_status,
           plate, plate_source, plate_read, event_type
    FROM INTEGRATION.${DB_SCHEMA}.group_message
    WHERE content_type = 'image' AND is_deleted = 0
      AND sent_at >= @from AND sent_at < @to
    ORDER BY sent_at
  `);

  const fleet = await getFleet();
  console.info(
    `[testar-fase2] replay of ${result.recordset.length} photos (${from.toISOString()} → ${to.toISOString()})`,
  );
  for (const { real_status, ...message } of result.recordset) {
    const given = message.plate
      ? null
      : givenPlates.get(minuteOf(message.sent_at));
    console.info(
      `[testar-fase2] status today: ${real_status}${given ? ` | plate given: ${given}` : ''}`,
    );
    await processOne(
      given ? { ...message, plate: given, plate_source: 'teste' } : message,
      fleet,
    );
  }
  process.exit(0);
};

main().catch((error) => {
  console.error('[testar-fase2] FAILED', error);
  process.exit(1);
});
