import test from "node:test";
import assert from "node:assert/strict";
import { buildBusinessInsights } from "../src/modules/business-intelligence/business-intelligence.analytics.js";

const profile = { id: "business-1", name: "AB Cleaning Services", currency_code: "XOF" };

test("calculates metrics from mapped imported records", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "import-1", name: "Sales", source_filename: "sales.csv", row_count: 3,
      column_mapping: { Amount: "revenue", Customer: "customer_name", Service: "product", Date: "order_date" },
      rows: [
        { Amount: "10000", Customer: "Amina", Service: "Deep clean", Date: "2026-10-01" },
        { Amount: "15000", Customer: "Amina", Service: "Deep clean", Date: "2026-10-02" },
        { Amount: "5000", Customer: "Kofi", Service: "Standard clean", Date: "2026-10-03" }
      ] }],
    goals: [{ id: "g1", title: "Grow revenue", status: "active", current_value: 50, target_value: 100, metric_name: "orders" }],
    experiments: [{ title: "Test follow-up", status: "running" }], memory: [{ id: "m1" }]
  });
  assert.equal(result.engine, "businessflow_rules_v1");
  assert.equal(result.metrics.revenueTotal, 30000);
  assert.equal(result.metrics.customers, 2);
  assert.equal(result.metrics.repeatCustomers, 1);
  assert.equal(result.metrics.averageOrderValue, 10000);
  assert.equal(result.goals[0].progressPercent, 50);
  assert.equal(result.coverage.recordsAnalysed, 3);
  assert.ok(result.insights.some(item => item.type === "revenue"));
});

test("does not invent revenue or customer metrics when fields are unmapped", () => {
  const result = buildBusinessInsights({ profile, imports: [{ id: "i1", name: "Notes", row_count: 1, column_mapping: {}, rows: [{ note: "hello" }] }] });
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.metrics.customers, null);
  assert.ok(result.dataQuality.notes.includes("Revenue field is not mapped."));
});

test("profiles useful patterns in unmapped columns without treating them as business metrics", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "i2", name: "Operations", row_count: 4,
      columns: ["Amount paid", "Job type", "Zone"],
      column_mapping: {},
      rows: [
        { "Amount paid": "12000", "Job type": "Deep clean", Zone: "East" },
        { "Amount paid": "18000", "Job type": "Deep clean", Zone: "West" },
        { "Amount paid": "9000", "Job type": "Standard", Zone: "East" },
        { "Amount paid": "15000", "Job type": "Standard", Zone: "East" }
      ] }]
  });
  const pattern = result.insights.find(item => item.type === "column_patterns");
  assert.ok(pattern);
  assert.match(pattern.summary, /Amount paid/);
  assert.match(pattern.summary, /Job type/);
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.metrics.customers, null);
});

test("reports missing data without fabricating metrics", () => {
  const result = buildBusinessInsights({ profile });
  assert.equal(result.coverage.recordsAnalysed, 0);
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.metrics.customers, null);
  assert.equal(result.insights[0].type, "data_needed");
});


test("uses the explicit source currency suffix instead of relabelling USD amounts as workspace currency", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "currency-1", name: "USD sales", row_count: 1,
      column_mapping: { Total_Amount_USD: "revenue", Service_Date: "order_date" },
      rows: [{ Total_Amount_USD: "125.50", Service_Date: "2026-10-01" }] }]
  });
  assert.equal(result.metrics.revenueTotal, 125.5);
  assert.equal(result.metrics.revenueCurrency, "USD");
  assert.equal(result.metrics.revenueCurrencyFromColumn, true);
  assert.ok(result.dataQuality.notes.some(note => note.includes("workspace currency is XOF")));
  assert.equal(result.metrics.monthlyRevenue[0].total, 125.5);
});

test("does not call a unique job code the most frequent service", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "i3", name: "Jobs", row_count: 3,
      column_mapping: { "Job code": "product" },
      rows: [
        { "Job code": "ABC-JOB-001" },
        { "Job code": "ABC-JOB-002" },
        { "Job code": "ABC-JOB-003" }
      ] }]
  });
  assert.equal(result.metrics.topProduct, null);
  const finding = result.insights.find(item => item.type === "product_mix");
  assert.ok(finding);
  assert.match(finding.summary, /does not support naming a most frequent service/);
});


