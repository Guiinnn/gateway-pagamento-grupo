# Caso B — Saque “Falhou”, mas estornado? Fluxo correto com `UNKNOWN`

## O que sei (fatos)

**Cenário original reportado, não reproduzir como se fosse correto:** saque `R$ 480,00` (`48000` centavos); `W-2001`; `PROCESSANDO`; provider timeout `504` após `6,8s`; sistema marcou `FALHOU`; saldo **devolvido**; query pela `Idempotency-Key` depois mostrou `CONCLUÍDO`. O erro é devolver saldo em timeout. 

**Contradição da instrução:** a prosa original diz `FALHOU + estorno + CONCLUÍDO`, contradizendo timeout→`UNKNOWN`, `PROCESSING→COMPLETED|REFUSED|UNKNOWN`, `WITHDRAWAL_RELEASED` só em recusa. **Não inventar `FALHOU`, `CONCLUÍDO`, `ESTORNO`, `WITHDRAWAL_COMPLETED`.** 

**Fluxo correto implementado e reproduzido** `tests/cases.test.js` + `tests/withdrawals.test.js`:
```text
POST /withdrawals amount_cents=48000 provider_action=timeout Idempotency-Key=...
PROCESSING
  → WITHDRAWAL_RESERVE -48000
  → UNKNOWN
  → reserva mantida
  → sem WITHDRAWAL_RELEASED
query provider por Idempotency-Key
  → CONCLUÍDO / CONCLUIDO / COMPLETED / PAID / OK
POST /withdrawals/:id/reconcile
  → COMPLETED
  → reserva permanece
  → sem WITHDRAWAL_RELEASED
  → não paga 2x
```
Estados reais `PROCESSING`, `UNKNOWN`, `COMPLETED`, `REFUSED`. `UNKNOWN`=Desconhecido / em análise. `COMPLETED`=Concluído. `REFUSED`=Recusado. `UNKNOWN→COMPLETED`, ou `UNKNOWN→REFUSED` com `WITHDRAWAL_RELEASED +48000`, nunca `FALHOU`. 
Consulta `GET /withdrawals/:id`, `GET /support/:id`, `GET /balance`, `GET /reconciliation`. Provider simulado `FakeProvider.queryWithdrawal(withdrawal.idempotency_key)`, lê `provider_config` `withdrawal_provider_<Idempotency-Key>`. 

## O que suponho (hipóteses)

- Timeout `504`, `TIMEOUT`, `ERROR_500`, `UNKNOWN`; provider recebeu ou pode receber; não houve resultado conclusivo. 
- Saldo preso porque reserva `WITHDRAWAL_RESERVE`, `-48000`, não porque `WITHDRAWAL_RELEASED`. 

## O que preciso confirmar

- `wdr_...`, `W-2001`, `Idempotency-Key`, `body_hash`, `amount_cents`, `currency`, `created_at`, `updated_at`, `provider_status`, `provider_ref`. 
- `PROCESSING`, `UNKNOWN`, `COMPLETED`, `REFUSED`; `provider_status` `TIMEOUT`, `ERROR_500`, `COMPLETED`, `CONCLUÍDO`, `REFUSED`, `RECUSADO`. 
- `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`, `WITHDRAWAL_COMPLETED`, `ADJUSTMENT`, `event_log`. 
- `available_cents`, `pending_release_cents`, `total_cents` antes/após; `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`. 
- Saldo antes `X`, reserva `X-48000`, `COMPLETED` final `X-48000`, `REFUSED` final `X`. 
- Repetição `reconcile` `COMPLETED`/`REFUSED`; `reconciled=false`, sem repetição. 
- Histórico antigo incorreto `FALHOU + WITHDRAWAL_RELEASED + COMPLETED`, se existir, precisa **correção compensatória**; não `UPDATE`/`DELETE` ledger; **não implementado automaticamente**. 

## Resposta ao produtor

Prezado(a), localizei o saque `wdr_...`. A comunicação com o provedor teve timeout; saque está **Desconhecido / em análise**, e a reserva foi mantida para não pagar 2x nem devolver indevidamente. Não faça novo saque com outra chave. Consultaremos o provedor pela `Idempotency-Key`. `CONCLUÍDO` confirma; recusa conclusiva devolve; sem resultado, permanece `UNKNOWN`. Valor `R$480,00`. 

## Ticket de escalonamento ao time técnico

**Título:** Caso B correto — `UNKNOWN`, timeout `504`, reserva mantida, query `CONCLUÍDO`, não devolver.  
**Severidade:** alta; risco duplicidade + saldo preso `R$480`.  
**Área:** `withdrawals`, `ledger_entries`, `FakeProvider.queryWithdrawal`.  
**Fatos:** `W-2001`, `wdr_...`, `48000`, `PROCESSING→UNKNOWN`, `WITHDRAWAL_RESERVE -48000`, no `WITHDRAWAL_RELEASED`, provider query `CONCLUÍDO`.  
**Hipóteses:** timeout `504` após provider pagar; `ERROR_500`; resposta perdida; `UNKNOWN`; **não** `FALHOU + estorno`.  
**Confirmar:** `Idempotency-Key`, `provider_status`, `CONCLUÍDO`, `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`, `event_log`.  
**Ação:** `POST /withdrawals/:id/reconcile`, não `resolve`. Não criar novo saque. Se ledger antigo já tem `WITHDRAWAL_RELEASED`, investigar correção compensatória + provider duplicidade.  
**Critério:** `COMPLETED`, `WITHDRAWAL_RESERVE`, sem `WITHDRAWAL_RELEASED`, sem repetir reserva, saldo reduzido `48000`. 
