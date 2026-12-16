# Caso D — Produtor irritado

## O que sei (fatos)

- Produtor já contatou **três vezes**; sem solução; não quer repetir informações; valor parece estar **preso**; tom irritado; ameaça **denúncia**.
- Não há fatos confirmados sobre `chg_...`, `wdr_...`, `COMPLETED`, `PAID`, `UNKNOWN`, `REFUSED`, provider, webhook, ledger. **Não inventar.**
- Caso **só escrita**; não reproduzir no simulador.
- Suporte `GET /support/search?q=`, `GET /support?q=`, `GET /support?id=`, `GET /support/:id`, `GET /support/attention`, `GET /reconciliation`, `GET /webhooks/deliveries`, `GET /events`, `GET /balance`, `GET /ledger`.

## O que suponho (hipóteses)

- `UNKNOWN`, webhook `FAILED`, `PENDING`, `PROCESSING`, `PENDING_RELEASE`, `PROVIDER_PAID_GATEWAY_NOT_PAID`, `PROVIDER_FAILED_GATEWAY_PENDING`, `AMOUNT_MISMATCH`, `WITHDRAWAL_UNKNOWN`, `WEBHOOK_EXHAUSTED`, reserva `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`, `CREDIT_SALE`, `FEE`, `RELEASE`, `DIVERGENCE`. **São hipóteses, não fatos.**
- Falta comunicação clara; suporte não consultou provider/ledger/conciliação; pagamento/saque pendente, não `COMPLETED`. 

## O que preciso confirmar

- **ID** `chg_...`, `wdr_...`, sufixo mínimo 4, produtor, valor, data aproximada, `Idempotency-Key`, `provider_ref`, `event_id`; não pedir CPF completo. 
- **Situação** `PENDING`, `PAID`, `DECLINED`, `FAILED`, `EXPIRED`, `UNKNOWN`, `PROCESSING`, `COMPLETED`, `REFUSED`. 
- `event_log`, `webhook_attempts`, `webhook_deliveries`, `provider_transactions`, `ledger_entries`, `provider_status`. 

## Resposta ao produtor

Olá. Lamento o transtorno. Vamos retomar seu caso com histórico único, sem pedir repetir tudo nem te transferir. Reconheço três contatos e sua preocupação com o valor. Prioridade se houver risco de denúncia. 

Peça somente `chg_...` ou `wdr_...`; sem ID, produtor + valor + data + `Idempotency-Key`. Informar **o que aconteceu**, **o que foi verificado**, **o que falta confirmar**, **próximo retorno concreto**; não prometer prazo não confirmado; não chamar `UNKNOWN` de `FALHOU`; não culpar produtor; não cobrar/pagar 2x. 

Internamente `POST /charges/:id/reconcile`, `POST /withdrawals/:id/reconcile`, `POST /webhooks/deliveries/:id/resend`, `GET /support/:id`, `GET /reconciliation`. `UNKNOWN` só liberar/concluir com resposta conclusiva provider pela `Idempotency-Key`; `CONCLUÍDO`, `COMPLETED`, recusa conclusiva `REFUSED`, `DECLINED` conforme tipo; saque `REFUSED`, cobrança `DECLINED`. 

## Ticket de escalonamento ao time técnico

**Título:** Produtor irritado, três contatos, valor preso, sem solução.  
**Severidade:** alta; risco reputacional + valor + `UNKNOWN`.  
**Área:** Suporte + Conciliação.  
**Fatos:** três contatos; nova solicitação; não repetir; valor preso; ameaça denúncia.  
**Hipóteses:** `UNKNOWN`, `WEBHOOK_EXHAUSTED`, `PROVIDER_PAID_GATEWAY_NOT_PAID`, `AMOUNT_MISMATCH`, `WITHDRAWAL_UNKNOWN`, reserva `WITHDRAWAL_RESERVE`, webhook `FAILED`.  
**Confirmar:** ID tipo `chg_...`/`wdr_...`, valor, status gateway/provider, `event_id`, `X-Signature`, `X-Event-Id`, ledger `CREDIT_SALE`, `FEE`, `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`.  
**Ação:** abrir `GET /support/:id`, `GET /reconciliation`; Conciliar individual; Reenviar webhook; registrar histórico único; resposta ao produtor + escalonamento.  
**Critério:** produtor informado o que foi verificado e próximo retorno; sem pagar 2x; sem liberar `UNKNOWN`. 