test("revenue insight uses the detected source currency and flags a workspace mismatch", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "currency-2", name: "USD sales", row_count: 1,
      column_mapping: { Total_Amount_USD: "revenue" },
      rows: [{ Total_Amount_USD: "540212.56" }] }]
  });
  const revenueInsight = result.insights.find(item => item.type === "revenue");
  assert.match(revenueInsight.summary, /540,212\.56 USD/);
  assert.match(revenueInsight.evidence, /workspace currency is XOF/);
  assert.match(revenueInsight.recommendedAction, /Confirm whether the imported amounts are in USD or XOF/);
});


test("parses French-formatted revenue without multiplying decimal commas", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "fr-1", name: "French sales", row_count: 2,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [
        { Amount: "6 130,77 USD", Date: "2026-01-15" },
        { Amount: "5 242,83 USD", Date: "2026-02-15" }
      ] }]
  });
  assert.equal(result.metrics.revenueTotal, 11373.6);
  assert.equal(result.metrics.revenueCurrency, "USD");
  assert.deepEqual(result.metrics.monthlyRevenue, [
    { month: "2026-01", total: 6130.77 },
    { month: "2026-02", total: 5242.83 }
  ]);
  assert.equal(result.dataQuality.invalidRevenueValues, 0);
});

test("does not guess ambiguous numeric separators or treat missing revenue as zero", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "ambiguous-1", name: "Needs review", row_count: 3,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [
        { Amount: "1,234", Date: "2026-01-01" },
        { Amount: "", Date: "2026-01-02" },
        { Amount: "0", Date: "2026-01-03" }
      ] }]
  });
  assert.equal(result.metrics.revenueTotal, 0);
  assert.equal(result.metrics.revenueRecords, 1);
  assert.equal(result.dataQuality.ambiguousRevenueValues, 1);
  assert.equal(result.dataQuality.missingRevenueValues, 1);
});

test("keeps mixed source currencies separate instead of adding unlike amounts", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [
      { id: "mixed-usd", name: "USD sales", row_count: 1,
        column_mapping: { Amount_USD: "revenue", Date: "order_date" },
        rows: [{ Amount_USD: "125.50", Date: "2026-01-01" }] },
      { id: "mixed-eur", name: "EUR sales", row_count: 1,
        column_mapping: { Amount_EUR: "revenue", Date: "order_date" },
        rows: [{ Amount_EUR: "200,25", Date: "2026-01-02" }] }
    ]
  });
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.metrics.revenueCurrency, "MULTIPLE");
  assert.deepEqual(result.metrics.revenueCurrencies, ["EUR", "USD"]);
  assert.deepEqual(result.metrics.revenueByCurrency.map(item => [item.currency, item.total]), [
    ["EUR", 200.25], ["USD", 125.5]
  ]);
  assert.deepEqual(result.metrics.monthlyRevenue, []);
});

test("preserves negative adjustments and zero as real revenue values", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "signed-1", name: "Adjustments", row_count: 3,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [
        { Amount: "-20.00", Date: "2026-01-01" },
        { Amount: "0", Date: "2026-01-15" },
        { Amount: "5.00", Date: "2026-03-01" }
      ] }]
  });
  assert.equal(result.metrics.revenueTotal, -15);
  assert.deepEqual(result.metrics.monthlyRevenue, [
    { month: "2026-01", total: -20 },
    { month: "2026-03", total: 5 }
  ]);
  assert.deepEqual(result.metrics.monthlyRevenueMissingMonths, ["2026-02"]);
  assert.ok(result.dataQuality.notes.some(note => note.includes("not assumed to be zero")));
});

