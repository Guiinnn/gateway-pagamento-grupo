import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase } from './database/db.js';
import { getConfig } from './config/env.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { ChargeRepository } from './modules/charges/chargeRepository.js';
import { createChargeRouter } from './modules/charges/chargeRouter.js';
import { createReversalRouter } from './modules/charges/reversalRouter.js';
import { FakeProvider } from './modules/provider/fakeProvider.js';
import { createProviderRouter, createReconcileRouter } from './modules/provider/providerRouter.js';
import { WebhookService } from './modules/webhooks/webhookService.js';
import { createWebhookRouter } from './modules/webhooks/webhookRouter.js';
import { createSupportGlobalRouter, createSupportRouter } from './modules/support/supportRouter.js';
import { WithdrawalRepository } from './modules/withdrawals/withdrawalRepository.js';
import { createWithdrawalRouter } from './modules/withdrawals/withdrawalRouter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

export function createApp(overrides = {}) {
  const config = { ...getConfig(), ...overrides };
  const db = overrides.db ?? initDatabase(config.dbPath);
  const repository = new ChargeRepository(db);
  const provider = new FakeProvider({
    db,
    repository,
    timeoutMs: config.providerTimeoutMs,
    feePercentBps: config.feePercentBps,
    feeFixedCents: config.feeFixedCents
  });
  const webhookService = new WebhookService({ db, config });
  const withdrawalRepository = new WithdrawalRepository(db);

  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  }));
  app.use(cors());

  app.get('/health', (_req, res) => {
    let dbStatus = 'ok';
    try {
      db.prepare('SELECT 1').get();
    } catch {
      dbStatus = 'error';
    }

    return res.json({
      status: 'ok',
      message: 'AmploPay Payment Gateway em execução.',
      db: dbStatus
    });
  });

  app.use('/charges', createChargeRouter({ repository, feePercentBps: config.feePercentBps, feeFixedCents: config.feeFixedCents }));
  app.use('/charges', createReconcileRouter({ repository, provider, webhookService }));
  app.use('/', createReversalRouter({ db }));
  app.use('/provider', createProviderRouter({ repository, provider, webhookService }));
  app.use('/withdrawals', createWithdrawalRouter({ repository: withdrawalRepository, provider, releaseDelayMs: config.balanceReleaseDelayMs }));
  app.use('/', createWebhookRouter({ webhookService, db, config }));
  app.use('/support', createSupportRouter({ repository, provider, webhookService, db, releaseDelayMs: config.balanceReleaseDelayMs, feePercentBps: config.feePercentBps, feeFixedCents: config.feeFixedCents }));
  app.use('/', createSupportGlobalRouter({ db, releaseDelayMs: config.balanceReleaseDelayMs, feePercentBps: config.feePercentBps, feeFixedCents: config.feeFixedCents }));

  app.use(express.static(publicDir));
  app.use('/public', express.static(publicDir));
  app.get('/', (_req, res) => res.sendFile(path.join(publicDir, 'checkout.html')));

  app.use(errorHandler);
  app.locals.db = db;
  app.locals.config = config;
  app.locals.repository = repository;
  app.locals.provider = provider;
  app.locals.webhookService = webhookService;
  app.locals.withdrawalRepository = withdrawalRepository;

  return app;
}
