// ============================================================
// MODUL: STEUERLOGIK
// ============================================================
const Tax = (() => {
  function getCitRulesForYear(year, stateSettings) {
    return stateSettings?.citRulesByYear?.[year]
      || CIT_RULES_BY_YEAR[year]
      || stateSettings?.citRules
      || DEFAULT_CIT_RULES;
  }

  function getMinTaxRulesForYear(year, stateSettings) {
    return stateSettings?.minTaxRulesByYear?.[year]
      || MIN_TAX_RULES_BY_YEAR[year]
      || stateSettings?.minTaxRules
      || DEFAULT_MIN_TAX;
  }

  function isManagingDirectorLoan(t) {
    if (!t || t.type !== 'expense') return false;
    const category = String(t.category || '').toLowerCase();
    const text = `${t.description || ''} ${t.notes || ''}`.toLowerCase();
    if (category.includes('darlehen an geschäftsführer') || category.includes('darlehen an geschaeftsfuehrer')) return true;
    return (text.includes('darlehen') || text.includes('loan'))
      && (text.includes('geschäftsführer') || text.includes('geschaeftsfuehrer') || text.includes('director'));
  }

  function isDeductibleExpense(t) {
    return t?.type === 'expense' && t.deductible !== false && !isManagingDirectorLoan(t);
  }

  function vatSummary(transactions, year, quarter) {
    let outputVat = 0, inputVat = 0, rcBase = 0;
    const filtered = transactions.filter(t => {
      if (!t.date) return false;
      const yr = t.date.slice(0,4); const q = Math.ceil(parseInt(t.date.slice(5,7))/3);
      if (year && yr !== String(year)) return false;
      if (quarter && q !== quarter) return false;
      return true;
    });
    for (const t of filtered) {
      if (t.type === 'income' && t.vatTreatment === 'domestic_taxable_income') outputVat += (t.vatAmount || 0);
      if (t.type === 'expense' && ['domestic_taxable_expense'].includes(t.vatTreatment)) inputVat += (t.vatAmount || 0);
      if (['eu_b2b_rc_expense','eu_b2b_rc_income'].includes(t.vatTreatment)) rcBase += (t.netAmount || 0);
    }
    return { outputVat, inputVat, balance: outputVat - inputVat, rcBase };
  }

  function citEstimate(transactions, year) {
    const state = State.get();
    const txYear = transactions.filter(t => t.date && t.date.startsWith(String(year)));
    const revenue = txYear.filter(t=>t.type==='income').reduce((s,t)=>s+(t.netAmount||0),0);
    const expenses = txYear.filter(isDeductibleExpense).reduce((s,t)=>s+(t.grossAmount||0),0);
    const nonDeductibleExpenses = txYear.filter(t => t.type === 'expense' && !isDeductibleExpense(t)).reduce((s,t)=>s+(t.grossAmount||0),0);
    const depreciation = moneyRound((state.assets || []).reduce((sum, asset) => sum + (assetTaxDepreciation(asset, year) ?? 0), 0));
    const profit = revenue - expenses - depreciation;
    const taxBase = Math.max(0, profit);
    const rules = getCitRulesForYear(year, state.settings);
    let rate = 0.21;
    for (const r of rules) { if (revenue <= r.revenueUpTo) { rate = r.rate; break; } }
    const citEstimated = taxBase * rate;
    const minRules = getMinTaxRulesForYear(year, state.settings);
    let minTax = 0;
    for (const r of minRules) { if (revenue <= r.revenueUpTo) { minTax = r.amount; break; } }
    const taxPayable = Math.max(citEstimated, minTax);
    return { revenue, expenses, nonDeductibleExpenses, depreciation, profit, taxBase, rate, citEstimated, minTax, taxPayable };
  }

  function classifyFttTransaction(t, rules) {
    if (!t?.date || !rules) return { bucket: 'ignored', taxableAmount: 0, tax: 0, label: 'Nicht berücksichtigt' };
    if (rules.effectiveFrom && t.date < rules.effectiveFrom) return { bucket: 'ignored', taxableAmount: 0, tax: 0, label: 'Vor Wirksamkeit' };
    const amount = Math.abs(parseFloat(t.grossAmount || 0));
    if (!amount) return { bucket: 'ignored', taxableAmount: 0, tax: 0, label: 'Ohne Betrag' };

    if (t.fttType === 'exempt') return { bucket: 'exempt', taxableAmount: 0, tax: 0, label: 'Befreit' };
    if (t.fttType === 'internal') return { bucket: 'internal', taxableAmount: 0, tax: 0, label: 'Interne Überweisung' };
    if (t.fttType === 'card') return { bucket: 'card', taxableAmount: 0, tax: 0, label: 'Kartenzahlung / Jahresgebühr separat' };

    if (t.fttType === 'cash') {
      const tax = moneyRound(amount * (rules.cashRate || 0));
      return { bucket: 'cash', taxableAmount: amount, tax, label: 'Barabhebung' };
    }

    const isOutgoing = t.type === 'expense';
    const shouldTaxAsDebit = t.fttType === 'debit' || (!t.fttType && isOutgoing);
    if (shouldTaxAsDebit) {
      const cap = rules.debitCapPerTx == null ? Infinity : rules.debitCapPerTx;
      const tax = moneyRound(Math.min(amount * (rules.debitRate || 0), cap));
      return { bucket: t.fttType === 'debit' ? 'debit_manual' : 'debit_auto', taxableAmount: amount, tax, label: t.fttType === 'debit' ? 'Belastung manuell' : 'Belastung automatisch' };
    }

    return { bucket: 'ignored', taxableAmount: 0, tax: 0, label: 'Nicht steuerpflichtig' };
  }

  function fttSummary(transactions, year) {
    const rules = { ...FTT_RULES, ...(State.get().settings.fttRules || {}) };
    const txYear = transactions.filter(t=>t.date&&t.date.startsWith(String(year)));
    let debitTax = 0, cashTax = 0, autoDebitTax = 0, manualDebitTax = 0;
    let taxableDebitBase = 0, taxableCashBase = 0;
    let exemptCount = 0, internalCount = 0, ignoredCount = 0;

    const details = txYear.map(t => {
      const item = classifyFttTransaction(t, rules);
      if (item.bucket === 'debit_auto' || item.bucket === 'debit_manual') {
        debitTax += item.tax;
        taxableDebitBase += item.taxableAmount;
        if (item.bucket === 'debit_auto') autoDebitTax += item.tax;
        else manualDebitTax += item.tax;
      } else if (item.bucket === 'cash') {
        cashTax += item.tax;
        taxableCashBase += item.taxableAmount;
      } else if (item.bucket === 'exempt') exemptCount += 1;
      else if (item.bucket === 'internal') internalCount += 1;
      else ignoredCount += 1;
      return { ...t, fttComputed: item };
    });

    const cardFee = moneyRound((parseInt(rules.businessCardCount || 0, 10) || 0) * (rules.cardAnnualFee || 0));
    return {
      rules,
      details,
      debitTax: moneyRound(debitTax),
      cashTax: moneyRound(cashTax),
      autoDebitTax: moneyRound(autoDebitTax),
      manualDebitTax: moneyRound(manualDebitTax),
      taxableDebitBase: moneyRound(taxableDebitBase),
      taxableCashBase: moneyRound(taxableCashBase),
      cardFee,
      exemptCount,
      internalCount,
      ignoredCount,
      total: moneyRound(debitTax + cashTax + cardFee)
    };
  }

  function calcVatAmounts(net, rate) {
    const vat = Math.round(net * rate * 100) / 100;
    return { netAmount: net, vatRate: rate, vatAmount: vat, grossAmount: net + vat };
  }

  function assetDepreciation(asset) {
    const cost = asset.acquisitionCost || 0;
    const years = asset.depreciationYears || 1;
    return { annual: cost / years, monthly: cost / years / 12, totalYears: years };
  }

  function assetTaxDepreciation(asset, year) {
    const placedInService = /^(\d{4})-(0[1-9]|1[0-2])-\d{2}$/.exec(asset.depreciationStartDate || '');
    const share = asset.taxDepreciationPercent;
    const years = Number(asset.depreciationYears);
    const cost = Math.round(Number(asset.acquisitionCost) * 100);
    if (!placedInService || !Number.isFinite(share) || share < 0 || share > 100 ||
        !Number.isInteger(years) || years < 1 || !Number.isSafeInteger(cost) || cost <= 0) return null;

    const elapsedYears = Number(year) - Number(placedInService[1]);
    const firstMonth = Number(placedInService[2]);
    const finalYear = years - (firstMonth === 1 ? 1 : 0);
    if (!Number.isInteger(elapsedYears) || elapsedYears < 0 || elapsedYears > finalYear) return 0;

    const annual = Math.round(cost / years);
    const firstYear = Math.round(cost * (13 - firstMonth) / (years * 12));
    const alreadyDepreciated = elapsedYears === 0 ? 0 : firstYear + (elapsedYears - 1) * annual;
    const remaining = Math.max(0, cost - alreadyDepreciated);
    // The last year absorbs the first year's unused months and rounding residual.
    const deduction = elapsedYears === finalYear ? remaining : Math.min(remaining, elapsedYears === 0 ? firstYear : annual);
    return Math.round(deduction * share / 100) / 100;
  }

  return { vatSummary, citEstimate, fttSummary, classifyFttTransaction, calcVatAmounts, assetDepreciation, assetTaxDepreciation, isManagingDirectorLoan, isDeductibleExpense };
})();

