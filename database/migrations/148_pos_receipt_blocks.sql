-- Counter POS Control Panel: bill header / footer built from blocks (company fields, text, images).
-- Stored as JSON; each till draws the blocks at print time with its own branch details.
-- Replaces the single logo / footer image keys from 147 (never used: the save route was not deployed yet).
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES
  ('POS', 'receipt_header_blocks', 'Bill Header Blocks', 'text', '', 'RECEIPT', 47, true),
  ('POS', 'receipt_footer_blocks', 'Bill Footer Blocks', 'text', '', 'RECEIPT', 48, true)
ON CONFLICT (module, parameter_key) DO NOTHING;

UPDATE core.parameter_definition
SET is_active = false
WHERE module = 'POS' AND parameter_key IN ('receipt_logo_image', 'receipt_footer_image');
