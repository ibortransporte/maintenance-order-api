import { ENV } from '../../env';
import { errorParser, FluxuError } from '../../utils/error';
import { saveSyncJobs } from '../common';
import {
  getEmployeeIntervals,
  getOrderState,
  hasLabor,
  Interval,
  sendLaborToWs,
} from './protheus';
import { listReadyEntries, ReadyEntry, updateEntry } from './utils';

// ----------------------------------------------------------------------

// how far the minute may be moved to find a free slot of the employee
const MAX_SHIFT_MINUTES = 120;
const MINUTE = 60_000;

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
  const tag = `${entry.plate} ${entry.ordem}`;

  // 1) O.S. still open (it may have been closed by hand since phase 2)
  const order = await getOrderState(entry);
  if (!order || order.termino === 'S' || order.situaca !== 'L') {
    await updateEntry({
      id: entry.id,
      status: 'error',
      response: { bot: 'O.S. not open anymore', order },
    });
    console.warn(`[Fluxu] (sendLabor) ${tag}: O.S. not open, error`);
    return false;
  }

  // 2) already pointed (by hand, or a send whose answer was lost)
  if (await hasLabor(entry)) {
    await updateEntry({
      id: entry.id,
      status: 'skipped',
      response: { bot: 'O.S. already has labor of the employee' },
    });
    console.info(`[Fluxu] (sendLabor) ${tag}: already has labor, skipped`);
    return false;
  }

  // 3) free slot of the employee (the WS refuses overlapping hours)
  const busy = await getEmployeeIntervals({
    codfunc: entry.codfunc,
    around: entry.end_at,
  });
  const slot = findFreeSlot(
    { start: entry.start_at, end: entry.end_at },
    busy,
    new Date(),
  );
  if (!slot) {
    await updateEntry({
      id: entry.id,
      status: 'error',
      response: { bot: `no free minute within ${MAX_SHIFT_MINUTES} min` },
    });
    console.warn(`[Fluxu] (sendLabor) ${tag}: no free slot, error`);
    return false;
  }

  // 4) send
  let result: Awaited<ReturnType<typeof sendLaborToWs>>;
  try {
    result = await sendLaborToWs({
      ordem: entry.ordem,
      plano: order.plano,
      codfunc: entry.codfunc,
      start: slot.start,
      end: slot.end,
    });
  } catch (error) {
    // network / HTTP error (WS not compiled, auth, timeout): stays ready
    await updateEntry({
      id: entry.id,
      status: 'ready',
      response: { bot: 'WS call failed', error: errorParser(error) },
    });
    console.error(`[Fluxu] (sendLabor) ${tag}: WS call failed`, error);
    return true;
  }

  const { request, response } = result;
  const status = response.ok
    ? 'sent'
    : response.codigo === 409 // O.S. in use by someone: next run
      ? 'ready'
      : 'error';
  await updateEntry({
    id: entry.id,
    status,
    response: { request, response },
    startAt: slot.start,
    endAt: slot.end,
  });
  console.info(
    `[Fluxu] (sendLabor) ${tag} ${hhmm(slot.start)}-${hhmm(slot.end)}: ${status}` +
      (response.ok ? '' : ` | ${response.codigo} ${response.erro ?? ''}`),
  );
  return false;
};

// ----------------------------------------------------------------------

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
  return null;
};

const floorMinute = (date: Date) =>
  new Date(Math.floor(date.getTime() / MINUTE) * MINUTE);

const hhmm = (date: Date) =>
  date.toLocaleTimeString('pt-BR', {
    timeZone: ENV.TZ,
    hour: '2-digit',
    minute: '2-digit',
  });