test("counts ambiguous and missing dates without assigning them to a month", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [{ id: "dates-1", name: "Date quality", row_count: 3,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [
        { Amount: "10.00", Date: "01/02/2026" },
        { Amount: "20.00", Date: "31/10/2026" },
        { Amount: "30.00", Date: "" }
      ] }]
  });
  assert.equal(result.dataQuality.ambiguousDateValues, 1);
  assert.equal(result.dataQuality.missingDateValues, 1);
  assert.deepEqual(result.metrics.monthlyRevenue, [
    { month: "2026-10", total: 20 }
  ]);
  assert.deepEqual(result.metrics.dateRange, {
    from: "2026-10-31", to: "2026-10-31"
  });
});

test("does not create monthly revenue when date and revenue are mapped in different imports", () => {
  const result = buildBusinessInsights({
    profile,
    imports: [
      { id: "amount-only", name: "Amounts", row_count: 1,
        column_mapping: { Amount: "revenue" },
        rows: [{ Amount: "100.00" }] },
      { id: "date-only", name: "Dates", row_count: 1,
        column_mapping: { Date: "order_date" },
        rows: [{ Date: "2026-01-01" }] }
    ]
  });
  assert.equal(result.metrics.revenueTotal, 100);
  assert.deepEqual(result.metrics.monthlyRevenue, []);
  assert.equal(result.dataQuality.revenueDateMapped, false);
  assert.ok(result.dataQuality.notes.some(note => note.includes("same import")));
});


test("flags exact duplicate imports without silently dropping either dataset", () => {
  const dataset = {
    id: "duplicate-a", name: "January sales", source_filename: "january.csv", row_count: 1,
    columns: ["Amount", "Date"],
    column_mapping: { Amount: "revenue", Date: "order_date" },
    rows: [{ Amount: "100.00", Date: "2026-01-01" }]
  };
  const duplicate = { ...dataset, id: "duplicate-b", name: "January sales copy" };
  const result = buildBusinessInsights({ profile, imports: [dataset, duplicate] });
  assert.equal(result.metrics.revenueTotal, 200);
  assert.equal(result.coverage.duplicateDatasetCount, 1);
  assert.equal(result.dataQuality.duplicateImportCount, 1);
  assert.ok(result.dataQuality.notes.some(note => note.includes("All copies remain included")));
});


test("resolves CFA amounts only against an explicit XOF or XAF workspace currency", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "cfa-1", name: "CFA sales", row_count: 1,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [{ Amount: "6 130 FCFA", Date: "2026-01-01" }] }]
  });
  assert.equal(result.metrics.revenueTotal, 6130);
  assert.equal(result.metrics.revenueCurrency, "XOF");
  assert.equal(result.dataQuality.currencyAmbiguousValues, 0);
});

test("does not treat a generic dollar symbol as XOF revenue", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "dollar-1", name: "Unclear dollar sales", row_count: 1,
      column_mapping: { Amount: "revenue", Date: "order_date" },
      rows: [{ Amount: "$20.00", Date: "2026-01-01" }] }]
  });
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.dataQuality.currencyAmbiguousValues, 1);
});

test("rejects currency symbols that conflict with the mapped source currency", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "currency-conflict-1", name: "Conflicting source", row_count: 1,
      column_mapping: { Amount_XOF: "revenue", Date: "order_date" },
      rows: [{ Amount_XOF: "$20.00", Date: "2026-01-01" }] }]
  });
  assert.equal(result.metrics.revenueTotal, null);
  assert.equal(result.dataQuality.currencyConflictValues, 1);
});


test("reports when unmarked numeric revenue values inherit the workspace currency", () => {
  const result = buildBusinessInsights({
    profile: { ...profile, currency_code: "XOF" },
    imports: [{ id: "workspace-currency-1", name: "Unmarked values", row_count: 1,
      column_mapping: { Amount: "revenue" },
      rows: [{ Amount: "100" }] }]
  });
  assert.equal(result.metrics.revenueTotal, 100);
  assert.equal(result.metrics.revenueCurrency, "XOF");
  assert.equal(result.dataQuality.assumedWorkspaceCurrencyValues, 1);
  assert.ok(result.dataQuality.notes.some(note => note.includes("interpreted using the workspace currency XOF")));
});
