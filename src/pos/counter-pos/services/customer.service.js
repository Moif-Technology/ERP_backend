import { pool } from '../../../config/db.js';
import * as customerRepo from '../repositories/customer.repository.js';
import { PM, normalizeBillPaymentMode } from '../utils/paymentModes.js';

/**
 * Search customers for the logged-in counter's company.
 * Customers are company-scoped (not branch-scoped) — same as VB CustomerLookupFrm.
 */
export async function searchCustomers(authStaff, q, limit = 30, maxCap = 200) {
  const companyId = Number(authStaff.company_id);
  const customers = await customerRepo.searchCustomers(pool, companyId, q, limit, maxCap);

  return customers.map(c => ({
    customerId:    c.customerId,
    customerCode:  c.customerCode,
    customerName:  c.customerName,
    mobileNo:      c.mobileNo    ?? null,
    telephone:     c.telephone   ?? null,
    address:       c.address     ?? null,
    taxRegNo:      c.taxRegNo    ?? null,
    paymentMode:   normalizeBillPaymentMode(c.paymentMode ?? PM.CASH),
    creditLimit:   c.creditLimit,
    creditBalance: c.creditBalance,
    // Tally-style outstanding: SUM(debit) - SUM(credit) from accounts.voucher_detail.
    // Falls back to the static credit_balance field if no voucher rows exist.
    osAmount:      c.osBalance != null ? c.osBalance : (c.creditBalance ?? 0),
    loyaltyStatus: c.loyaltyStatus ?? null,
    customerType:  c.customerType  ?? null,
  }));
}
