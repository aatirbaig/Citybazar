// Child process used by the crash-recovery test: bills continuously until killed.
import { PosStore } from '../src';
const store = new PosStore(process.argv[2]);
let n = 0;
for (;;) {
  store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
  if (++n === 20) process.stdout.write('READY\n');
}
