# Caso A — Pix pago e não creditado

## O que sei (fatos)

- Cenário original: `TX-1001`, `R$ 197,00` (`amount_cents=19700`), `status_banco=CONFIRMADO`, cobrança `PENDENTE`, nenhum webhook, consulta posterior `PENDENTE`.
- Reprodução local real: `POST /charges` `method="pix"`, `amount_cents=19700`, `currency="BRL"`, `Idempotency-Key`; `POST /provider/simulate` `{ "chargeId": "chg_...", "action": "pay_pix_silent" }`.
- `pay_pix_silent`: provider `CONFIRMED`; gateway `PENDING`; `provider_status="CONFIRMED"`; `provider_ref`; `provider_transactions` `CONFIRMED`; `amount_cents`, `method=pix`. Nenhum evento provider `payment.approved`; nenhum webhook producer `payment.approved`. `event_log` `provider.silent`.
- `GET /support/search?q=`, `GET /support/:id`, `GET /reconciliation`, `GET /support/attention`. Divergência real **`PROVIDER_PAID_GATEWAY_NOT_PAID`**. Outros checks reais quando aplicáveis: `MISSING_PROVIDER_TX`, `AMOUNT_MISMATCH`, `LEDGER_CREDIT_SALE_MISSING`, `LEDGER_FEE_MISSING`.
- Conciliação `POST /charges/:id/reconcile`. Teste automatizado `tests/cases.test.js`; testes Caso A `tests/provider.test.js`; suporte `tests/support.test.js`.

## O que suponho (hipóteses)

- Provider confirmou, mas callback não chegou; aviso não enviado; `event_id` perdido; evento repetido já `PROCESSED`; `pay_pix_silent`.
- Possíveis causas externas não provadas: `POST /provider/events` não chamado; `payment.approved` não enviado; `CONFIRMED` sem `id`; `X-Event-Id`, `X-Signature`, `X-Event-Type`, `X-Attempt-Number`, `X-Signature`, evento provider `id`, `event_type`, `CONFIRMED`, `charge_id` incorretos.
- Há divergência provedor pago x gateway pendente, não conclusão automática de culpa.

## O que preciso confirmar

- `chg_...`, `TX-1001`, `provider_ref`, `Idempotency-Key`, valor `19700`, `pix`, `PENDING`, provider `CONFIRMED`, `created_at`, `updated_at`, `provider_status`, `status`.
- `provider_events`, `provider_transactions`, `webhook_deliveries`, `webhook_attempts`, `producer_received_events`, `receiver_logs`, `event_log`.
- `CREDIT_SALE`, `FEE`, `PENDING`, `AVAILABLE`, `RELEASE`; não `WITHDRAWAL_*`.

## Resposta ao produtor

Prezado(a), localizei a cobrança `chg_...`. O provedor indica pagamento confirmado, mas o gateway ainda não recebeu a confirmação; ela segue pendente. **Não faça novo pagamento**, para não cobrar 2x. Vamos conciliar usando `chg_...`, `Idempotency-Key`, `provider_ref`, `event_id`. Se concluir, confirmamos `PAID`, `payment.approved`, `CREDIT_SALE`, `FEE` e webhook; sem resultado conclusivo, permanece `UNKNOWN`, e `UNKNOWN` não é recusa.

## Ticket de escalonamento ao time técnico

**Título:** `PROVIDER_PAID_GATEWAY_NOT_PAID` — Pix provider `CONFIRMED`, gateway `PENDING`, sem `payment.approved`.  
**Severidade:** média/alta; valor `R$197`, `19700`, `TX-1001`.  
**Área:** provider callback + reconcile.  
**Fatos:** `chg_...`, `PENDING`, provider `CONFIRMED`, `pay_pix_silent`, no `event_id`, no `CREDIT_SALE`, no `FEE`.  
**Hipóteses:** callback perdido; provider não enviou; `event_id` `PROCESSED`; ação silenciosa.  
**Confirmar:** `provider_events`, `provider_transactions`, `webhook_deliveries`, `X-Signature`.  
**Ação:** `POST /charges/:id/reconcile`, ou reenviar provider `POST /provider/events` `id`, `type="payment.approved"`, `status="CONFIRMED"`, `chargeId`, `provider_ref`, `amount_cents`.  
**Critério:** `PAID`, `CREDIT_SALE`, `FEE`, `payment.approved`, `webhook_attempts`, `producer_received_events`.
