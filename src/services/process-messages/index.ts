import { ENV } from '../../env';
import { errorParser, FluxuError } from '../../utils/error';
import { normalizePhone } from '../../utils/phone';
import { saveSyncJobs } from '../common';
import { classifyMessage, matchFleet, plateFromText } from './classify';
import { readPlate } from './plateReader';
import { getFleet, getOpenOrders, getOrdersWithLabor } from './protheus';
import {
  findStartMessage,
  getOrdersWithBotStart,
  isStartUsed,
  LaborEntry,
  listMessagesToProcess,
  MessageUpdate,
  PendingMessage,
  saveResult,
} from './utils';

// ----------------------------------------------------------------------

// a start older than this is not paired with the end (same work day)
const START_WINDOW_HOURS = 16;
// the manual process points 1 minute at the end when there was no start
const NO_START_MINUTES = 1;

type Outcome = { update: MessageUpdate; entries: LaborEntry[] };

// in dry run nothing is saved, so starts of this run are kept here to pair
const dryRunStarts: (Start & { plate: string })[] = [];

type Start = {
  id: string;
  sentAt: Date;
  senderName: string | null;
  senderPhone: string | null;
};

// ----------------------------------------------------------------------

/**
 * One execution: group_message (pending/waiting) → classify → plate → fleet →
 * open PV0001 → labor_entry (status ready). Nothing is sent to Protheus here.
 */
export const processMessages = async () => {
  const jobStartedAt = new Date();
  console.info(
    `[Fluxu] (processMessages) Starting...${ENV.PROCESS_DRY_RUN ? ' (DRY RUN)' : ''}`,
  );

  try {
    const messages = await listMessagesToProcess(ENV.PROCESS_FROM);
    if (messages.length > 0) {
      const fleet = await getFleet();
      for (const message of messages) {
        await processOne(message, fleet);
      }
    }
    console.info(`[Fluxu] (processMessages) ${messages.length} messages`);

    await saveSyncJobs([
      {
        type: 'process-messages',
        error: null,
        started_at: jobStartedAt,
        ended_at: new Date(),
      },
    ]);
  } catch (error) {
    console.error('[Fluxu] (processMessages) Error processing:', error);
    await saveSyncJobs([
      {
        type: 'process-messages',
        error: new FluxuError({
          status: 500,
          message: '(processMessages) Error processing.',
          error,
        }),
        started_at: jobStartedAt,
        ended_at: new Date(),
      },
    ]).catch((saveError) =>
      console.error('[Fluxu] (processMessages) Could not save job:', saveError),
    );
  }

  console.info('[Fluxu] (processMessages) Finished');
};

// ----------------------------------------------------------------------

/**
 * Errors of one message do not stop the others: the message goes to "error".
 * Exported for src/scripts/testar-fase2.ts (replay in dry run).
 */
export const processOne = async (
  message: PendingMessage,
  fleet: Map<string, string[]>,
) => {
  let outcome: Outcome;
  try {
    outcome = await decide(message, fleet);
  } catch (error) {
    outcome = {
      update: {
        status: 'error',
        event_type: message.event_type,
        plate: message.plate,
        plate_source: message.plate_source,
        plate_read: message.plate_read,
        error: JSON.stringify(errorParser(error)),
      },
      entries: [],
    };
  }

  log(message, outcome);
  if (ENV.PROCESS_DRY_RUN) {
    if (
      (outcome.update.status === 'done' ||
        outcome.update.status === 'waiting') &&
      outcome.update.event_type === 'start' &&
      outcome.update.plate
    ) {
      dryRunStarts.push({
        id: message.sync_message_id,
        plate: outcome.update.plate,
        sentAt: message.sent_at,
        senderName: message.sender_name,
        senderPhone: message.sender_phone,
      });
    }
    return;
  }
  await saveResult({
    messageId: message.sync_message_id,
    update: outcome.update,
    entries: outcome.entries,
  });
};

