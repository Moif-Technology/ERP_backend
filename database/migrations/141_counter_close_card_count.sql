-- 141: Counter close — card counted at close (Counter-pos Z report).
-- card_to_be_collected = card sales + card tips + credit received by card (card machine batch total).
-- NULL on closes saved before this migration = card was not counted.
ALTER TABLE ops.counter_close
  ADD COLUMN IF NOT EXISTS card_to_be_collected NUMERIC(18,3),
  ADD COLUMN IF NOT EXISTS collected_card       NUMERIC(18,3),
  ADD COLUMN IF NOT EXISTS card_difference      NUMERIC(18,3);
