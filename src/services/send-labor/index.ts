import { ENV } from '../../env';
import { errorParser, FluxuError } from '../../utils/error';
import { saveSyncJobs } from '../common';
import {
  getEmployeeIntervals,
  getOrderLabor,
  getOrderState,
  getOtherOpenLabor,
  Interval,
  LaborLine,
  OrderState,
  sendLaborToWs,
} from './protheus';
import { listReadyEntries, ReadyEntry, updateEntry } from './utils';

// ----------------------------------------------------------------------

// how far the minute may be moved to find a free slot of the employee
const MAX_SHIFT_MINUTES = 120;
const MINUTE = 60_000;
// wait after each failure: 5, 10, 20, 40, 60, 60... minutes
const RETRY_BASE_MINUTES = 5;
const RETRY_MAX_MINUTES = 60;

// ----------------------------------------------------------------------

/**
 * One execution: labor_entry (ready) → free slot of the employee → MNTAPIMO.
 * Only runs with PROTHEUS_ENABLED=true; otherwise the entries stay "ready".
 */
export const sendLabor = async () => {
  if (!ENV.PROTHEUS_ENABLED) return;

  const jobStartedAt = new Date();
  let jobError: unknown = null;
  try {
    const entries = await listReadyEntries();
    for (const entry of entries) {
      const stop = await sendOne(entry);
      // WS down / auth: no point trying the others now
      if (stop) break;
    }
    if (entries.length > 0) {
      console.info(`[Fluxu] (sendLabor) ${entries.length} entries`);
    }
  } catch (error) {
    console.error('[Fluxu] (sendLabor) Error sending:', error);
    jobError = new FluxuError({
      status: 500,
      message: '(sendLabor) Error sending.',
      error,
    });
  }

  await saveSyncJobs([
    {
      type: 'send-labor',
      error: jobError,
      started_at: jobStartedAt,
      ended_at: new Date(),
    },
  ]).catch((saveError) =>
    console.error('[Fluxu] (sendLabor) Could not save job:', saveError),
  );
};

// ----------------------------------------------------------------------

