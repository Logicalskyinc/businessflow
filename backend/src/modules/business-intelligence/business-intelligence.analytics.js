import { createHash } from "node:crypto";
import { inferCurrencyFromColumn, parseFinancialAmount, parseFinancialDate } from "./financial-parsing.js";

const uniqueText = value => String(value ?? "").trim().toLowerCase();

export function buildBusinessInsights({ profile, imports = [], goals = [], experiments = [], memory = [] }) {
  const rows = [], datasetNames = [], additionalColumnFindings = [];
  const importFingerprints = new Map();
  const duplicateImportGroups = [];
  let revenueMapped = false, revenueDateMapped = false, customerMapped = false, productMapped = false, dateMapped = false;
  const revenueSourceColumns = new Set();
  let missingRevenueValues = 0, invalidRevenueValues = 0, ambiguousRevenueValues = 0;
  let currencyAmbiguousValues = 0, currencyConflictValues = 0, assumedWorkspaceCurrencyValues = 0, revenueValueCount = 0;
  let missingDateValues = 0, invalidDateValues = 0, ambiguousDateValues = 0;
  const revenueBuckets = new Map();
  const customerIds = new Set(), customerFrequency = new Map(), productFrequency = new Map(), dateValues = [];
  for (const dataset of imports) {
    const mapping = dataset.column_mapping && typeof dataset.column_mapping === "object" ? dataset.column_mapping : {};
    const datasetRows = Array.isArray(dataset.rows) ? dataset.rows : [];
    const stableSerialize = value => {
      if (Array.isArray(value)) return "[" + value.map(stableSerialize).join(",") + "]";
      if (value && typeof value === "object") {
        return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableSerialize(value[key])).join(",") + "}";
      }
      return JSON.stringify(value);
    };
    const fingerprintPayload = stableSerialize({
      columns: Array.isArray(dataset.columns) ? [...dataset.columns].sort() : [],
      mapping: Object.fromEntries(Object.entries(mapping).sort(([left], [right]) => left.localeCompare(right))),
      rows: datasetRows.map(stableSerialize).sort()
    });
    const fingerprint = createHash("sha256").update(fingerprintPayload).digest("hex");
    const previousImport = importFingerprints.get(fingerprint);
    if (previousImport) duplicateImportGroups.push({
      names: [previousImport, String(dataset.name || dataset.source_filename || dataset.id || "Unnamed dataset")]
    });
    else importFingerprints.set(fingerprint, String(dataset.name || dataset.source_filename || dataset.id || "Unnamed dataset"));
    const fields = {};
    for (const [column, field] of Object.entries(mapping)) if (field) fields[field] = column;
    revenueMapped ||= Boolean(fields.revenue);
    revenueDateMapped ||= Boolean(fields.revenue && fields.order_date);
    const sourceColumnCurrency = fields.revenue ? inferCurrencyFromColumn(fields.revenue) : null;
    if (fields.revenue) revenueSourceColumns.add(fields.revenue);
    customerMapped ||= Boolean(fields.customer_id || fields.email || fields.customer_name);
    productMapped ||= Boolean(fields.product);
    dateMapped ||= Boolean(fields.order_date);
    datasetNames.push({ id: dataset.id, name: dataset.name, filename: dataset.source_filename, rowCount: dataset.row_count });
    const mappedColumns = new Set(Object.values(fields).filter(Boolean));
    const sourceColumns = Array.isArray(dataset.columns) && dataset.columns.length
      ? dataset.columns.map(column => typeof column === "string" ? column : column?.name).filter(Boolean)
      : [...new Set(datasetRows.flatMap(row => row && typeof row === "object" ? Object.keys(row) : []))];
    for (const column of sourceColumns) {
      if (mappedColumns.has(column)) continue;
      const values = datasetRows.map(row => String(row?.[column] ?? "").trim()).filter(Boolean);
      if (values.length < 2) continue;
      const numbers = values.map(value => parseFinancialAmount(value));
      const validNumbers = numbers.filter(value => value.status === "valid" && value.value !== null).map(value => value.value);
      if (validNumbers.length >= 2 && validNumbers.length / values.length >= 0.7) {
        const total = validNumbers.reduce((sum, value) => sum + value, 0);
        additionalColumnFindings.push({
          dataset: dataset.name, column, kind: "numeric",
          summary: validNumbers.length + " of " + values.length + " non-empty values are numeric; average " +
            (total / validNumbers.length).toLocaleString("en-US", { maximumFractionDigits: 2 }) +
            ", range " + Math.min(...validNumbers).toLocaleString("en-US", { maximumFractionDigits: 2 }) +
            " to " + Math.max(...validNumbers).toLocaleString("en-US", { maximumFractionDigits: 2 })
        });
        continue;
      }
      const frequencies = new Map();
      for (const value of values) frequencies.set(value, (frequencies.get(value) || 0) + 1);
      const common = [...frequencies.entries()].sort((left, right) => right[1] - left[1]).slice(0, 3);
      if (frequencies.size > 1) {
        additionalColumnFindings.push({
          dataset: dataset.name, column, kind: "category",
          summary: frequencies.size + " distinct values; most common: " +
            common.map(([value, count]) => value + " (" + count + ")").join(", ")
        });
      }
    }
    for (const sourceRow of datasetRows) {
      const row = sourceRow && typeof sourceRow === "object" ? sourceRow : {};
      rows.push(row);
      let parsedAmount = null;
      let amountCurrency = null;
      if (fields.revenue) {
        parsedAmount = parseFinancialAmount(row[fields.revenue]);
        if (parsedAmount.status === "empty") {
          missingRevenueValues++;
        } else if (parsedAmount.status === "ambiguous") {
          ambiguousRevenueValues++;
        } else if (parsedAmount.status !== "valid" || parsedAmount.value === null) {
          invalidRevenueValues++;
        } else {
          const workspaceCurrency = String(profile.currency_code || "").toUpperCase();
          const symbolCurrencyCodes = {
            dollar_symbol: ["USD", "CAD", "AUD", "NZD", "SGD", "HKD"],
            yen_symbol: ["JPY", "CNY"],
            franc_symbol: ["CHF"],
            cfa_currency: ["XOF", "XAF"]
          };
          const compatibleSymbolCurrencies = symbolCurrencyCodes[parsedAmount.currencyAmbiguousReason] || [];
          const symbolCanUseWorkspaceCurrency = compatibleSymbolCurrencies.includes(workspaceCurrency);
          const symbolConflictsWithColumn = Boolean(
            parsedAmount.currencyAmbiguous && sourceColumnCurrency &&
            !compatibleSymbolCurrencies.includes(sourceColumnCurrency)
          );
          if (symbolConflictsWithColumn) {
            currencyConflictValues++;
          } else if (parsedAmount.currencyAmbiguous && !sourceColumnCurrency && !symbolCanUseWorkspaceCurrency) {
            currencyAmbiguousValues++;
          } else if (parsedAmount.currencyCode && sourceColumnCurrency && parsedAmount.currencyCode !== sourceColumnCurrency) {
            currencyConflictValues++;
          } else {
            amountCurrency = parsedAmount.currencyCode || sourceColumnCurrency ||
              (parsedAmount.currencyAmbiguous ? String(profile.currency_code).toUpperCase() : null) ||
              String(profile.currency_code || "UNSPECIFIED").toUpperCase();
            if (!parsedAmount.currencyCode && !sourceColumnCurrency && !parsedAmount.currencyAmbiguous && profile.currency_code) {
              assumedWorkspaceCurrencyValues++;
            }
            let bucket = revenueBuckets.get(amountCurrency);
            if (!bucket) {
              bucket = { total: 0, records: 0, monthlyRevenue: new Map() };
              revenueBuckets.set(amountCurrency, bucket);
            }
            bucket.total += parsedAmount.value;
            bucket.records++;
            revenueValueCount++;
          }
        }
      }
      if (fields.customer_id || fields.email || fields.customer_name) {
        const customer = uniqueText(row[fields.customer_id] || row[fields.email] || row[fields.customer_name]);
        if (customer) { customerIds.add(customer); customerFrequency.set(customer, (customerFrequency.get(customer) || 0) + 1); }
      }
      if (fields.product) {
        const product = String(row[fields.product] ?? "").trim();
        if (product) productFrequency.set(product, (productFrequency.get(product) || 0) + 1);
      }
      if (fields.order_date) {
        const parsedDate = parseFinancialDate(row[fields.order_date]);
        if (parsedDate.status === "empty") {
          missingDateValues++;
        } else if (parsedDate.status === "ambiguous") {
          ambiguousDateValues++;
        } else if (parsedDate.status !== "valid" || !parsedDate.date) {
          invalidDateValues++;
        } else {
          dateValues.push(parsedDate.date);
          if (fields.revenue && parsedAmount?.status === "valid" && amountCurrency) {
            const bucket = revenueBuckets.get(amountCurrency);
            if (bucket) bucket.monthlyRevenue.set(parsedDate.month, (bucket.monthlyRevenue.get(parsedDate.month) || 0) + parsedAmount.value);
          }
        }
      }
    }
  }
  const activeGoals = goals.filter(goal => goal.status === "active");
  const activeExperiments = experiments.filter(experiment => ["planned", "running"].includes(experiment.status));
  const repeatCustomers = [...customerFrequency.values()].filter(count => count > 1).length;
  const topProductCandidate = [...productFrequency.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  const topProduct = topProductCandidate && topProductCandidate[1] > 1 ? topProductCandidate : null;
  const progressGoals = activeGoals.map(goal => {
    const target = Number(goal.target_value), current = Number(goal.current_value);
    return { id: goal.id, title: goal.title, status: goal.status, metric: goal.metric_name,
      currentValue: Number.isFinite(current) ? current : null, targetValue: Number.isFinite(target) ? target : null,
      progressPercent: Number.isFinite(target) && target > 0 && Number.isFinite(current) ? Math.max(0, Math.min(100, Math.round(current / target * 100))) : null };
  });
  const revenueSources = [...revenueSourceColumns];
  const sourceCurrencies = [...revenueBuckets.keys()].sort();
  const sourceCurrency = sourceCurrencies.length === 1 ? sourceCurrencies[0] : null;
  const currencyMismatch = Boolean(profile.currency_code && sourceCurrencies.some(currency => currency !== String(profile.currency_code).toUpperCase()));
  const sortedRevenueBuckets = sourceCurrencies.map(currency => {
    const bucket = revenueBuckets.get(currency);
    return {
      currency,
      total: Number(bucket.total.toFixed(2)),
      records: bucket.records,
      monthlyRevenue: [...bucket.monthlyRevenue.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([month, total]) => ({ month, total: Number(total.toFixed(2)) }))
    };
  });
  const singleCurrencyBucket = sourceCurrencies.length === 1 ? revenueBuckets.get(sourceCurrency) : null;
  const monthlyRevenue = singleCurrencyBucket
    ? [...singleCurrencyBucket.monthlyRevenue.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([month, total]) => ({ month, total: Number(total.toFixed(2)) }))
    : [];
  const monthOrdinal = month => {
    const [year, value] = month.split("-").map(Number);
    return year * 12 + value - 1;
  };
  const missingRevenueMonths = [];
  if (monthlyRevenue.length > 1) {
    const present = new Set(monthlyRevenue.map(point => point.month));
    for (let ordinal = monthOrdinal(monthlyRevenue[0].month); ordinal <= monthOrdinal(monthlyRevenue.at(-1).month); ordinal++) {
      const year = Math.floor(ordinal / 12);
      const month = ordinal % 12 + 1;
      const key = year + "-" + String(month).padStart(2, "0");
      if (!present.has(key)) missingRevenueMonths.push(key);
    }
  }
  const insights = [];
  if (additionalColumnFindings.length) {
    const selected = additionalColumnFindings.slice(0, 5);
    insights.push({
      type: "column_patterns", priority: "normal", title: "Patterns in additional dataset columns",
      summary: selected.map(item => item.column + " (" + item.dataset + "): " + item.summary).join(". ") +
        (additionalColumnFindings.length > selected.length ? ". " + (additionalColumnFindings.length - selected.length) + " more columns were profiled." : "."),
      evidence: "Calculated from non-empty values in imported columns that were not assigned to standard BusinessFlow fields.",
      recommendedAction: "Confirm what these columns represent, then map useful fields to the appropriate BusinessFlow metric. These exploratory patterns are not automatically treated as revenue, customers, or sales."
    });
  }
  if (!rows.length) insights.push({
    type: "data_needed", priority: "high", title: "Connect your first business dataset",
    summary: "BusinessFlow has no imported business records to analyse yet. Your saved goals and workspace context remain available, but revenue and customer conclusions would be guesses.",
    evidence: "0 imported records", recommendedAction: "Import a CSV or Excel file containing sales, orders, or customer records."
  });
  else {
    insights.push({ type: "coverage", priority: "normal", title: "Business data is available for analysis",
      summary: "BusinessFlow analysed " + rows.length + " imported records across " + imports.length + " dataset" + (imports.length === 1 ? "" : "s") + ".",
      evidence: datasetNames.map(item => item.name + " (" + item.rowCount + " rows)").join("; "),
      recommendedAction: "Review the mapped fields and keep this dataset updated as new business activity occurs." });
    if (revenueMapped) {
      const revenueSummary = !revenueValueCount
        ? "No revenue cells could be safely included in a financial total."
        : sourceCurrencies.length > 1
          ? "The imported records contain amounts in multiple currencies: " + sortedRevenueBuckets.map(item => item.currency + " " + item.total.toLocaleString("en-US", { maximumFractionDigits: 2 })).join("; ") + ". These totals are kept separate and are not added together."
          : "The imported records contain " + revenueValueCount + " readable revenue values totalling " +
            sortedRevenueBuckets[0].total.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " " + sourceCurrency + ".";
      const revenueQuality = [
        missingRevenueValues ? missingRevenueValues + " revenue cells are blank." : "",
        invalidRevenueValues ? invalidRevenueValues + " revenue cells contain invalid values." : "",
        ambiguousRevenueValues ? ambiguousRevenueValues + " revenue cells use ambiguous decimal/thousands separators." : "",
        currencyAmbiguousValues ? currencyAmbiguousValues + " revenue cells use a currency symbol that cannot identify one currency." : "",
        currencyConflictValues ? currencyConflictValues + " revenue cells conflict with the currency in the mapped column name." : "",
        currencyMismatch ? "The imported source currency is " + sourceCurrencies.join(", ") + " while the workspace currency is " + profile.currency_code + ". Currency totals are kept separate and are not converted." : "",
        !revenueDateMapped ? "Revenue and date are not both mapped in the same dataset, so no monthly trend can be verified." : "",
        missingRevenueMonths.length ? missingRevenueMonths.length + " months between the observed dates have no imported rows; they are not treated as zero revenue." : ""
      ].filter(Boolean);
      insights.push({
        type: "revenue", priority: currencyMismatch || currencyAmbiguousValues || currencyConflictValues ? "high" : "normal",
        title: "Revenue recorded in imported data",
        summary: revenueSummary,
        evidence: revenueQuality.length ? revenueQuality.join(" ") : "Mapped revenue cells were parsed and grouped without mixing currencies.",
        recommendedAction: currencyMismatch
          ? "Confirm whether the imported amounts are in " + sourceCurrencies.join(" and ") + " or " + profile.currency_code + " before making financial comparisons."
          : sourceCurrencies.length > 1
            ? "Keep currency totals separate. Add an approved exchange-rate source and conversion date before comparing them in one base currency."
            : ambiguousRevenueValues || invalidRevenueValues || currencyAmbiguousValues || currencyConflictValues || missingRevenueValues
              ? "Review the flagged amount cells and confirm source currency and decimal conventions before relying on the totals."
              : "Compare this total with the next reporting period after importing updated records."
      });
    } else if (!revenueMapped) insights.push({
      type: "mapping", priority: "high", title: "Revenue is not mapped yet",
      summary: "The imported dataset does not identify a revenue or transaction-amount column, so BusinessFlow cannot calculate a verified revenue total.",
      evidence: rows.length + " records analysed; no revenue field mapped",
      recommendedAction: "Review the import column mapping and assign the correct amount column to Revenue."
    });
    if (customerMapped) insights.push({
      type: "customers", priority: repeatCustomers ? "normal" : "low", title: "Customer coverage",
      summary: customerIds.size + " distinct customers were identified in the imported records." + (repeatCustomers ? " " + repeatCustomers + " customers appear more than once." : " No repeat-customer pattern was found in these records."),
      evidence: "Customer identity was matched using the mapped customer ID, email, or customer name.",
      recommendedAction: repeatCustomers ? "Review repeat-customer frequency and identify which services or offers encourage another purchase." : "Import a longer customer history before drawing conclusions about retention."
    });
    else insights.push({
      type: "mapping", priority: "normal", title: "Customer identity is not mapped",
      summary: "BusinessFlow cannot estimate distinct or repeat customers without a customer ID, email, or customer-name field.",
      evidence: rows.length + " imported records", recommendedAction: "Map a stable customer identifier when reviewing your dataset."
    });
    if (topProduct) insights.push({
      type: "product", priority: "normal", title: "Most frequent product or service",
      summary: topProduct[0] + " appears most often in the imported records.",
      evidence: topProduct[1] + " records for this product or service",
      recommendedAction: "Compare its revenue and repeat-customer contribution before prioritising it."
    });
    else if (productMapped && productFrequency.size) insights.push({
      type: "product_mix", priority: "low", title: "No repeat-leading service identified",
      summary: "No product or service appears more than once in the imported records, so the dataset does not support naming a most frequent service.",
      evidence: productFrequency.size + " distinct product or service values were found; the highest frequency is " + topProductCandidate[1] + ".",
      recommendedAction: "Check whether the mapped column contains a service name or a unique job/invoice code. Map the actual service category before comparing service popularity."
    });
  }
  if (activeGoals.length) {
    const measurable = progressGoals.filter(goal => goal.progressPercent !== null);
    insights.push({ type: "goals", priority: "normal", title: "Active goals need regular review",
      summary: activeGoals.length + " active goal" + (activeGoals.length === 1 ? "" : "s") + " are being tracked." + (measurable.length ? " " + measurable.filter(goal => goal.progressPercent >= 100).length + " measurable goals have reached their target." : " Add current and target values to make progress measurable."),
      evidence: measurable.length + " of " + activeGoals.length + " active goals have numeric progress values.",
      recommendedAction: "Update goal progress after each reporting cycle and connect experiments to the goal they are intended to improve." });
  }
  if (activeExperiments.length) insights.push({
    type: "experiments", priority: "normal", title: "Experiments are in progress",
    summary: activeExperiments.length + " planned or running experiment" + (activeExperiments.length === 1 ? " is" : "s are") + " available for review.",
    evidence: activeExperiments.map(item => item.title).join("; "),
    recommendedAction: "Record the outcome and success metric when each experiment finishes."
  });
  if (experiments.some(item => item.status === "completed" && !String(item.result_summary || "").trim())) insights.push({
    type: "learning", priority: "normal", title: "Completed experiments need their results",
    summary: "At least one completed experiment has no recorded result summary.",
    evidence: "Completed experiment records", recommendedAction: "Add the observed result so future decisions can use what the business learned."
  });
  const sortedDates = dateValues.sort();
  return {
    status: "ok", engine: "businessflow_rules_v1", generatedAt: new Date().toISOString(),
    business: { id: profile.id, name: profile.name, currencyCode: profile.currency_code || "XOF", primaryGoal: profile.primary_goal || null },
    coverage: { datasetCount: imports.length, recordsAnalysed: rows.length, duplicateDatasetCount: duplicateImportGroups.length, goalsCount: goals.length, activeGoalsCount: activeGoals.length,
      experimentsCount: experiments.length, activeExperimentsCount: activeExperiments.length, memoryCount: memory.length },
    metrics: {
      revenueTotal: !revenueMapped || !revenueValueCount || sourceCurrencies.length !== 1
        ? null : Number(singleCurrencyBucket.total.toFixed(2)),
      revenueCurrency: sourceCurrency || (sourceCurrencies.length > 1 ? "MULTIPLE" : profile.currency_code || "XOF"),
      revenueCurrencies: sourceCurrencies,
      revenueByCurrency: sortedRevenueBuckets,
      revenueRecords: revenueValueCount,
      revenueSourceColumns: revenueSources, revenueCurrencyFromColumn: Boolean(sourceCurrency && revenueSources.some(column => inferCurrencyFromColumn(column) === sourceCurrency)),
      customers: customerMapped ? customerIds.size : null, repeatCustomers: customerMapped ? repeatCustomers : null,
      averageOrderValue: revenueValueCount && sourceCurrencies.length === 1
        ? Number((singleCurrencyBucket.total / singleCurrencyBucket.records).toFixed(2)) : null,
      topProduct: topProduct ? { name: topProduct[0], records: topProduct[1] } : null,
      dateRange: sortedDates.length ? { from: sortedDates[0], to: sortedDates.at(-1) } : null,
      monthlyRevenue,
      monthlyRevenueByCurrency: sortedRevenueBuckets.map(item => ({ currency: item.currency, points: item.monthlyRevenue })),
      monthlyRevenueMissingMonths: missingRevenueMonths
    },
    dataQuality: {
      revenueMapped, revenueDateMapped, customerMapped, productMapped, dateMapped,
      duplicateImportCount: duplicateImportGroups.length,
      duplicateImportGroups,
      missingRevenueValues, invalidRevenueValues, ambiguousRevenueValues,
      currencyAmbiguousValues, currencyConflictValues, assumedWorkspaceCurrencyValues,
      missingDateValues, invalidDateValues, ambiguousDateValues,
      notes: !rows.length ? ["No imported records are available."] : [
        ...(!revenueMapped ? ["Revenue field is not mapped."] : []),
        ...(!customerMapped ? ["Customer identity is not mapped."] : []),
        ...(missingRevenueValues ? [missingRevenueValues + " revenue cells are blank and were excluded from totals."] : []),
        ...(invalidRevenueValues ? [invalidRevenueValues + " revenue cells are invalid and were excluded from totals."] : []),
        ...(ambiguousRevenueValues ? [ambiguousRevenueValues + " revenue cells have ambiguous separators and need review."] : []),
        ...(currencyAmbiguousValues ? [currencyAmbiguousValues + " revenue cells use ambiguous currency symbols and need a mapped currency or explicit ISO code."] : []),
        ...(currencyConflictValues ? [currencyConflictValues + " revenue cells conflict with the mapped source-column currency suffix."] : []),
        ...(assumedWorkspaceCurrencyValues ? [assumedWorkspaceCurrencyValues + " revenue values had no currency marker or source-column suffix and were interpreted using the workspace currency " + profile.currency_code + "."] : []),
        ...(currencyMismatch ? ["The imported source currency is " + sourceCurrencies.join(", ") + " while the workspace currency is " + profile.currency_code + ". Currency totals are kept separate and are not converted."] : []),
        ...(revenueMapped && !revenueDateMapped ? ["Revenue and date must both be mapped in the same import to calculate monthly revenue."] : []),
        ...(missingDateValues ? [missingDateValues + " date cells are blank and were excluded from monthly grouping."] : []),
        ...(invalidDateValues ? [invalidDateValues + " date cells are invalid and were excluded from monthly grouping."] : []),
        ...(ambiguousDateValues ? [ambiguousDateValues + " date cells are ambiguous and need an explicit date format."] : []),
        ...(missingRevenueMonths.length ? ["No imported rows were found in " + missingRevenueMonths.length + " months between observed months; these are not assumed to be zero."] : []),
        ...(duplicateImportGroups.length ? [
          duplicateImportGroups.length + " exact duplicate dataset import(s) were detected. All copies remain included in totals to avoid silently discarding records; review these imports because they may double-count transactions."
        ] : [])
      ]
    },
    goals: progressGoals, insights
  };
}
