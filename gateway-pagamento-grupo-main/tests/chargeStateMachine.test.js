import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/database/db.js';
import { ChargeRepository } from '../src/modules/charges/chargeRepository.js';
import {
  ALLOWED_TRANSITIONS,
  CHARGE_STATES,
  TERMINAL_STATES,
  assertValidTransition,
  canTransition
} from '../src/modules/charges/chargeStateMachine.js';

const { PENDING, PAID, DECLINED, FAILED, EXPIRED, UNKNOWN } = CHARGE_STATES;

test('seis estados obrigatórios e transições permitidas', () => {
  assert.deepEqual(Object.keys(CHARGE_STATES).sort(), ['DECLINED', 'EXPIRED', 'FAILED', 'PAID', 'PENDING', 'UNKNOWN']);

  const allowed = [
    [PENDING, PAID],
    [PENDING, DECLINED],
    [PENDING, FAILED],
    [PENDING, EXPIRED],
    [PENDING, UNKNOWN],
    [UNKNOWN, PAID],
    [UNKNOWN, DECLINED],
    [UNKNOWN, FAILED],
    [UNKNOWN, EXPIRED]
  ];

  for (const [from, to] of allowed) {
    assert.equal(canTransition(from, to), true, `${from}->${to}`);
    assert.doesNotThrow(() => assertValidTransition(from, to), `${from}->${to}`);
  }

  assert.ok(ALLOWED_TRANSITIONS[PENDING].has(PAID));
});

test('transições proibidas, redundâncias, PAID nunca volta, estados finais', () => {
  const prohibited = [
    [PENDING, PENDING],
    [PAID, PENDING],
    [PAID, UNKNOWN],
    [PAID, FAILED],
    [PAID, DECLINED],
    [PAID, EXPIRED],
    [DECLINED, PAID],
    [DECLINED, PENDING],
    [FAILED, PAID],
    [FAILED, UNKNOWN],
    [EXPIRED, PAID],
    [UNKNOWN, PENDING],
    [UNKNOWN, UNKNOWN]
  ];

  for (const [from, to] of prohibited) {
    assert.equal(canTransition(from, to), false, `${from}->${to}`);
    assert.throws(() => assertValidTransition(from, to), `${from}->${to}`);
  }

  for (const state of TERMINAL_STATES) {
    for (const to of Object.values(CHARGE_STATES)) {
      if (to !== state) assert.throws(() => assertValidTransition(state, to), `${state}->${to}`);
    }
  }

  assert.ok(TERMINAL_STATES.has(PAID));
  assert.ok(!TERMINAL_STATES.has(PENDING));
  assert.ok(!TERMINAL_STATES.has(UNKNOWN));
});

test('UNKNOWN só sai por consulta ao provedor; UNKNOWN nunca volta para PENDING', () => {
  const db = initDatabase(':memory:');
  try {
    const repository = new ChargeRepository(db);
    const { charge } = repository.createPending({
      idempotencyKey: 'unknown-test',
      bodyHash: 'hash',
      amountCents: 1970,
      currency: 'BRL',
      method: 'card',
      customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' },
      description: null
    });

    repository.transition(charge.id, UNKNOWN, { providerStatus: 'TIMEOUT', errorMessage: 'Sem resposta.' });
    assert.equal(repository.findById(charge.id).status, UNKNOWN);

    assert.throws(
      () => repository.transition(charge.id, PAID),
      /UNKNOWN só sai por consulta ao provedor/
    );
    assert.throws(
      () => repository.transition(charge.id, PENDING, { allowOnlyFromProviderCheck: true }),
      /Transição proibida/
    );

    const paid = repository.transition(charge.id, PAID, {
      allowOnlyFromProviderCheck: true,
      providerStatus: 'CONFIRMED',
      eventType: 'charge.reconciled'
    });
    assert.equal(paid.status, PAID);
  } finally {
    db.close();
  }
});