/** @returns true when the run should stop (the WS is unreachable) */
const sendOne = async (entry: ReadyEntry): Promise<boolean> => {
  const tag = `${entry.plate} ${entry.ordem} ${entry.kind}`;

  // 1) what is in Protheus now (the O.S. may have been closed or pointed by hand)
  const [order, lines] = await Promise.all([
    getOrderState(entry),
    getOrderLabor(entry),
  ]);
  const plan = planEntry({
    entry,
    lines,
    isOrderOpen: isOpen(order),
    closeOrder: ENV.PROTHEUS_CLOSE_ORDER,
  });
  if (plan.action === 'finish' || !order) {
    const { status, reason } =
      plan.action === 'finish'
        ? plan
        : { status: 'error' as const, reason: 'O.S. not found' };
    await updateEntry({
      id: entry.id,
      status,
      response: { bot: reason, order },
    });
    console.info(`[Fluxu] (sendLabor) ${tag}: ${reason}, ${status}`);
    return false;
  }

  // one open start per employee: waits (no attempt counted) for the other O.S.
  if (plan.action === 'start' || plan.action === 'full') {
    const other = await getOtherOpenLabor(entry);
    if (other) {
      const reason = `waiting for the end of the O.S. ${other}`;
      await updateEntry({
        id: entry.id,
        status: 'ready',
        response: { bot: reason },
      });
      console.info(`[Fluxu] (sendLabor) ${tag}: ${reason}`);
      return false;
    }
  }

  // 2) hours to send
  const now = new Date();
  let hours: Partial<Interval> | null;
  if (plan.action === 'end') {
    hours = { end: plan.end };
  } else if (plan.action === 'close') {
    hours = {};
  } else {
    // the WS refuses overlapping hours of the employee
    const busy = await getEmployeeIntervals({
      codfunc: entry.codfunc,
      around: entry.end_at,
    });
    hours =
      plan.action === 'start'
        ? { start: findFreeStart(entry.start_at, busy) }
        : findFreeSlot({ start: entry.start_at, end: entry.end_at }, busy, now);
  }
  if (!hours) {
    await updateEntry({
      id: entry.id,
      status: 'error',
      response: { bot: `no free minute within ${MAX_SHIFT_MINUTES} min` },
    });
    console.warn(`[Fluxu] (sendLabor) ${tag}: no free slot, error`);
    return false;
  }
  // the WS refuses the future: next run
  if ((hours.end ?? hours.start ?? now) > now) return false;

  // saved also on failure: recognizes the line if it was written after all
  const saved = { startAt: hours.start, endAt: hours.end };
  const closeOrder = entry.kind === 'end' && ENV.PROTHEUS_CLOSE_ORDER;

  // 3) send
  let result: Awaited<ReturnType<typeof sendLaborToWs>>;
  try {
    result = await sendLaborToWs({
      ordem: entry.ordem,
      plano: order.plano,
      codfunc: entry.codfunc,
      ...hours,
      closeOrder,
    });
  } catch (error) {
    // network / HTTP error (WS not compiled, auth, timeout): retried without limit
    const parsed = errorParser(error);
    await updateEntry({
      id: entry.id,
      status: 'ready',
      response: { bot: 'WS call failed', error: parsed },
      ...saved,
      failure: {
        error: `WS call failed: ${error instanceof Error ? error.message : JSON.stringify(parsed)}`,
        nextAttemptAt: nextAttemptAt(entry.attempts, now),
      },
    });
    console.error(`[Fluxu] (sendLabor) ${tag}: WS call failed`, error);
    return true;
  }

  // 4) result; "ok" with the O.S. still open is a failure to close
  const { request, response } = result;
  let failure: string | null = null;
  if (!response.ok) {
    failure = `${response.codigo ?? '-'} ${response.erros?.join(' | ') ?? response.erro ?? 'refused without message'}`;
  } else if (
    closeOrder &&
    // it is already written: a failed read must not lose the "sent"
    isOpen(await getOrderState(entry).catch(() => null))
  ) {
    failure = 'labor written, but the O.S. is still open';
  }

  if (!failure) {
    await updateEntry({
      id: entry.id,
      status: 'sent',
      response: { request, response },
      ...saved,
    });
  } else {
    // 409 = O.S. in use by someone: retried without limit
    const isLast =
      response.codigo !== 409 && entry.attempts + 1 >= ENV.SEND_MAX_ATTEMPTS;
    await updateEntry({
      id: entry.id,
      status: isLast ? 'error' : 'ready',
      response: { request, response },
      ...saved,
      failure: {
        error: failure,
        nextAttemptAt: isLast ? null : nextAttemptAt(entry.attempts, now),
      },
    });
  }
  const sentHours = [hours.start, hours.end]
    .map((date) => (date ? hhmm(date) : ''))
    .join('-');
  console.info(
    `[Fluxu] (sendLabor) ${tag} ${sentHours}: ` +
      (failure ? `attempt ${entry.attempts + 1} failed | ${failure}` : 'sent'),
  );
  return false;
};

// ----------------------------------------------------------------------

export type Plan =
  /** opens the line, only with the start */
  | { action: 'start' }
  /** completes the open line, only with the end */
  | { action: 'end'; end: Date }
  /** the end is already written, only the O.S. is still open */
  | { action: 'close' }
  /** no start line in the O.S.: the whole line at once */
  | { action: 'full' }
  /** nothing to send */
  | {
      action: 'finish';
      status: 'sent' | 'skipped' | 'error';
      reason: string;
    };

