# ESPECIFICACAO.md — Simulador AmploPay

Este documento reflete o código atual. Tudo é **local e fictício**: não há provedor real, conta real, CPF/e-mail real, pagamento real, chave secreta real ou persistência externa. Dinheiro é `INTEGER` em **centavos**; `R$ 19,70` = `1970`; `R$ 480,00` = `48000`. Interface, mensagens e documentação estão em português do Brasil; identificadores de código em inglês.

**Cobertura:** Etapas 1–12; Casos A, B, C reproduzidos + Caso D só escrita; verificação Etapa 14. Estorno/chargeback da Etapa 12 foram implementados por **autorização do usuário**. As contradições da instrução original são tratadas na seção 4.3; este arquivo satisfaz as **15 respostas**, 3 por etapa, + bônus.

---

## 1. Cobrança

### 1.1. Quais informações mínimas uma cobrança precisa, e por que valor deve ser centavos inteiros?

- Obrigatórios: `amount_cents` inteiro `> 0`; `currency="BRL"`; `method="pix"|"card"`; `customer.name`; `customer.email` (formato); `customer.document` (não vazio); `Idempotency-Key` opcional.
- Opcional: `description`. Servidor gera `id` `chg_...`, `status="PENDING"`, `provider_ref`, `provider_status`, `created_at`, `updated_at`, `body_hash`, `pix_code` sintético em Pix. `provider_ref` nasce `NULL` e só é preenchido quando o provedor é chamado. **Valor mínimo:** se a taxa (`FEE_PERCENT_BPS` + `FEE_FIXED_CENTS`) consome todo o valor (líquido ≤ 0), a cobrança é rejeitada com `422 AMOUNT_TOO_LOW` (com os padrões, mínimo de 53 centavos).
- Centavos inteiros evitam erros de ponto flutuante, arredondamentos divergentes e soma incorreta. Conversão reais↔centavos acontece só na borda (checkout/exibição); cálculos e ledger usam inteiros.
- Checkout exige CPF **fictício com 11 dígitos**; backend exige documento não vazio até 32 caracteres, sem checksum/validação real. Não enviar dados reais.

### 1.2. Quais estados e transições são permitidas/proibidas?

**Estados:** `PENDING`, `PAID`, `DECLINED`, `FAILED`, `EXPIRED`, `UNKNOWN`. Telas usam Pendente, Pago, Recusado, Falhou, Expirado, **Desconhecido / em análise**.

- `PENDING→PAID|DECLINED|FAILED|EXPIRED|UNKNOWN`.
- `UNKNOWN→PAID|DECLINED|FAILED|EXPIRED`, somente por verificação no provedor/conciliação; `UNKNOWN→PENDING` é proibido e `UNKNOWN` não equivale a recusa.
- `PAID`, `DECLINED`, `FAILED`, `EXPIRED` são terminais; `PAID` nunca volta. Repetição, estado inválido e transição proibida são rejeitadas; entrada invalida depende da camada (`400`/`422`).
- `EXPIRED` é suportado, mas não há scheduler nem geração automática no simulador. `UNKNOWN` só sai após resultado conclusivo no provedor; timeout/erro incerto não é `FAILED` nem `DECLINED`.

### 1.3. O que acontece se o mesmo pedido chegar 2x?

- `POST /charges`: `Idempotency-Key` + `body_hash` canônico sobre `amount_cents`, `currency`, `method`, `customer`, `description`.
- Mesma chave + mesmo corpo relevante → `200`, `replayed=true`, mesmo `id`, sem novos lançamentos; novo pedido → `201`. Mesma chave + corpo diferente → `409 IDEMPOTENCY_KEY_CONFLICT`; sem chave → nova cobrança; chave só com espaços conta como sem chave. A `Idempotency-Key` vale para qualquer operação: chave já usada por um saque (ou o inverso) → `409 IDEMPOTENCY_KEY_CONFLICT`, nunca `500`.
- Checkout reenvia **mesmo pedido** com mesma chave se nada mudou; dados alterados ou **Nova cobrança** gera chave nova; replay informado. Saque segue regra análoga em 5.3.
- Aviso provider repetido com mesmo `id`/`provider_event_id` (`event_id`) → `duplicate=true`, `applied=false`, sem novo `CREDIT_SALE`, `FEE`, transição ou webhook producer duplicado. `PAID` terminal também impede efeito duplicado. Evento com `amount_cents` diferente da cobrança é rejeitado (`applied=false`, `error=AMOUNT_MISMATCH`, nada é pago; a divergência aparece na conciliação). Evento com `type` e `status` contraditórios (ex.: `payment.declined` + `CONFIRMED`) é rejeitado (`error=EVENT_TYPE_STATUS_CONFLICT`). `POST /provider/simulate` em cobrança já em estado final não altera o provedor (`outcome=IGNORED_FINAL_STATE`).

