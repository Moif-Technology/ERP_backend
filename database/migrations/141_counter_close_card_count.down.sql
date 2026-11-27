ALTER TABLE ops.counter_close
  DROP COLUMN IF EXISTS card_to_be_collected,
  DROP COLUMN IF EXISTS collected_card,
  DROP COLUMN IF EXISTS card_difference;
