// Tests of the start / end / retry rules. Pure functions only: no database, no Protheus.
//
//   TS_NODE_PROJECT=tsconfig.json npx ts-node --transpile-only src/scripts/testar-inicio.ts

import assert from 'node:assert/strict';
import {
  findFreeSlot,
  findFreeStart,
  nextAttemptAt,
  planEntry,
} from '../services/send-labor';
import { LaborLine } from '../services/send-labor/protheus';

// ----------------------------------------------------------------------

const at = (time: string) => new Date(`2026-12-22T${time}-03:00`);
const line = (start: string, end?: string): LaborLine => ({
  start: at(`${start}:00`),
  end: end ? at(`${end}:00`) : null,
});
const span = (start: string, end: string) => ({
  start: at(`${start}:00`),
  end: at(`${end}:00`),
});

const plan = (
  kind: 'start' | 'end',
  lines: LaborLine[],
  {
    attempts = 0,
    isOrderOpen = true,
    closeOrder = true,
    end = '16:00:20',
  } = {},
) =>
  planEntry({
    entry: {
      kind,
      start_at: at('09:47:41'),
      end_at: kind === 'start' ? at('09:47:41') : at(end),
      attempts,
    },
    lines,
    isOrderOpen,
    closeOrder,
  });
const statusOf = (p: ReturnType<typeof plan>) =>
  p.action === 'finish' ? p.status : p.action;

// ----------------------------------------------------------------------

// start: opens the line; never duplicates labor; O.S. closed → skipped
assert.equal(statusOf(plan('start', [])), 'start');
assert.equal(statusOf(plan('start', [line('08:00', '08:01')])), 'skipped');
assert.equal(statusOf(plan('start', [], { isOrderOpen: false })), 'skipped');
// start written, answer lost
assert.equal(statusOf(plan('start', [line('09:47')], { attempts: 1 })), 'sent');

// end: completes the open line, also with another line by hand
assert.deepEqual(plan('end', [line('09:47')]), {
  action: 'end',
  end: at('16:00:00'),
});
assert.equal(
  statusOf(plan('end', [line('08:00', '08:01'), line('09:47')])),
  'end',
);
// finished within the minute of the start: 1 minute
assert.deepEqual(plan('end', [line('09:47')], { end: '09:47:50' }), {
  action: 'end',
  end: at('09:48:00'),
});
// no start line: whole line; by hand: skipped; O.S. closed by hand: error
assert.equal(statusOf(plan('end', [])), 'full');
assert.equal(statusOf(plan('end', [line('09:47', '12:00')])), 'skipped');
assert.equal(
  statusOf(plan('end', [line('09:47')], { isOrderOpen: false })),
  'error',
);

// end already written by a previous attempt
const written = [line('09:47', '16:00')];
assert.equal(
  statusOf(plan('end', written, { attempts: 1, isOrderOpen: false })),
  'sent',
);
assert.equal(
  statusOf(plan('end', written, { attempts: 1, closeOrder: false })),
  'sent',
);
// ... but the O.S. did not close: sends the end again, never a new line
assert.equal(statusOf(plan('end', written, { attempts: 1 })), 'end');
// first attempt: the same minute by hand is not ours
assert.equal(statusOf(plan('end', written)), 'skipped');

// retry: 5, 10, 20, 40, 60, 60 minutes
const now = at('18:00:00');
assert.deepEqual(
  [0, 1, 2, 3, 4, 9].map(
    (n) => (nextAttemptAt(n, now).getTime() - now.getTime()) / 60_000,
  ),
  [5, 10, 20, 40, 60, 60],
);

// start inside finished labor: moved to its end (also in sequence)
assert.deepEqual(findFreeStart(at('09:47:41'), []), at('09:47:00'));
assert.deepEqual(
  findFreeStart(at('09:47:41'), [
    span('10:00', '10:30'),
    span('09:00', '10:00'),
  ]),
  at('10:30:00'),
);

// whole line: the real hours when free, else 1 minute at the end
const hours = { start: at('09:47:41'), end: at('16:00:20') };
assert.deepEqual(findFreeSlot(hours, [], now), span('09:47', '16:00'));
assert.deepEqual(
  findFreeSlot(hours, [span('12:00', '12:10')], now),
  span('15:59', '16:00'),
);

// waited for a long labor of another O.S.: the minute right after it
assert.deepEqual(
  findFreeSlot(
    { start: at('09:47:41'), end: at('10:30:00') },
    [span('08:00', '16:00')],
    now,
  ),
  span('16:00', '16:01'),
);

console.info('[testar-inicio] OK');
process.exit(0);
