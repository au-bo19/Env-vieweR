// Generates protocol/schema/protocol.schema.json from protocol/types.ts.
// Usage: node scripts/gen-schema.mjs [--check]   (--check fails if the file is not current)
import { createGenerator } from 'ts-json-schema-generator';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'protocol', 'schema', 'protocol.schema.json');

const schema = createGenerator({
  path: path.join(root, 'protocol', 'types.ts'),
  tsconfig: path.join(root, 'protocol', 'tsconfig.schema.json'),
  type: '*',
  expose: 'export',
  topRef: true,
  jsDoc: 'extended',
  sortProps: true,
  strictTuples: true,
  additionalProperties: false,
  skipTypeCheck: true,
}).createSchema('*');

schema.$id = 'https://varpane.dev/protocol/v1/protocol.schema.json';
schema.title = 'Env vieweR wire protocol v1 (generated from protocol/types.ts; do not edit)';
// The full frame header is a Header.
schema.$ref = '#/definitions/Header';

const text = JSON.stringify(schema, null, 2) + '\n';
if (process.argv.includes('--check')) {
  const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== text) {
    console.error('protocol/schema/protocol.schema.json is out of date: run npm run schema');
    process.exit(1);
  }
  console.log('schema is current');
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  console.log(`wrote ${path.relative(root, out)} (${Object.keys(schema.definitions).length} definitions)`);
}
