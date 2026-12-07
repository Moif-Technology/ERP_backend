-- 158: Cash In / Cash Out — notes counted on the till (Counter-pos Cash In / Out screen, options set in
-- ERP POS Settings → Cash In / Cash Out options, migration 157).
-- Same shape as ops.counter_close.cash_denoms (145): [{"value":500,"count":3},{"value":0.5,"count":4}].
-- NULL = amount typed without counting notes, or entry saved before this migration (old entries keep
-- the counts as text in remarks). Shown per type on the X/Z slip and the ERP counter close detail.
ALTER TABLE ops.cash_in_out
  ADD COLUMN IF NOT EXISTS cash_denoms JSONB;
