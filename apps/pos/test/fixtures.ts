import { CatalogSnapshot } from '../src';

/** SYNTHETIC catalogue for tests. Not real City Bazar products or prices. */
export function syntheticCatalog(extraSkus = 0): CatalogSnapshot {
  const products: CatalogSnapshot['products'] = [
    { id: 'p-oil', sku: 'OIL-1L', name: '[SYNTHETIC] Sunflower Oil 1L', base_uom: 'PCS', mrp: '160', retail_price: '150', price_includes_tax: true, hsn_code: '1512', gst_rate: '5', cess_rate: '0' },
    { id: 'p-chips', sku: 'CHIPS-50', name: '[SYNTHETIC] Potato Chips 50g', base_uom: 'PCS', mrp: '20', retail_price: '20', price_includes_tax: true, hsn_code: '2005', gst_rate: '12', cess_rate: '0' },
    { id: 'p-sugar', sku: 'SUGAR', name: '[SYNTHETIC] Sugar (loose)', base_uom: 'KG', mrp: null, retail_price: '44', price_includes_tax: true, hsn_code: null, gst_rate: '0', cess_rate: '0' },
  ];
  const units: CatalogSnapshot['units'] = [
    { product_id: 'p-oil', uom_code: 'PCS', factor_to_base: '1', allows_fraction: false }, { product_id: 'p-oil', uom_code: 'BOX', factor_to_base: '12', allows_fraction: false },
    { product_id: 'p-chips', uom_code: 'PCS', factor_to_base: '1', allows_fraction: false },
    { product_id: 'p-sugar', uom_code: 'KG', factor_to_base: '1', allows_fraction: true }, { product_id: 'p-sugar', uom_code: 'G', factor_to_base: '0.001', allows_fraction: true },
  ];
  const barcodes: CatalogSnapshot['barcodes'] = [
    { product_id: 'p-oil', barcode: '8900000000011', uom_code: 'PCS' }, { product_id: 'p-oil', barcode: '8900000000012', uom_code: 'BOX' },
    { product_id: 'p-chips', barcode: '8900000000021', uom_code: 'PCS' },
  ];
  for (let i = 0; i < extraSkus; i++) {
    const id = `gen-${i}`;
    products.push({ id, sku: `GEN-${i}`, name: `[SYNTHETIC] Generated item ${i} ${['rice', 'dal', 'soap', 'tea', 'biscuit'][i % 5]}`, base_uom: 'PCS', mrp: '100', retail_price: '95', price_includes_tax: true, hsn_code: null, gst_rate: '18', cess_rate: '0' });
    units.push({ product_id: id, uom_code: 'PCS', factor_to_base: '1', allows_fraction: false });
    barcodes.push({ product_id: id, barcode: String(7000000000000 + i), uom_code: 'PCS' });
  }
  return {
    generatedAt: new Date().toISOString(),
    terminal: { id: '00000000-0000-4000-8000-000000000001', code: 'C1', locationId: 'loc-sm', locationCode: 'SM1', stateCode: '27', locationType: 'STORE' },
    settings: { roundToRupee: true, posDiscountApprovalPercent: 10 },
    products, units, barcodes,
  };
}