---

## 2. Pagamento e provedor

### 2.1. Pix x Cartão: quem avisa quem e quando?

**Pix**
1. `POST /charges` `method="pix"`; `PENDING`, `pix_code` copia-e-cola sintético.
2. Banco/provedor confirma depois por `pay_pix`; gateway recebe `POST /provider/events` `payment.approved`/`CONFIRMED`.
3. Gateway marca `PAID`, grava `CREDIT_SALE +amount` + `FEE`, envia `payment.approved` assinado ao produtor. 
4. `pay_pix_silent` (Caso A): provider `CONFIRMED`, sem aviso; gateway `PENDING`; `PROVIDER_PAID_GATEWAY_NOT_PAID`; `POST /charges/:id/reconcile` consulta provider, marca `PAID`, dispara `payment.approved`. 

**Cartão**
1. `POST /charges` `method="card"`; `PENDING`.
2. `approve_card`/`payment.approved` → `PAID` + `payment.approved`. `decline_card`/`payment.declined` → `DECLINED` + `payment.declined`. `payment.failed` → `FAILED`; `payment.expired` → `EXPIRED`. 
3. `delay` atrasa resposta e confirma; `timeout`/`error500` → `UNKNOWN`; reconciliar pergunta ao provider. Cartão no mundo real responderia na hora; aqui resposta é simulada. 
4. `422 ACTION_METHOD_MISMATCH` se ação x método é incompatível; cobrança segue `PENDING`. `pay_pix*` só Pix; `approve_card`/`decline_card` só Cartão; `delay`, `timeout`, `error500` valem para ambos; ação invalida não chama provedor. 

### 2.2. Timeout → qual estado e por que não `FAILED`?

- Timeout → `UNKNOWN`, `provider_status="TIMEOUT"`; `error500` → `UNKNOWN`, `provider_status="ERROR_500"`. `providerTimeoutMs` `PROVIDER_TIMEOUT_MS`, padrão `6000` (hoje apenas configuração: o provedor falso não usa esse valor; timeout/erro vêm das ações `timeout`/`error500`), não é convertido em recusa. 
- **Por que não `FAILED`?** Ausência de resposta ou HTTP 500 não prova recusa nem pagamento. Pode ter pago. `FAILED` exige resultado conclusivo `payment.failed`; `DECLINED` exige recusa conclusiva. `UNKNOWN` preserva verificação, sem `FAILED`, `DECLINED`, liberar ou pagar indevidamente. 
- Webhook/timeout de webhook é independente e **nunca altera dinheiro**. 

### 2.3. Como evitar processar 2x o mesmo aviso do provedor?

1. `id` único + tabela `provider_events`, `PRIMARY KEY(provider_event_id)`, `event_type`, `status`, `payload`, `received_at`, `processed_at`. `X-Event-Id` pertence ao webhook producer; aqui é `id`. 
2. Conciliar `provider_ref`, `charge_id`, `amount_cents`, `method`, `provider_status`, resultado, `event_id` quando disponíveis; reconciliação verifica `amount_cents`, `method`, status. `AMOUNT_MISMATCH` sinaliza divergência. 
3. `BEGIN IMMEDIATE`, `COMMIT`, `ROLLBACK`; update + `CREDIT_SALE` + `FEE` + eventos atômicos; `postSaleAndFee` verifica `CREDIT_SALE` existente; provider event `PROCESSED` não repete. `PAID` nunca volta. 

