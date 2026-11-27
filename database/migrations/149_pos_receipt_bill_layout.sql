-- Counter POS Control Panel: bill layout — per-field size / boldness / hide and which dotted lines print.
-- JSON { fields: { trn: { size, weight, hide } }, lines: { lineTax: false } }; Counter-pos src/lib/posSettings.js.
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES
  ('POS', 'receipt_bill_layout', 'Bill Layout (fields / dotted lines)', 'text', '', 'RECEIPT', 49, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
