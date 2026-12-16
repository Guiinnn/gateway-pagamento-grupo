# Caso C — Webhook não chega

## O que sei (fatos)

- Evento `event_id=EV-3001`, `event_type=payment.approved`, `charge_id`, `amount_cents`, `status`, `created_at`, `data`; payload assinado HMAC-SHA256.
- Receptor local real `http://localhost:4000/hook`, porta `4000`, mode `301`, `mode=on`, `mode=ok`, `mode=500`, `mode=lento`, `mode=off`; `Location`.
- **3 tentativas automáticas**: imediata, após **2s**, após **4s**; `X-Attempt-Number=1,2,3`. `WEBHOOK_TIMEOUT_MS`. Todas `301 Moved Permanently`.
- `X-Signature`, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`. **Não segue `Location`.** `301`, `302`, outros `3xx` = `REDIRECT_BLOCKED`. Também `HTTP_ERROR`, `TIMEOUT`, `NETWORK_ERROR`.
- `webhook_attempts` `attempt_number=1,2,3`, `http_status=301`, `outcome=REDIRECT_BLOCKED`, `redirect_location`, `response_body`, `duration_ms`, `trigger_type=AUTO`.
- `webhook_deliveries.status=FAILED`, `attempt_count=3`, `max_attempts=3`, `last_http_status=301`, `event_type`.
- `event_log` `webhook.failed`, `webhook.attempt.failed`, Suporte **`WEBHOOK_EXHAUSTED`**.
- **Reenviar** `POST /webhooks/deliveries/:id/resend`, `trigger_type=MANUAL`; alias `POST /webhooks/resend`.
- **Dinheiro não muda**: cobrança `PAID`, `CREDIT_SALE`, `FEE`, `RELEASE`, saldo inalterados; falha webhook nunca `FAILED`, `DECLINED`, `UNKNOWN`, `WITHDRAWAL_*`.
- Testes `tests/cases.test.js`, `tests/webhooks.test.js`. `EV-3001` injetado. Nenhum bug conhecido de redirect neste repo.

## O que suponho (hipóteses)

- Produtor respondeu `301`, `Location`, destino alternativo, URL antiga `http`, `https`, host/caminho errado.
- `Location` pode exigir redirect POST→GET; não seguir `Location` evita mudar método/corpo.
- `301` vs `500`, `lento`, `off`; `mode=500`, `mode=lento`, `mode=off`, `mode=on`.

## O que preciso confirmar

- `webhook_deliveries`, `webhook_attempts`, `event_id=EV-3001`, `event_type`, `charge_id`, `X-Signature`, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`.
- `Location`, `http_status`, `response_body`, `outcome`, `trigger_type`.

## Resposta ao produtor

Recebemos três tentativas para `EV-3001` `payment.approved`; todas `301`. `Location` não é seguido; webhook `FAILED`. Pagamento não foi desfeito nem duplicado. Configure URL final **2xx**, sem `301/302`; valide `X-Signature` sobre corpo bruto com secret; responda `200`. Deduplicar `event_id`. Depois **Reenviar**. Suporte mostra 3 `REDIRECT_BLOCKED`, `Location`, `X-Signature`, `X-Event-Id`, `X-Attempt-Number`.

## Ticket de escalonamento ao time técnico

**Título:** `EV-3001` `payment.approved`, 3×`301`, `Location`, `WEBHOOK_EXHAUSTED`.  
**Severidade:** média/alta; evento pago sem processar.  
**Área:** `WebhookService`, producer receiver.  
**Fatos:** `EV-3001`, `POST`, `X-Signature`, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`, `301`, `Location`, `REDIRECT_BLOCKED`.  
**Confirmar:** `X-Signature`, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`.  
**Ação:** receptor `mode=301`, verificar 3; `mode=ok`, `POST /webhooks/deliveries/:id/resend`.  
**Critério:** 3 `REDIRECT_BLOCKED`, `FAILED`; reenvio `SUCCESS`, `DELIVERED`, `trigger_type=MANUAL`, `attempt_count=4`.  
**Não fazer:** seguir `Location`, alterar ledger, criar pagamento novo.
