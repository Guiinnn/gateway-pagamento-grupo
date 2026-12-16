export function getProducerConfig(db, defaults = {}) {
  const rows = db.prepare('SELECT key, value FROM producer_config').all();
  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  return {
    url: map.url || defaults.defaultWebhookUrl || 'http://localhost:4000/hook',
    secret: map.secret || defaults.webhookSecret || 'whsec_ficticio_amplopay_local_dev'
  };
}

export function setProducerConfig(db, { url, secret } = {}) {
  if (url !== undefined) {
    db.prepare(`
      INSERT INTO producer_config (key, value) VALUES ('url', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(url);
  }
  if (secret !== undefined) {
    db.prepare(`
      INSERT INTO producer_config (key, value) VALUES ('secret', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(secret);
  }
  return getProducerConfig(db, {});
}
