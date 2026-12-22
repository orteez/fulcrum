import path from 'node:path';
import { validateAdrs } from './adr-validator.js';

const repoRoot = path.resolve(process.cwd(), '../..');
const res = validateAdrs(repoRoot);

if (!res.passed) {
  console.error('ADR Governance Check FAILED:');
  for (const err of res.errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.info(
  `ADR Governance Check PASSED: ${res.count}/${res.count} ADRs valid, indexed and mapped to critical areas; ${res.pathsChecked} referenced paths exist.`,
);
for (const adr of res.adrs) {
  console.info(`  [${adr.id}] ${adr.status.padEnd(10)} ${adr.date}  ${adr.filename}`);
}
