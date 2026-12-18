import { normalizePhone } from '../../utils/phone';

// Pure rules of phase 2 — no I/O here, so they are easy to check by hand.
// Group pattern (07–10/12/2026): photo of the plate + short caption.
//   "Serviço iniciado" / "Iniciado"        → start
//   "Liberado" / "Finalizado..." / "Serviço finalizado" → end
// Any sender except IGNORED_SENDERS: "Liberado" from the JF supervisor is the
// truck released to run, it does not become a labor entry. Who the employee is
// (SENDER_EMPLOYEES) is decided when the end pairs with the start.

// ----------------------------------------------------------------------

export type EventType = 'start' | 'end';

export type Classification =
  { kind: 'event'; eventType: EventType } | { kind: 'ignored'; reason: string };

const START_RE = /^(servico\s+)?iniciad[oa]\b/;
// anchored at the start on purpose: "Parte dos filtros liberada, ..." is not an end
const END_RE = /^(servico\s+)?(liberad[oa]|finalizad[oa])\b/;

export const classifyMessage = ({
  contentType,
  text,
  senderPhone,
  ignoredSenders,
}: {
  contentType: string;
  text: string | null;
  senderPhone: string | null;
  ignoredSenders: string[];
}): Classification => {
  if (contentType !== 'image')
    return { kind: 'ignored', reason: 'not a photo' };

  if (senderPhone && ignoredSenders.includes(normalizePhone(senderPhone))) {
    return { kind: 'ignored', reason: 'ignored sender' };
  }

  // the caption may come with the plate in front: "TJW6H14 liberado"
  const caption = normalize(text ?? '')
    .replace(PLATE_IN_TEXT_RE, '')
    .replace(/^[\s\-–:.,]+/, '');
  if (!caption) return { kind: 'ignored', reason: 'no caption' };
  if (START_RE.test(caption)) return { kind: 'event', eventType: 'start' };
  if (END_RE.test(caption)) return { kind: 'event', eventType: 'end' };
  return { kind: 'ignored', reason: 'caption is not an event' };
};

// ----------------------------------------------------------------------

// old (AAA9999) or Mercosul (AAA9A99), with optional "-" or space
const PLATE_IN_TEXT_RE = /\b[a-z]{3}[\s-]?\d[a-z0-9]\d{2}\b/i;

/** Plate written in the caption, when there is one. */
export const plateFromText = (text: string | null): string | null => {
  const match = (text ?? '').match(PLATE_IN_TEXT_RE);
  return match ? cleanPlate(match[0]) : null;
};

export const cleanPlate = (value: string) =>
  value.toUpperCase().replace(/[^A-Z0-9]/g, '');

// ----------------------------------------------------------------------

// pairs that OCR mixes up; only used when a single fleet plate matches
const CONFUSION: [string, string][] = [
  ['O', '0'],
  ['Q', '0'],
  ['Q', 'O'],
  ['I', '1'],
  ['B', '8'],
  ['S', '5'],
  ['Z', '2'],
  ['G', '6'],
  ['D', '0'],
];
const confuses = (a: string, b: string) =>
  CONFUSION.some(([x, y]) => (a === x && b === y) || (a === y && b === x));

// old ↔ Mercosul: the 5th char 0..9 becomes A..J
const toMercosul = (plate: string) =>
  /^[A-Z]{3}\d{4}$/.test(plate)
    ? plate.slice(0, 4) + 'ABCDEFGHIJ'[Number(plate[4])] + plate.slice(5)
    : plate;

export type FleetMatch = {
  plate: string;
  how: 'exact' | 'mercosul' | 'one-char';
};

/**
 * Matches a reading against the fleet (ST9). A reading that matches nothing,
 * or more than one plate, returns null → review. Never guesses.
 */
export const matchFleet = (
  reading: string | null,
  fleet: Set<string>,
): FleetMatch | null => {
  if (!reading) return null;
  const plate = cleanPlate(reading);
  if (plate.length !== 7) return null;

  if (fleet.has(plate)) return { plate, how: 'exact' };

  const mercosul = [...fleet].filter(
    (item) => toMercosul(item) === toMercosul(plate),
  );
  if (mercosul.length === 1) return { plate: mercosul[0], how: 'mercosul' };

  const oneChar = [...fleet].filter((item) => {
    if (item.length !== plate.length) return false;
    const diffs = [...item]
      .map((c, i) => [c, plate[i]])
      .filter(([a, b]) => a !== b);
    return diffs.length === 1 && confuses(diffs[0][0], diffs[0][1]);
  });
  return oneChar.length === 1 ? { plate: oneChar[0], how: 'one-char' } : null;
};

// ----------------------------------------------------------------------

const normalize = (value: string) =>
  value.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
