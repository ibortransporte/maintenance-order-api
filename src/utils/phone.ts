/**
 * Digits only, without the 9th digit of Brazilian mobiles: WhatsApp (and Sync)
 * gives 553291425396 for +55 32 99142-5396, so both forms compare equal.
 */
export const normalizePhone = (value: string): string => {
  const digits = value.replace(/\D/g, '');
  return /^55\d{2}9\d{8}$/.test(digits)
    ? digits.slice(0, 4) + digits.slice(5)
    : digits;
};
