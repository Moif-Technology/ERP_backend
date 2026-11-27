-- Tax on return bills in a counter close. total_tax stays the sales-only tax,
-- so X/Z print Net Tax = total_tax - total_refund_tax (same as Sales List Net VAT).
-- Closes taken before this migration keep 0 here.
ALTER TABLE ops.counter_close
  ADD COLUMN IF NOT EXISTS total_refund_tax NUMERIC(18,3) NOT NULL DEFAULT 0;
