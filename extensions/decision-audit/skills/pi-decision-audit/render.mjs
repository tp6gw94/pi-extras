import { readFileSync, writeFileSync } from 'node:fs';

const [, , input, output] = process.argv;
const template = readFileSync(new URL('./report.html', import.meta.url), 'utf8');
const report = JSON.parse(readFileSync(input, 'utf8'));
const payload = JSON.stringify(report).replaceAll('<', '\\u003c');

writeFileSync(output, template.replace('__REPORT_DATA__', () => payload), { mode: 0o600 });