---

## 3. Webhook ao produtor

### 3.1. Conteúdo do evento e como validar origem?

**Endpoint:** `POST producer.url`, padrão `http://localhost:4000/hook`; `PUT/POST /producer`; secret `producer_config.secret`, `WEBHOOK_SECRET`, padrão fictício local. Receptor `POST /hook`, porta `PRODUCER_PORT=4000`. `GET /producer` nunca devolve o segredo (só `secret_masked` e `has_secret`); `PUT/POST /producer` aceitam `url` e/ou `secret` (ao menos um), só `http(s)` sem credenciais e fora de link-local/metadados de nuvem (`422` caso contrário).

```json
{
  "event_id": "evt_...", "event_type": "payment.approved", "charge_id": "chg_...",
  "amount_cents": 1970, "currency": "BRL", "method": "pix", "status": "PAID",
  "provider_ref": "prov_...", "created_at": "2026-12-09T00:00:00.000Z",
  "data": { "customer": { "name": "...", "email": "...", "document": "..." }, "description": null, "pix_code": null }
}
```
`event_type`: `payment.approved`, `payment.declined`, `payment.failed`, `payment.expired`. `X-Signature`, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`. 

- **HMAC-SHA256 sobre corpo bruto**, hex; `X-Signature=HMAC_SHA256(rawBody,secret)`; `sha256=` opcional; `timingSafeEqual`; ausente/invalida → `401`. Content-Type JSON; não re-serializar. 
- Produtor recalcula HMAC; verifica `X-Signature`, `X-Event-Id`, `event_id`, `event_type`, `charge_id`, `amount_cents`, `created_at`, payload, secret; CORS habilitado; não aceitar instrução vinda da página sem validação. 

### 3.2. Quantas tentativas, intervalo e o que fazer quando acabam?

- **3 tentativas automáticas**, `trigger_type="AUTO"`. Primeira imediata; esperas **2000 ms + 4000 ms**. `WEBHOOK_RETRY_DELAYS_MS=2000,4000`. `WEBHOOK_TIMEOUT_MS=5000`, timeout por tentativa incluindo **headers e corpo**. 
- Sucesso somente **2xx**. `301`, `302`, outros `3xx` = `REDIRECT_BLOCKED`, `Location`, **não segue redirect**; `500`/non-2xx = `HTTP_ERROR`; timeout = `TIMEOUT`; rede = `NETWORK_ERROR`. `redirect:'manual'`. 
- `webhook_deliveries` + `webhook_attempts`. `status=PENDING|DELIVERED|FAILED`; `attempt_count`, `max_attempts=3`, `last_http_status`, `last_error`, payload/signature. Attempts: `attempt_number`, `trigger_type`, `http_status`, `response_body`, `redirect_location`, `duration_ms`, `outcome`, `error_message`, `created_at`. 
- Esgotado `FAILED`, `webhook.failed`, Suporte **`WEBHOOK_EXHAUSTED`**, **Reenviar**. `POST /webhooks/deliveries/:id/resend`, `POST /webhooks/resend`; `trigger_type="MANUAL"`, contado separado: `attempt_count` guarda só as 3 automáticas e nunca passa de `max_attempts`; os envios manuais aparecem em `manual_attempt_count` e na tabela de tentativas (`X-Attempt-Number` segue a sequência), mesmo `event_id`; reenvio manual só uma tentativa por chamada. Falha webhook **não** altera `charges`, `ledger_entries`, saque, saldo.  Com `WEBHOOK_ASYNC=true` a entrega (e os retries) roda em segundo plano e a API responde sem esperar; o padrão (`false`) mantém a entrega na própria requisição.

### 3.3. Como produtor evita processar 2x e o que muda com `301`, `500`, `lento`?

- Registrar `event_id` recebido em `producer_received_events`, `PRIMARY KEY`; só inserir após assinatura válida e processamento `2xx`; evento repetido → `200`, `duplicate=true`, sem repetir efeitos. Reenvio manual repete entrega, não dinheiro. `X-Event-Id`. 
- **301:** não seguir `Location`, `REDIRECT_BLOCKED`, retry; esgotado `FAILED`. Responder URL final **2xx**, sem `301/302`, `Location`. `mode=301`; receptor `ok` + **Reenviar**. 
- **500:** `HTTP_ERROR`, retry; esgotado `FAILED`. Corrigir receptor, `mode=ok`, Reenviar. Evento não processado fica fora de `producer_received_events` até sucesso. 
- **lento:** `mode=lento` (`slow`, `slow_delay_ms`, padrão `2500`); se `200` chegar antes `WEBHOOK_TIMEOUT_MS`, `SUCCESS`; senão `TIMEOUT` + retry. Pode processar tarde; deduplicar `event_id`. Responder `2xx` dentro do timeout, processar assíncrono e `200`. `mode=ok`, `500`, `301`, `lento`; `on`, `off`; `mode=on`/`off`; `online`. `GET/POST/PUT /admin/mode`. `GET /logs`, `GET /receiver-logs`. 
- Receptor `X-Signature` parcial + `partialKey`, assinatura valida/invalida, evento, tentativa, resposta, data. Suporte sanitiza `X-Signature`, `X-Signature`/`x_signature`/`X-Signature` partial; documento mascarado. 
- `GET /webhooks/deliveries`, `GET /webhooks/deliveries/:id`, `GET /events`, `GET /support`; **Reenviar**. 

---

## 4. Saldo, taxas e conciliação

### 4.1. Por que tabela de lançamentos, não número solto?

- `ledger_entries`, append-only; **não** `UPDATE`/`DELETE`. `id`, `charge_id`, `withdrawal_id`, `type`, `account`, `amount_cents`, `status`, `memo`, `created_at`, `release_of`. Valores positivos/negativos; `account="producer"`.  Além da convenção, triggers no SQLite abortam qualquer `UPDATE`/`DELETE` em `ledger_entries`; correções só por lançamentos compensatórios.
- Tipos reais schema: `CREDIT_SALE`, `FEE`, `RELEASE`, `WITHDRAWAL_RESERVE`, `WITHDRAWAL_COMPLETED`, `WITHDRAWAL_RELEASED`, `ADJUSTMENT`. Na implementação atual `WITHDRAWAL_COMPLETED` **não** é inserido; `ADJUSTMENT` é usado em estorno/chargeback; `RELEASE` append-only. Saque `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`; `WITHDRAWAL_COMPLETED` não é usado. 
- `status=PENDING`, `AVAILABLE`, `POSTED`, `RELEASED`. **Disponível** = `AVAILABLE+POSTED+RELEASED`; **a liberar** = `PENDING`; `total=available+pending`. **Saldo = soma**, não número mutável. `GET /balance`, `GET /support/balance`, `GET /ledger`, `GET /support`, Suporte. 
- Filtros `key`, `producer`, `producer_id`, `account`; `key` casa `id` ou `Idempotency-Key` de cobrança/saque; producer casa `account`. `GET /balance`, `POST /balance/release-pending`. 

### 4.2. Exemplo numérico de taxa/líquido e quando fica disponível?

**R$197,00** = `19700`. `feePercentBps=FEE_PERCENT_BPS=400` (**4%**); `feeFixedCents=FEE_FIXED_CENTS=50` (**R$0,50**); `computeFee` `Math.round`. 
```text
percentPart = round(19700 × 400 / 10000) = 788
fixedPart   = 50
feeTotal    = 788 + 50 = 838
netCents    = 19700 - 838 = 18862
CREDIT_SALE +19700; FEE -838; líquido +18862
```
R$8,38 taxa; **R$188,62 líquido**. `CREDIT_SALE`, `FEE` iniciam `PENDING`. `releasePending`, `BALANCE_RELEASE_DELAY_MS`, padrão `60000`, libera ambos Pix e Cartão nesta implementação; Pix **pode** ser mais rápido, mas prazo único. 
- Liberação `RELEASE` `-original PENDING`, `+original AVAILABLE`, `release_of=original.id`, status `PENDING` + `AVAILABLE`, em transação; não reescreve original; `NOT EXISTS` + recheck evita duplicar. `POST /balance/release-pending`. 
- Saque não cobra taxa de saque neste simulador. `GET /balance`,  `GET /balance` traz `negative_balance`: chargeback `LOST` pode deixar o saldo negativo (dívida do produtor) e, nesse caso, qualquer saque dá `INSUFFICIENT_FUNDS`.

### 4.3. Como descobrir divergência gateway x provedor? E decisões que mudaram?

**Consulta** `GET/POST /reconciliation`, `GET /support/reconciliation`, `GET /support/attention`, `GET /support/:id`, Suporte **Conciliar**; `POST /charges/:id/reconcile`, `POST /withdrawals/:id/reconcile`. 
- `PROVIDER_PAID_GATEWAY_NOT_PAID`, `PROVIDER_FAILED_GATEWAY_PENDING`, `AMOUNT_MISMATCH`, `MISSING_PROVIDER_TX`, `LEDGER_CREDIT_SALE_MISSING`, `LEDGER_FEE_MISSING`, `LEDGER_CREDIT_AMOUNT_MISMATCH`, `LEDGER_FEE_AMOUNT_MISMATCH`, `LEDGER_DUPLICATE_CREDIT_SALE`, `LEDGER_DUPLICATE_FEE`, `WITHDRAWAL_UNKNOWN_RESERVE_HELD`, `WITHDRAWAL_STUCK_PROCESSING`, `REFUSED_WITHOUT_RELEASE`; `UNKNOWN`, `PENDING_STUCK`, `WITHDRAWAL_UNKNOWN`, `WITHDRAWAL_STUCK`, `WEBHOOK_EXHAUSTED`, `DIVERGENCE`.  A checagem `LEDGER_FEE_AMOUNT_MISMATCH` usa a taxa configurada no app (`FEE_PERCENT_BPS`/`FEE_FIXED_CENTS`).
- Não inventar `GATEWAY_WITHOUT_PROVIDER`, `PROVIDER_WITHOUT_GATEWAY`, `LEDGER_*` adicional, `PROVIDER_PAID_GATEWAY_NOT_NOTIFIED`, `ERROR_500→DECLINED`. 

**Decisões / correções em relação às referências**
1. **`INSTRUCOES-OPENCODE.md` vence** ZIPs/referências. Yago base principal; Mariana complemento convertido `better-sqlite3→node:sqlite`; Wallace só ideias; nada Python; não copiar bugs. Tudo ESM; zod; dotenv; cors; Express 5; Node `>=22.13`; sem git; sem nova dependência. 
2. **Idempotência** instrução vence referências que só comparam chave ou ausente; mesma chave corpo diferente `409`; sem chave nova; canonical `body_hash`. 
3. **Retry** instrução `2s,4s`, não referência `2s,4s,8s`; 3 total, não 3 retries extras. `REDIRECT_BLOCKED` não segue. 
4. **Timeout** nunca `FAILED`/`DECLINED`; `UNKNOWN`; `UNKNOWN` reconciliado. **Erro provider `ERROR_500`, `FAILED`, `FALHOU`, `CONCLUÍDO`, `CONFIRMED`, `RECUSADO`, `RECUSA`, `COMPLETED`, `REFUSED`, `PROCESSING`, `DESCONHECIDO`, `INDEFINIDO`.** 
5. **Ledger** não `UPDATE ledger_entries.available_now`; correções por lançamentos compensatórios; `RELEASE` append-only; `UNKNOWN` não libera. 
6. **Suporte** documento mascarado; IDs completos/sufixo; `renderSafe`, `escapeHtml`, sem `innerHTML`; erros Português; página ativa. 
7. **Caso B contradição:** original Caso B diz `FALHOU + estorno + CONCLUÍDO`; também conflita instrução timeout→`UNKNOWN`, `COMPLETED`, `REFUSED`; regra implementada = `PROCESSING→UNKNOWN→COMPLETED`, **sem** `FALHOU`, **sem** `WITHDRAWAL_RELEASED`, reserva permanece. Caso B correto reproduzido; `UNKNOWN→REFUSED` só com recusa conclusiva + `WITHDRAWAL_RELEASED`. 
8. **Caso original Pix `PENDENTE`/`CONFIRMADO`, Caso C `CONCLUÍDO`, Caso D e bônus** não inventar; mapping real abaixo. 
9. **Frontend** checkout + Vendedor + Provedor + Suporte; Vendedor saldo, saque, logs; saque sem estorno; Support `Consultar provedor`; Caso A provider `Pix pago sem avisar o gateway`; Caso C receptor. 
10. **Etapa 12 autorizada** estorno + chargeback; `ADJUSTMENT`; original `CREDIT_SALE`/`FEE`, `PAID`, `UNKNOWN`, `RELEASE`, `WITHDRAWAL_*` intactos. 

---

## Bônus — Etapa 12: Estorno e Chargeback

**Estorno total.** `POST /charges/:id/refund`, header `Idempotency-Key`, body opcional `{ "reason": "..." }`. Somente `PAID`, uma vez por cobrança, valor total; **sem reembolso parcial**; `amount_cents` é rejeitado. Após `RELEASE`, exige saldo disponível `>= N`; senão `422 INSUFFICIENT_FUNDS`. 
**Contabilidade.** Sem editar/apagar `CREDIT_SALE`, `FEE`, `RELEASE`, lançamentos originais. Original `CREDIT_SALE +A`, `FEE -F`, `N=A-F`. `reverseSaleAndFee` insere `ADJUSTMENT -A`, `ADJUSTMENT +F`, em `PENDING` ou `AVAILABLE` conforme `RELEASE`. `-A + F = -(A-F)=-N`; producer perde `N`; **taxa original `F` é restituída** no ledger. 
**R$197.** `A=19700`, `F=838`, `N=18862`; reversos `-19700`, `+838`; total removido `18862`. 
**Estado.** `PAID` nunca volta para `PENDING`, não há `REFUNDED`; reversão fica em `refunds`, `chargebacks`, `ledger`. `UNKNOWN` não relevante. 

**Chargeback.** `POST /charges/:id/chargeback`, `Idempotency-Key`, `{reason?}`; cobrança `PAID`, sem `refunds`, sem `OPEN/WON/LOST`, exige não há reversão prévia. `chargebacks` `OPEN`, `WON`, `LOST`; `OPEN→WON|LOST`. `POST /chargebacks/:id/resolve`, `Idempotency-Key`, `{ result: "WON" | "LOST" }`. 
- `OPEN`: disputa aberta; saldo inalterado. 
- `WON`: disputa ganha; saldo mantido. 
- `LOST`: disputa perdida; `reverseSaleAndFee kind=CHARGEBACK_LOST`, `CREDIT_SALE+FEE`, `ADJUSTMENT`, reserva não é usada, nada de saque. `LOST` só reverte se não houve `refunds`. 
- `GET /refunds`, `GET /chargebacks`, `GET /chargebacks/:id`, `GET /support/:id`. 

**Idempotência.** `refunds.idempotency_key`, `chargebacks.idempotency_key`, `resolution_idempotency_key`. `body_hash` canônico `reason`, `charge_id`, `result`. Replay `200`, `replayed=true`, sem novos `ADJUSTMENT`; mesma chave + corpo diferente `409`; nova chave em repetição `CHARGE_ALREADY_REFUNDED`, `CHARGEBACK_IN_PROGRESS`, `CHARGEBACK_ALREADY_RESOLVED`; sem chave interno gera. 
**Eventos.** `event_log` `charge.refund`, `chargeback.opened`, `chargeback.won`, `chargeback.lost`, `ledger.adjustment`. **Não** cria `payment.refunded`, `payment.chargeback`, `WEBHOOK` novo; eventos webhook obrigatórios permanecem. 
**Conciliação.** Provider `REFUNDED` + `PAID` sem reversão → `PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED`. Provider `CHARGEBACK`, `CHARGEBACKED`, `CHARGEBACK_LOST`, `LOST` + `PAID` sem reversão → `PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED`. Reversão registrada evita divergência correspondente; `GET /reconciliation`, `GET /support`. Não alterar `PAID`. 
**Frontend.** Vendas `PAID` têm **Estornar** + **Chargeback**; **Não há estorno em saque**, `WITHDRAWAL_*` não revertidos. Após estorno ou chargeback a venda **continua `PAID`** e recebe selo (`Estornada`, `Chargeback aberto`/`ganho`/`perdido`), lido de `GET /refunds` e `GET /chargebacks`; os botões de estorno/chargeback somem e, com chargeback `OPEN`, aparecem **Ganhar (WON)** / **Perder (LOST)** usando `POST /chargebacks/:id/resolve` com `Idempotency-Key` estável por chargeback+resultado. O Provedor lista `PENDING` **e `UNKNOWN`**, com aviso, ações compatíveis e **Conciliar**. O receptor é configurável por `?receiver=http://host:porta` ou `window.__PRODUCER_PORT__` (fallback `http://localhost:4000`). No Suporte, **Conciliar** de saque `UNKNOWN` usa `POST /withdrawals/:id/reconcile` e de cobrança `UNKNOWN`/`PENDING` usa `POST /charges/:id/reconcile`; a mensagem da ação não é sobrescrita pelo refresh. Saldo negativo exibe aviso; falha de rede mostra texto em Português. `renderSafe`, sem `innerHTML`. 
**Limites.** FakeProvider não chama provedor real; provider `REFUNDED`/`CHARGEBACKED` reconciliation só lê `provider_transactions`; não aplica evento provider `payment.refunded`/`payment.chargeback`; não há prazo legal, taxa específica de chargeback, retenção cautelar, reembolso parcial. 

