import { openDatabase } from '../src/db.js';
import { buildKeysetQuery, buildOffsetQuery, type BuiltQuery } from '../src/pagination/keyset.js';
import { NOW, generate } from './generate.js';

const db = openDatabase();
generate(db);

function show(title: string, q: BuiltQuery): void {
  console.log(title);
  console.log(`  ${q.sql}`);
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[];
  for (const r of rows) console.log(`  -> ${r.detail}`);
  console.log('');
}

const after = { b: '2026-09-14T00:00:00Z', t: 't-acc_1-batch-15' };
show('keyset, first page', buildKeysetQuery('acc_1', {}, null, 25));
show('keyset, next page', buildKeysetQuery('acc_1', {}, after, 25));
show(
  'keyset, next page with filters',
  buildKeysetQuery('acc_1', { category: 'groceries', to: NOW }, after, 25),
);
show('offset baseline, page 5', buildOffsetQuery('acc_1', {}, 25, 100));
