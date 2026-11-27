DELETE FROM core.parameter_definition
WHERE module = 'POS'
  AND parameter_key IN ('receipt_header_blocks', 'receipt_footer_blocks');

UPDATE core.parameter_definition
SET is_active = true
WHERE module = 'POS' AND parameter_key IN ('receipt_logo_image', 'receipt_footer_image');