---

## 5. Saque

### 5.1. O que acontece com saldo em cada desfecho?

`POST /withdrawals`, `GET /withdrawals`, `GET /withdrawals/:id`, `POST /withdrawals/:id/reconcile`. `Idempotency-Key`. `wdr_...`; `amount_cents` inteiro positivo; `currency=BRL`; `provider_action`.  O campo de valor do saque é só `amount_cents` (o apelido ambíguo `amount` foi removido).
- Criação em `PROCESSING`; insere `WITHDRAWAL_RESERVE -amount`; verifica saldo disponível + reserva atômica; sem saldo `422 INSUFFICIENT_FUNDS`, sem reserva/saque. Disponível reduz; total reduz pela reserva. 
- `COMPLETED`: provider confirma; **reserva permanece**; **não** insere `WITHDRAWAL_RELEASED`; não `WITHDRAWAL_COMPLETED`; valor saiu definitivamente; não paga 2x. 
- `REFUSED`: recusa; **`WITHDRAWAL_RELEASED +amount`**; reserva compensada; saldo restaurado; 
- `UNKNOWN`: resultado incerto; reserva **mantida**; **não devolve**; não `REFUSED`; não `FALHOU`; `UNKNOWN→COMPLETED` sem liberação, ou `UNKNOWN→REFUSED` com `WITHDRAWAL_RELEASED`. 
- `provider_status` `TIMEOUT`, `ERROR_500`, `UNKNOWN`, `COMPLETED`, `REFUSED`; `provider_ref`. `PROCESSING→COMPLETED|REFUSED|UNKNOWN`. Reconcile `COMPLETED/REFUSED` no-op repetido. 

