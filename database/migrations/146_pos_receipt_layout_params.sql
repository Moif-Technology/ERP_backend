-- Counter POS receipt layout: copies printed per bill + section toggles.
-- Header / footer text reuses heading1..7_counter (migration 113).
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES
  ('POS', 'receipt_copies',            'Bill Print Copies',          'number', '1', 'RECEIPT', 40, true),
  ('POS', 'receipt_show_arabic_title', 'Show Arabic Invoice Title',  'number', '1', 'RECEIPT', 41, true),
  ('POS', 'receipt_show_item_code',    'Show Item Code / VAT Line',  'number', '1', 'RECEIPT', 42, true),
  ('POS', 'receipt_show_tax_summary',  'Show Tax Details Table',     'number', '1', 'RECEIPT', 43, true),
  ('POS', 'receipt_show_barcode',      'Show Reprint Barcode',       'number', '1', 'RECEIPT', 44, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