/** What to do with the entry, given the employee's lines already in the O.S. */
export const planEntry = ({
  entry,
  lines,
  isOrderOpen,
  closeOrder,
}: {
  entry: Pick<ReadyEntry, 'kind' | 'start_at' | 'end_at' | 'attempts'>;
  lines: LaborLine[];
  isOrderOpen: boolean;
  closeOrder: boolean;
}): Plan => {
  const finish = (status: 'sent' | 'skipped' | 'error', reason: string) =>
    ({ action: 'finish', status, reason }) as const;

  const open = lines.find((line) => !line.end);

  if (entry.kind === 'start') {
    // the WS wrote it, but the answer was lost
    if (open && entry.attempts > 0 && sameMinute(open.start, entry.start_at))
      return finish('sent', 'start found in the O.S.');
    if (!isOrderOpen) return finish('skipped', 'O.S. closed before the start');
    return lines.length > 0
      ? finish('skipped', 'O.S. already has labor of the employee')
      : { action: 'start' };
  }

  // end written by a previous attempt (answer lost, or the O.S. did not close)
  const isWritten =
    entry.attempts > 0 &&
    lines.some((line) => line.end && sameMinute(line.end, entry.end_at));
  if (isWritten && (!isOrderOpen || !closeOrder))
    return finish('sent', 'end found in the O.S.');
  if (!isOrderOpen) return finish('error', 'O.S. not open anymore');

  if (open) {
    // finished within the minute of the start: at least 1 minute
    const min = new Date(floorMinute(open.start).getTime() + MINUTE);
    const end = floorMinute(entry.end_at);
    return { action: 'end', end: end > min ? end : min };
  }
  // the labor is written, only the O.S. did not close
  if (isWritten) return { action: 'close' };
  return lines.length > 0
    ? finish('skipped', 'O.S. already has labor of the employee')
    : { action: 'full' };
};

export const nextAttemptAt = (attempts: number, now: Date) =>
  new Date(
    now.getTime() +
      Math.min(RETRY_BASE_MINUTES * 2 ** attempts, RETRY_MAX_MINUTES) * MINUTE,
  );

/** The start minute, moved to the end of the finished labor that covers it. */
export const findFreeStart = (wanted: Date, busy: Interval[]): Date =>
  [...busy]
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .reduce(
      (start, b) => (b.start <= start && start < b.end ? b.end : start),
      floorMinute(wanted),
    );

/**
 * Real interval when it is free; otherwise 1 minute ending at the event,
 * moved minute by minute (later first, like the manual process) until it does
 * not overlap. Touching intervals (end = start) are fine. Never in the future.
 */
export const findFreeSlot = (
  wanted: Interval,
  busy: Interval[],
  now: Date,
): Interval | null => {
  const isFree = (slot: Interval) =>
    slot.end <= now &&
    busy.every((b) => !(slot.start < b.end && b.start < slot.end));

  const real = {
    start: floorMinute(wanted.start),
    end: floorMinute(wanted.end),
  };
  if (real.end > real.start && isFree(real)) return real;

  for (let i = 0; i <= MAX_SHIFT_MINUTES; i++) {
    for (const offset of i === 0 ? [0] : [i, -i]) {
      const end = new Date(real.end.getTime() + offset * MINUTE);
      const slot = { start: new Date(end.getTime() - MINUTE), end };
      if (isFree(slot)) return slot;
    }
  }

  // waited for a long labor of another O.S.: the minute right after it. It may
  // be in the future: sendOne leaves it for the next run
  const start = findFreeStart(real.end, busy);
  const slot = { start, end: new Date(start.getTime() + MINUTE) };
  const isTouched = busy.some((b) => slot.start < b.end && b.start < slot.end);
  return start > real.end && !isTouched ? slot : null;
};

const isOpen = (order: OrderState | null) =>
  !!order && order.termino !== 'S' && order.situaca === 'L';

const sameMinute = (a: Date, b: Date) =>
  floorMinute(a).getTime() === floorMinute(b).getTime();

const floorMinute = (date: Date) =>
  new Date(Math.floor(date.getTime() / MINUTE) * MINUTE);

const hhmm = (date: Date) =>
  date.toLocaleTimeString('pt-BR', {
    timeZone: ENV.TZ,
    hour: '2-digit',
    minute: '2-digit',
  });
