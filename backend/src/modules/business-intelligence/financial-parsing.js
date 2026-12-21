const KNOWN_CURRENCIES = new Set([
  "USD", "EUR", "GBP", "XOF", "XAF", "CAD", "AUD", "CHF", "JPY",
  "NGN", "GHS", "KES", "ZAR", "MAD", "CNY", "INR", "BRL"
]);

const pad = value => String(value).padStart(2, "0");

function validCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999 ||
      !Number.isInteger(month) || month < 1 || month > 12 ||
      !Number.isInteger(day) || day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day) return null;

  const iso = year + "-" + pad(month) + "-" + pad(day);
  return { date: iso, month: iso.slice(0, 7), status: "valid" };
}

function parseGroupedInteger(value, separator) {
  const parts = value.split(separator);
  return parts.length > 1 && /^[0-9]{1,3}$/.test(parts[0]) &&
    parts.slice(1).every(part => /^[0-9]{3}$/.test(part));
}

function invalidAmount(status = "invalid") {
  return { value: null, status, currencyCode: null, currencyAmbiguous: false };
}

/**
 * Parses a money-like cell without guessing ambiguous thousands/decimal
 * separators. The returned status is one of: valid, empty, invalid, ambiguous.
 */
export function parseFinancialAmount(input) {
  if (input === null || input === undefined) return invalidAmount("empty");
  if (typeof input === "number") {
    return Number.isFinite(input)
      ? { value: input, status: "valid", currencyCode: null, currencyAmbiguous: false }
      : invalidAmount();
  }

  let raw = String(input).trim();
  if (!raw) return invalidAmount("empty");

  let negative = false;
  if (/^\(.*\)$/.test(raw)) {
    negative = true;
    raw = raw.slice(1, -1).trim();
  }

  const currencyTokens = [...raw.matchAll(/\b([A-Z]{3}|FCFA|CFA)\b/gi)]
    .map(match => match[1].toUpperCase());
  const explicitCodes = [...new Set(currencyTokens.filter(token => KNOWN_CURRENCIES.has(token)))];
  if (explicitCodes.length > 1) return invalidAmount();

  const hasDollarSymbol = raw.includes("$");
  const hasYenSymbol = raw.includes("¥");
  const hasFrancSymbol = raw.includes("₣");
  const hasCfaCode = currencyTokens.some(token => token === "CFA" || token === "FCFA");
  const symbolCode = raw.includes("€") ? "EUR" : raw.includes("£") ? "GBP" : raw.includes("₹") ? "INR" : null;
  if (symbolCode && explicitCodes.length && explicitCodes[0] !== symbolCode) return invalidAmount();

  let currencyCode = explicitCodes[0] || symbolCode || null;
  let currencyAmbiguousReason = null;
  if (!currencyCode && hasDollarSymbol) currencyAmbiguousReason = "dollar_symbol";
  else if (!currencyCode && hasYenSymbol) currencyAmbiguousReason = "yen_symbol";
  else if (!currencyCode && hasFrancSymbol) currencyAmbiguousReason = "franc_symbol";
  else if (!currencyCode && hasCfaCode) currencyAmbiguousReason = "cfa_currency";
  const currencyAmbiguous = Boolean(currencyAmbiguousReason);

  raw = raw.replace(/\b(?:USD|EUR|GBP|XOF|XAF|CAD|AUD|CHF|JPY|NGN|GHS|KES|ZAR|MAD|CNY|INR|BRL|FCFA|CFA)\b/gi, "");
  raw = raw.replace(/[€£$¥₹₣]/g, "").replace(/[\u00A0\u202F\u2007\u2009]/g, " ").trim();

  if (/^-/.test(raw)) {
    negative = !negative;
    raw = raw.slice(1).trim();
  } else if (/\-$/.test(raw)) {
    negative = !negative;
    raw = raw.slice(0, -1).trim();
  } else if (/^\+/.test(raw)) {
    raw = raw.slice(1).trim();
  }

  if (/[+-]/.test(raw)) return invalidAmount();
  if (!raw) return invalidAmount();

  if (raw.includes("'") || raw.includes("’")) {
    const apostrophePattern = /^[0-9]{1,3}(?:['’][0-9]{3})+(?:[.,][0-9]+)?$/;
    if (!apostrophePattern.test(raw)) return invalidAmount();
    raw = raw.replace(/['’]/g, "");
  }

  if (raw.includes(" ")) {
    const spaceGroupingPattern = /^[0-9]{1,3}(?: [0-9]{3})+(?:[.,][0-9]+)?$/;
    if (!spaceGroupingPattern.test(raw)) return invalidAmount();
    raw = raw.replace(/ /g, "");
  }

  if (!/^[0-9.,]+$/.test(raw)) return invalidAmount();

  let normalized;
  const hasComma = raw.includes(",");
  const hasDot = raw.includes(".");

  if (hasComma && hasDot) {
    const decimalSeparator = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? "," : ".";
    const groupingSeparator = decimalSeparator === "," ? "." : ",";
    const decimalIndex = raw.lastIndexOf(decimalSeparator);
    const integerPart = raw.slice(0, decimalIndex);
    const fractionPart = raw.slice(decimalIndex + 1);
    if (!/^[0-9]{1,6}$/.test(fractionPart)) return invalidAmount();
    if (integerPart.includes(decimalSeparator)) return invalidAmount();
    if (integerPart.includes(groupingSeparator) && !parseGroupedInteger(integerPart, groupingSeparator)) {
      return invalidAmount();
    }
    const integerDigits = integerPart.split(groupingSeparator).join("");
    if (!/^\d+$/.test(integerDigits)) return invalidAmount();
    normalized = integerDigits + "." + fractionPart;
  } else if (hasComma || hasDot) {
    const separator = hasComma ? "," : ".";
    const parts = raw.split(separator);

    if (parts.length > 2) {
      const allGrouping = parseGroupedInteger(raw, separator);
      if (allGrouping) {
        normalized = parts.join("");
      } else {
        const fractionPart = parts.at(-1);
        const integerPart = parts.slice(0, -1).join(separator);
        if (!/^[0-9]{1,6}$/.test(fractionPart) || !parseGroupedInteger(integerPart, separator)) {
          return invalidAmount();
        }
        normalized = integerPart.split(separator).join("") + "." + fractionPart;
      }
    } else {
      const [integerPart, fractionPart] = parts;
      if (!fractionPart) return invalidAmount();
      if (!integerPart) {
        if (!/^\d{1,6}$/.test(fractionPart)) return invalidAmount();
        normalized = "0." + fractionPart;
      } else if (!/^\d+$/.test(integerPart) || !/^\d{1,6}$/.test(fractionPart)) {
        return invalidAmount();
      } else if (fractionPart.length === 3 && integerPart.length <= 3) {
        return {
          value: null, status: "ambiguous", currencyCode, currencyAmbiguous, currencyAmbiguousReason
        };
      } else {
        normalized = integerPart + "." + fractionPart;
      }
    }
  } else {
    if (!/^\d+$/.test(raw)) return invalidAmount();
    normalized = raw;
  }

  const parsed = Number((negative ? "-" : "") + normalized);
  return Number.isFinite(parsed)
    ? { value: parsed, status: "valid", currencyCode, currencyAmbiguous }
    : invalidAmount();
}

/**
 * Infers a currency only from an explicit ISO currency suffix in the mapped
 * source-column name. It deliberately does not infer from a generic "$".
 */
export function inferCurrencyFromColumn(column) {
  const match = String(column || "").match(/(?:^|_)(USD|EUR|GBP|XOF|XAF|CAD|AUD|CHF|JPY|NGN|GHS|KES|ZAR|MAD|CNY|INR|BRL)$/i);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Parses date-only values without the host timezone and refuses ambiguous
 * slash/dot/hyphen dates such as 01/02/2026.
 */
export function parseFinancialDate(input) {
  if (input === null || input === undefined || input === "") {
    return { date: null, month: null, status: "empty" };
  }

  if (typeof input === "number" && Number.isFinite(input)) {
    if (input >= 1 && input <= 2958465) {
      const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(input) * 86400000);
      return validCalendarDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()) ||
        { date: null, month: null, status: "invalid" };
    }
    return { date: null, month: null, status: "invalid" };
  }

  const raw = String(input).trim();
  if (!raw) return { date: null, month: null, status: "empty" };

  const isoDate = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T ])/);
  if (isoDate) {
    return validCalendarDate(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3])) ||
      { date: null, month: null, status: "invalid" };
  }

  if (/^\d{8}$/.test(raw)) {
    return validCalendarDate(Number(raw.slice(0, 4)), Number(raw.slice(4, 6)), Number(raw.slice(6, 8))) ||
      { date: null, month: null, status: "invalid" };
  }

  if (/^\d{5,6}$/.test(raw)) {
    const serial = Number(raw);
    if (serial >= 1 && serial <= 2958465) {
      const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      return validCalendarDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()) ||
        { date: null, month: null, status: "invalid" };
    }
  }

  const localDate = raw.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/);
  if (!localDate) return { date: null, month: null, status: "invalid" };

  const first = Number(localDate[1]);
  const second = Number(localDate[2]);
  const yearRaw = Number(localDate[3]);
  const year = localDate[3].length === 2 ? (yearRaw >= 70 ? 1900 + yearRaw : 2000 + yearRaw) : yearRaw;

  if (first === second) return validCalendarDate(year, first, second) ||
    { date: null, month: null, status: "invalid" };
  if (first > 12 && second <= 12) return validCalendarDate(year, second, first) ||
    { date: null, month: null, status: "invalid" };
  if (second > 12 && first <= 12) return validCalendarDate(year, first, second) ||
    { date: null, month: null, status: "invalid" };
  if (first <= 12 && second <= 12) return { date: null, month: null, status: "ambiguous" };
  return { date: null, month: null, status: "invalid" };
}