### 5.2. Por que não devolver saldo na hora quando provedor não responde?

Timeout/erro incerto não prova recusa. Provedor pode ter pago ou vir a pagar. Devolver reserva imediatamente permitiria **novo saque/duplicidade**, saldo negativo, pagamento sem reserva. `UNKNOWN` preserva reserva até `reconcile`. Só resultado conclusivo `CONCLUÍDO`/`COMPLETED` permanece `COMPLETED`, ou recusa conclusiva `REFUSED` libera. Não repetir com outra `Idempotency-Key`. 

### 5.3. Como evitar pagar 2x e como suporte descobre desfecho real?

- `UNIQUE(idempotency_key)` + `body_hash` + transação `BEGIN IMMEDIATE`. `body_hash` só `amount_cents` + `currency`. **`provider_action` fora do `body_hash`**. Mesma chave + mesmo valor/moeda → replay `200`, sem nova reserva/provider call; `provider_action` diferente na replay não repete; chave + `amount_cents`/`currency` diferente → `409`; sem chave nova. 
- `provider_action`: `usar_modo_ativo`, `ok`, `recusa`, `timeout`, `erro500`, `demora`. Aliases reais incluem `decline`, `declined`, `delay`, `slow`, `lento`, `error500`, `erro_500`, `recusado`, `rejected`; canônico documentado só o primeiro conjunto. `provider_outcome`, `simulated_action` aliases de body não são contrato principal. 
- **`provider_action` outcomes**: `ok`→`COMPLETED`; `recusa`→`REFUSED`; `timeout`→`UNKNOWN`; `erro500`→`UNKNOWN`; `demora`→atraso 2s→`COMPLETED`. `demora→ok`. 
- `UNKNOWN` só conclui por query provider pela **`Idempotency-Key`** `provider.queryWithdrawal(withdrawal.idempotency_key)`, não por palpite, `FALHOU`, `CONCLUÍDO` inventado, reenvio nova chave. `FakeProvider.queryWithdrawal` lê `provider_config` `withdrawal_provider_<Idempotency-Key>`; aceita `CONCLUÍDO`, `CONCLUIDO`, `COMPLETED`, `PAID`, `OK`, `RECUSADO`, `RECUSA`, `REFUSED`, `REJECTED`, `DECLINED`, `FALHOU`, `FAILED`, `UNKNOWN`, `PROCESSING`, `PENDING`. Resultado desconhecido permanece `UNKNOWN`. O desfecho é definido pela API `POST|PUT /provider/withdrawals/:key` (`:key` = Idempotency-Key ou id do saque; corpo `{ "status": "CONCLUÍDO" | "RECUSADO" | ... }`; `GET` consulta), seguida de `POST /withdrawals/:id/reconcile`. 
- **Suporte:** `GET /support/search?q=`, `GET /support?q=`, `GET /support?id=`, `GET /support/:id`, `GET /withdrawals/:id`, `GET /events`, `GET /webhooks/deliveries`, `GET /support/attention`, `GET /reconciliation`, `GET /balance`, `GET /ledger`; timeline `events`, `webhook_attempts`, `ledger`, detail; `event_log`. `maskDocument`. `WITHDRAWAL_UNKNOWN`, `WITHDRAWAL_UNKNOWN_RESERVE_HELD`, `WITHDRAWAL_STUCK`. 

