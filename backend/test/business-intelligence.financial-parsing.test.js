import test from "node:test";
import assert from "node:assert/strict";
import {
  inferCurrencyFromColumn,
  parseFinancialAmount,
  parseFinancialDate
} from "../src/modules/business-intelligence/financial-parsing.js";

test("parses French decimal commas and grouped amounts", () => {
  const result = parseFinancialAmount("6 130,77 USD");
  assert.equal(result.value, 6130.77);
  assert.equal(result.status, "valid");
  assert.equal(result.currencyCode, "USD");
});

test("parses English decimal points and comma grouping", () => {
  const result = parseFinancialAmount("1,234.56 USD");
  assert.equal(result.value, 1234.56);
  assert.equal(result.currencyCode, "USD");
});

test("parses French decimal commas with dot thousands grouping", () => {
  assert.equal(parseFinancialAmount("1.234,56 EUR").value, 1234.56);
});

test("parses narrow no-break spaces as grouping separators", () => {
  assert.equal(parseFinancialAmount("6\u202f130,77").value, 6130.77);
});

test("parses accounting negatives and trailing currency codes", () => {
  const result = parseFinancialAmount("(1 200,50 EUR)");
  assert.equal(result.value, -1200.5);
  assert.equal(result.currencyCode, "EUR");
});

test("keeps three-digit separator cases ambiguous instead of guessing", () => {
  assert.equal(parseFinancialAmount("1,234").status, "ambiguous");
  assert.equal(parseFinancialAmount("1.234").status, "ambiguous");
});

test("rejects malformed grouping and unsupported characters", () => {
  assert.equal(parseFinancialAmount("12,34,567").status, "invalid");
  assert.equal(parseFinancialAmount("12abc34").status, "invalid");
});

test("recognises explicit currency suffixes only", () => {
  assert.equal(inferCurrencyFromColumn("Total_Amount_USD"), "USD");
  assert.equal(inferCurrencyFromColumn("Revenue_EUR"), "EUR");
  assert.equal(inferCurrencyFromColumn("Amount"), null);
});

test("parses ISO dates without timezone drift", () => {
  assert.deepEqual(parseFinancialDate("2026-10-31"), {
    date: "2026-10-31", month: "2026-10", status: "valid"
  });
});

test("parses unambiguous French and US day/month date forms", () => {
  assert.equal(parseFinancialDate("31/10/2026").date, "2026-10-31");
  assert.equal(parseFinancialDate("10/31/2026").date, "2026-10-31");
});

test("flags ambiguous day/month dates rather than guessing", () => {
  assert.equal(parseFinancialDate("01/02/2026").status, "ambiguous");
});

test("rejects invalid calendar dates", () => {
  assert.equal(parseFinancialDate("31/02/2026").status, "invalid");
});

test("parses Excel date serial values", () => {
  assert.equal(parseFinancialDate(45000).date, "2023-03-15");
});


test("flags generic dollar symbols without a reliable currency context", () => {
  const result = parseFinancialAmount("$1,234.56");
  assert.equal(result.status, "valid");
  assert.equal(result.value, 1234.56);
  assert.equal(result.currencyAmbiguous, true);
  assert.equal(result.currencyAmbiguousReason, "dollar_symbol");
});

test("keeps CFA amounts eligible for an explicitly XOF or XAF workspace currency", () => {
  const result = parseFinancialAmount("6 130 FCFA");
  assert.equal(result.value, 6130);
  assert.equal(result.currencyAmbiguous, true);
  assert.equal(result.currencyAmbiguousReason, "cfa_currency");
});

test("rejects malformed repeated decimal separators", () => {
  assert.equal(parseFinancialAmount("1,234,56").status, "invalid");
  assert.equal(parseFinancialAmount("1.234.56").status, "invalid");
});


test("rejects contradictory negative signs", () => {
  assert.equal(parseFinancialAmount("(-20.00)").status, "invalid");
  assert.equal(parseFinancialAmount("-20.00-").status, "invalid");
});

test("supports additional explicit ISO currency codes", () => {
  assert.equal(parseFinancialAmount("125.50 NZD").currencyCode, "NZD");
  assert.equal(parseFinancialAmount("125.50 SGD").currencyCode, "SGD");
  assert.equal(inferCurrencyFromColumn("Amount_HKD"), "HKD");
});
