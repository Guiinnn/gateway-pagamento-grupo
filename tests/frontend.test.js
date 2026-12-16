import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';

test('site mínimo: `/`, checkout + 4 páginas, navbar, renderSafe, checkout Idempotency-Key', async () => {
  const db = initDatabase(':memory:');
  const app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 50 });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const root = await fetch(`${baseUrl}/`);
    assert.equal(root.status, 200);
    const checkout = await root.text();
    assert.ok(checkout.includes('Checkout'));
    assert.ok(checkout.includes('Vendedor'));
    assert.ok(checkout.includes('Provedor falso'));
    assert.ok(checkout.includes('Suporte'));
    assert.ok(checkout.includes('Idempotency-Key'));

    for (const page of ['checkout.html', 'producer.html', 'provider.html', 'support.html']) {
      const response = await fetch(`${baseUrl}/${page}`);
      assert.equal(response.status, 200, page);
      const html = await response.text();
      assert.ok(html.includes('Checkout'));
      assert.ok(html.includes('Vendedor'));
      assert.ok(html.includes('Provedor falso'));
      assert.ok(html.includes('Suporte'));
    }

    const checkoutJs = await (await fetch(`${baseUrl}/checkout.js`)).text();
    assert.ok(checkoutJs.includes('navigator.clipboard'));
    assert.ok(checkoutJs.includes('document.execCommand'));
    assert.ok(checkoutJs.includes('reaisParaCentavos'));
    assert.ok(checkoutJs.includes('renderKey'));
    assert.ok(!checkoutJs.includes('resultBox.innerHTML'));
    assert.ok(!checkoutJs.includes('resultado.innerHTML'));

    const supportJs = await (await fetch(`${baseUrl}/support.js`)).text();
    assert.ok(supportJs.includes('textContent'));
    assert.ok(!supportJs.includes('.innerHTML'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