---

## Mapeamento do modo ativo do provedor

`provider_config.active_mode`, persistido. `GET /provider/mode`, `POST /provider/mode`, `PUT /provider/mode`. Default `pay_pix`. Per-charge `POST /provider/simulate` `{chargeId,action?}`; sem `action`, `provider.getActiveMode()`. `POST /provider/simulate` não recebe `charge_id`, é `chargeId`. 
`POST /provider/simulate` `action`; `POST /provider/events` separado. `GET /provider/transactions/:ref`. `POST /provider/receiver/*` **não implementado**; provider usa rotas receptor `GET/POST/PUT` no `PRODUCER_PORT`. 

**Cobrança**
```text
pay_pix        → Pix confirma; PAID; payment.approved
pay_pix_silent → Pix provider CONFIRMED sem aviso; PENDING; reconcile   (per-pedido; também aceito backend como active_mode, não oferecido como modo ativo padrão)
approve_card   → Cartão aprovado; PAID; payment.approved
decline_card   → Cartão recusado; DECLINED; payment.declined
delay          → resposta lenta + confirma; PAID; payment.approved
timeout        → UNKNOWN; query provider; não FAILED/DECLINED
error500       → UNKNOWN; query provider; não FAILED/DECLINED
```

**Saque com `provider_action="usar_modo_ativo"`**
```text
pay_pix        → ok
approve_card   → ok
pay_pix_silent → NÃO se aplica a saque; 422 ACTION_METHOD_MISMATCH
decline_card   → recusa
delay          → demora→ok
timeout        → timeout
error500       → erro500
```
Saque explícito ignora `active_mode`; `provider_action="usar_modo_ativo"` consulta active mode. `pay_pix_silent` Caso A não é `pay_pix`. 