const decide = async (
  message: PendingMessage,
  fleet: Map<string, string[]>,
): Promise<Outcome> => {
  // 1) event or not
  const classification = classifyMessage({
    contentType: message.content_type,
    text: message.text,
    senderPhone: message.sender_phone,
    ignoredSenders: ENV.IGNORED_SENDERS,
  });
  if (classification.kind === 'ignored') {
    return {
      update: { status: 'ignored', review_reason: classification.reason },
      entries: [],
    };
  }
  const eventType = classification.eventType;

  // 2) plate — already read on a previous run ("waiting"): do not pay OCR again
  const plate = message.plate
    ? {
        plate: message.plate,
        source: message.plate_source,
        read: message.plate_read,
      }
    : await resolvePlate(message, fleet);

  const base: MessageUpdate = {
    status: 'done',
    event_type: eventType,
    plate: plate.plate,
    plate_source: plate.source,
    plate_read: plate.read,
  };
  if (!plate.plate) {
    return {
      update: {
        ...base,
        status: 'review',
        review_reason: `plate not found in the fleet (read: ${plate.read ?? '-'})`,
      },
      entries: [],
    };
  }

  // 3) a start is sent right away, so the O.S. shows the service in progress
  if (eventType === 'start') {
    return decideStart({ message, base, plate: plate.plate, fleet });
  }

  // 4) end: open O.S. of the plate
  const orders = await getOpenOrders({
    codbens: fleet.get(plate.plate) ?? [],
    service: ENV.OS_SERVICE,
    until: message.sent_at,
  });
  if (orders.length === 0) {
    const ageHours = (Date.now() - message.sent_at.getTime()) / 3600_000;
    return ageHours < ENV.OS_WAIT_HOURS
      ? {
          update: {
            ...base,
            status: 'waiting',
            review_reason: `no open ${ENV.OS_SERVICE} yet`,
          },
          entries: [],
        }
      : {
          update: {
            ...base,
            status: 'review',
            review_reason: `no open ${ENV.OS_SERVICE} after ${ENV.OS_WAIT_HOURS}h`,
          },
          entries: [],
        };
  }

  // 5) start: real one when there was an "iniciado", else 1 minute before the end
  const start = await findStart(plate.plate, message.sent_at);
  const startAt =
    start?.sentAt ??
    new Date(message.sent_at.getTime() - NO_START_MINUTES * 60_000);

  // 6) employee: who started the service; without a start, who finished it.
  // Both senders must be in SENDER_EMPLOYEES (a new supervisor's "Liberado"
  // must not close a mechanic's start): otherwise review, never another employee.
  const finisher = {
    senderName: message.sender_name,
    senderPhone: message.sender_phone,
  };
  const unknown = [finisher, start].find(
    (sender) => sender && !employeeOf(sender.senderPhone),
  );
  const codfunc = employeeOf((start ?? finisher).senderPhone);
  if (unknown || !codfunc) {
    const who = unknown ?? finisher;
    return {
      update: {
        ...base,
        status: 'review',
        review_reason: `sender without employee: ${who.senderName ?? '-'} (${who.senderPhone ?? '-'})`,
      },
      entries: [],
    };
  }

  // 7) O.S. already pointed by hand are kept as "skipped" (comparison, no duplicate)
  // The labor of the bot's own start does not count: send-labor completes it.
  const [withLabor, withBotStart] = await Promise.all([
    getOrdersWithLabor({ orders, codfunc }),
    getOrdersWithBotStart({ orders, codfunc }),
  ]);

  const entries: LaborEntry[] = orders.map((order) => ({
    end_message_id: message.sync_message_id,
    start_message_id: start?.id ?? null,
    plate: plate.plate as string,
    filial: order.filial,
    ordem: order.ordem,
    codfunc,
    start_at: startAt,
    end_at: message.sent_at,
    status:
      withLabor.has(order.ordem) && !withBotStart.has(order.ordem)
        ? 'skipped'
        : 'ready',
  }));
  return { update: base, entries };
};

/**
 * Start event: only the start, in each open O.S. (end_at is not sent). The entry keeps the start message in
 * end_message_id and start_message_id null, so the start stays free to pair
 * with the end. A start never goes to review: the end reports the problem.
 */
