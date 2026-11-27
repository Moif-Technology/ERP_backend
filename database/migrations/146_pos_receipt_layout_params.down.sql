DELETE FROM core.parameter_definition
WHERE module = 'POS'
  AND parameter_key IN ('receipt_copies', 'receipt_show_arabic_title', 'receipt_show_item_code',
                        'receipt_show_tax_summary', 'receipt_show_barcode');
