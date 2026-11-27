-- Counter POS receipt images (Control Panel): logo above the header, image under the footer.
-- Stored as small data:image/png|jpeg;base64 URLs (resized to thermal width by the till before upload).
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES
  ('POS', 'receipt_logo_image',   'Bill Logo Image',   'text', '', 'RECEIPT', 45, true),
  ('POS', 'receipt_footer_image', 'Bill Footer Image', 'text', '', 'RECEIPT', 46, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