const decideStart = async ({
  message,
  base,
  plate,
  fleet,
}: {
  message: PendingMessage;
  base: MessageUpdate;
  plate: string;
  fleet: Map<string, string[]>;
}): Promise<Outcome> => {
  const codfunc = employeeOf(message.sender_phone);
  // the end may arrive while the start still waits for the O.S.
  if (!codfunc || (await isStartUsed(message.sync_message_id))) {
    return { update: base, entries: [] };
  }

  const orders = await getOpenOrders({
    codbens: fleet.get(plate) ?? [],
    service: ENV.OS_SERVICE,
    until: message.sent_at,
  });
  if (orders.length === 0) {
    const ageHours = (Date.now() - message.sent_at.getTime()) / 3600_000;
    return {
      update:
        ageHours < ENV.OS_WAIT_HOURS
          ? {
              ...base,
              status: 'waiting',
              review_reason: `no open ${ENV.OS_SERVICE} yet`,
            }
          : base,
      entries: [],
    };
  }

  const withLabor = await getOrdersWithLabor({ orders, codfunc });
  return {
    update: base,
    entries: orders.map((order) => ({
      end_message_id: message.sync_message_id,
      start_message_id: null,
      plate,
      filial: order.filial,
      ordem: order.ordem,
      codfunc,
      start_at: message.sent_at,
      end_at: message.sent_at,
      status: withLabor.has(order.ordem) ? 'skipped' : 'ready',
    })),
  };
};

// ----------------------------------------------------------------------

const resolvePlate = async (
  message: PendingMessage,
  fleet: Map<string, string[]>,
): Promise<{
  plate: string | null;
  source: string | null;
  read: string | null;
}> => {
  const fleetPlates = new Set(fleet.keys());

  const fromText = plateFromText(message.text);
  const textMatch = matchFleet(fromText, fleetPlates);
  if (textMatch)
    return { plate: textMatch.plate, source: 'caption', read: fromText };

  if (!message.file_id) return { plate: null, source: null, read: fromText };

  const result = await readPlate(message.file_id, fleetPlates);
  return {
    plate: result.match?.plate ?? null,
    source: result.source,
    read: result.read,
  };
};

const employeeOf = (phone: string | null): string | null =>
  phone ? (ENV.SENDER_EMPLOYEES.get(normalizePhone(phone)) ?? null) : null;

const findStart = async (plate: string, endAt: Date): Promise<Start | null> => {
  if (ENV.PROCESS_DRY_RUN) {
    const minAt = endAt.getTime() - START_WINDOW_HOURS * 3600_000;
    const found = dryRunStarts
      .filter(
        (s) =>
          s.plate === plate && s.sentAt < endAt && s.sentAt.getTime() >= minAt,
      )
      .at(-1);
    if (found) {
      dryRunStarts.splice(dryRunStarts.indexOf(found), 1);
      return found;
    }
  }
  const row = await findStartMessage({
    plate,
    endAt,
    windowHours: START_WINDOW_HOURS,
  });
  return row
    ? {
        id: row.sync_message_id,
        sentAt: row.sent_at,
        senderName: row.sender_name,
        senderPhone: row.sender_phone,
      }
    : null;
};

const log = (message: PendingMessage, { update, entries }: Outcome) => {
  const when = message.sent_at.toLocaleString('pt-BR', { timeZone: ENV.TZ });
  const what = [
    update.status.padEnd(7),
    (update.event_type ?? '-').padEnd(5),
    (update.plate ?? '-').padEnd(7),
    update.plate_source ?? '',
    update.review_reason ?? '',
    entries
      .map(
        (e) =>
          `${e.ordem}/${e.codfunc}(${e.status} ${hhmm(e.start_at)}-${hhmm(e.end_at)})`,
      )
      .join(' '),
    update.error ? `ERROR ${update.error.slice(0, 200)}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
  console.info(
    `[Fluxu] (processMessages) ${when} ${(message.sender_name ?? '-').slice(0, 16)}: ${what}`,
  );
};

const hhmm = (date: Date) =>
  date.toLocaleTimeString('pt-BR', {
    timeZone: ENV.TZ,
    hour: '2-digit',
    minute: '2-digit',
  });
