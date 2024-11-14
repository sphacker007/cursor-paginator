import express, { type ErrorRequestHandler, type Express } from 'express';
import type { Db } from './db.js';
import { ApiProblem } from './errors.js';
import { internalRoutes } from './http/internal.js';
import { transactionRoutes } from './http/transactions.js';
import type { CursorKeys } from './pagination/cursor.js';
import type { Clock } from './types.js';

export interface AppDeps {
  db: Db;
  clock: Clock;
  cursorKeys: CursorKeys;
}

const sendProblem = (res: express.Response, problem: ApiProblem) => {
  res
    .status(problem.status)
    .type('application/problem+json')
    .send(JSON.stringify(problem.toBody()));
};

export function createApp({ db, clock, cursorKeys }: AppDeps): Express {
  if (cursorKeys.previous && cursorKeys.previous.kid === cursorKeys.current.kid) {
    throw new Error('cursorKeys.previous must have a different kid from cursorKeys.current');
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use(transactionRoutes(db, cursorKeys));
  app.use(internalRoutes(db, clock));

  app.use((_req, res) => {
    sendProblem(res, new ApiProblem(404, 'not-found', 'Not found'));
  });

  const onError: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
    if (err instanceof ApiProblem) return sendProblem(res, err);
    const status = (err as { status?: number }).status;
    if (status === 400 || status === 413) {
      return sendProblem(res, new ApiProblem(status, 'invalid-body', 'Invalid request body'));
    }
    sendProblem(res, new ApiProblem(500, 'internal-error', 'Internal error'));
  };
  app.use(onError);
  return app;
}
