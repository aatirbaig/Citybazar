-- Global reference data: units of measure and the permission catalogue.
INSERT INTO uoms (code, name, allows_fraction) VALUES
  ('PCS','Piece',false), ('PKT','Packet',false), ('BOX','Box',false), ('CASE','Case',false),
  ('CTN','Carton',false), ('KG','Kilogram',true), ('G','Gram',true), ('L','Litre',true), ('ML','Millilitre',true);

INSERT INTO permissions (code, description) VALUES
  ('admin.users','Manage users and role assignments'),
  ('catalog.read','View products, prices and barcodes'),
  ('catalog.write','Create and edit products, prices and barcodes'),
  ('locations.write','Manage locations, racks and freezers'),
  ('inventory.read','View stock balances and ledger'),
  ('inventory.adjust.request','Request stock adjustments'),
  ('inventory.adjust.approve','Approve stock adjustments'),
  ('inventory.move','Relocate stock between racks / freezers'),
  ('inventory.temperature.record','Record manual freezer temperature readings'),
  ('purchase.order','Create purchase orders'),
  ('purchase.approve','Approve purchase orders'),
  ('purchase.receive','Post goods received notes'),
  ('transfer.request','Request stock transfers'),
  ('transfer.approve','Approve stock transfers'),
  ('transfer.dispatch','Pick, load and dispatch transfers'),
  ('transfer.receive','Receive transfers at destination'),
  ('discrepancy.read','View discrepancies and investigations'),
  ('discrepancy.resolve','Resolve discrepancies (write-off, found, recovered)'),
  ('pos.bill','Create bills at a POS counter'),
  ('pos.shift','Open and close cashier shifts'),
  ('pos.return','Process sales returns'),
  ('pos.approve','Approve discounts, credit sales, refunds and voids above limits'),
  ('pos.payment.confirm','Confirm pending electronic payments'),
  ('reports.read','View dashboards and reports'),
  ('audit.read','View and verify the audit trail'),
  ('approvals.decide','Approve or reject approval requests');
