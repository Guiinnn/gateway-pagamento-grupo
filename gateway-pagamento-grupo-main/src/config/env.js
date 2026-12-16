export function toPositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseRetryDelays(value, fallback = [2000, 4000]) {
  if (!value) return fallback;
  const parsed = String(value)
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((delay) => Number.isInteger(delay) && delay >= 0);
  return parsed.length ? parsed : fallback;
}

export function getConfig(env = process.env) {
  return {
    port: toPositiveInteger(env.PORT, 3000),
    producerPort: toPositiveInteger(env.PRODUCER_PORT, 4000),
    dbPath: env.DB_PATH?.trim() || './data/amplopay.db',
    defaultWebhookUrl: env.DEFAULT_WEBHOOK_URL?.trim() || 'http://localhost:4000/hook',
    webhookSecret: env.WEBHOOK_SECRET?.trim() || 'whsec_ficticio_amplopay_local_dev',
    providerTimeoutMs: toPositiveInteger(env.PROVIDER_TIMEOUT_MS, 6000),
    webhookTimeoutMs: toPositiveInteger(env.WEBHOOK_TIMEOUT_MS, 5000),
    webhookRetryDelaysMs: parseRetryDelays(env.WEBHOOK_RETRY_DELAYS_MS, [2000, 4000]),
    balanceReleaseDelayMs: toPositiveInteger(env.BALANCE_RELEASE_DELAY_MS, 60000),
    feePercentBps: toPositiveInteger(env.FEE_PERCENT_BPS, 400),
    feeFixedCents: toPositiveInteger(env.FEE_FIXED_CENTS, 50),
    // true: a entrega do webhook (com retries) roda em segundo plano e não segura a resposta da API
    webhookAsync: /^(1|true|yes|sim)$/i.test(String(env.WEBHOOK_ASYNC ?? '').trim()),
    currency: env.CURRENCY?.trim() || 'BRL'
  };
}
