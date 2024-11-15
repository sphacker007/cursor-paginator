import { createApp } from './app.js';
import { openDatabase } from './db.js';

const secret = process.env.CURSOR_SECRET;
if (!secret) {
  console.error('Set CURSOR_SECRET (and optionally CURSOR_PREVIOUS_SECRET) before starting.');
  process.exit(1);
}

const db = openDatabase(process.env.DB_PATH ?? ':memory:');
const previous = process.env.CURSOR_PREVIOUS_SECRET;
const app = createApp({
  db,
  clock: () => new Date(),
  cursorKeys: {
    current: { kid: process.env.CURSOR_KID ?? 'k1', secret },
    ...(previous
      ? { previous: { kid: process.env.CURSOR_PREVIOUS_KID ?? 'k0', secret: previous } }
      : {}),
  },
});

const server = app.listen(Number(process.env.PORT ?? 3000), () => {
  const addr = server.address();
  console.log(
    `cursor-paginator listening on ${typeof addr === 'object' && addr ? addr.port : addr}`,
  );
});
