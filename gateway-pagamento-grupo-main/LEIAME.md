# LEIAME — AmploPay Payment Gateway

## O que é e como subir

Simulador local e didático em Node.js + Express + `node:sqlite`, respondendo às cinco etapas do desafio: cobrança, pagamento/provedor, webhook, ledger/saldo/conciliação e saque; inclui Checkout, Vendedor, Provedor falso, Suporte. Todos os dados são **fictícios**, valores `amount_cents` inteiros, documentos/e-mails não reais, provedor e receptor locais. 

```bash
npm install
npm start
```

Abrir `http://localhost:3000`. Sem `.env`. `PORT`, `PRODUCER_PORT`, `DB_PATH`, `DEFAULT_WEBHOOK_URL`, `WEBHOOK_SECRET`, `PROVIDER_TIMEOUT_MS`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_RETRY_DELAYS_MS`, `BALANCE_RELEASE_DELAY_MS`, `FEE_PERCENT_BPS`, `FEE_FIXED_CENTS`, `CURRENCY` são opcionais em `.env.example`. Provedor `http://localhost:3000/provider.html`; receptor `http://localhost:4000`. 

**Fontes**
- `INSTRUCOES-OPENCODE.md`, obrigatório e prevalente sobre referências; requisitos das Etapas 0–14 e checklist.
- Original `amplopaydevelop/paymentgateway`, resumido na instrução; não houve acesso externo nem cópia literal.
- **Yago** `Gateway-pagamento-yago.zip`, `Gateway-pagamento-main`, referência principal; mesma stack, backend, frontend, `producerReceiver`, testes/casos; `ERROR_500→DECLINED` foi corrigido, não copiado. Referências eventualmente extraídas **fora do projeto** `/tmp/opencode/ref/`. 
- **Mariana** `teste-suporte-marianarodrigues-main.zip`, referência secundária de Suporte/abas/conciliação/estorno; `better-sqlite3` convertido para `node:sqlite`; Etapa 12 **autorizada**; implementação local simplificada, sem copiar bugs. 
- **Wallace** `gateway-pagamentos-wallace.zip`, `gateway-pagamentos-main`, só ideias ledger/idempotência/timeline; Python/FastAPI incompleto; nada portado. 
- `readmes/`, documentação original dentro do repo, **não** sobrepõe instrução; nenhum código/ZIP alterado. 
- Padrões públicos relevantes conceitualmente: HMAC-SHA256, `Idempotency-Key`, HTTP `2xx`, `301`/`302`, retry, `UNKNOWN`; **não sei** se houve verificação web externa nesta etapa. 

**Tecnologias**
- Node.js `>=22.13`, ESM, Express `5`, `node:sqlite` `DatabaseSync`, `zod`, `dotenv`, `cors`, `node --test`. 
- SQLite `PRAGMA foreign_keys`, `busy_timeout`, `WAL` arquivo, `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`. 
- HTML5 + CSS + JavaScript puro; navbar; sem build/CDN/framework; rendering `textContent`, `renderSafe`, `escapeHtml`, **sem `innerHTML`**; estados carregando/vazio/erro/offline. 
- HMAC-SHA256 `X-Signature`, corpo bruto, `X-Event-Id`, `X-Event-Type`, `X-Attempt-Number`, `timingSafeEqual`. 
- **Sem nova dependência**, sem banco externo, sem git, sem dados reais. 

**Arquitetura**
`src/modules/charges`, `provider`, `webhooks`, `ledger`, `withdrawals`, `support`; `src/producerReceiver.js`; `src/app.js`, `src/server.js`; `database/schema.sql`; `public/checkout.*`, `producer.*`, `provider.*`, `support.*`, `styles.css`. 

**Estados** cobrança `PENDING`, `PAID`, `DECLINED`, `FAILED`, `EXPIRED`, `UNKNOWN`; saque `PROCESSING`, `COMPLETED`, `REFUSED`, `UNKNOWN`. `UNKNOWN` não é `FAILED`; saque `UNKNOWN` mantém reserva; `PAID` terminal. `PENDING→PAID|DECLINED|FAILED|EXPIRED|UNKNOWN`; `UNKNOWN→PAID|DECLINED|FAILED|EXPIRED`. 

**Decisões**
1. **Correção Caso B:** original contraditório `FALHOU + estorno + CONCLUÍDO` foi **não reproduzido**. Fluxo `PROCESSING→UNKNOWN→COMPLETED`; `WITHDRAWAL_RESERVE`, `WITHDRAWAL_RELEASED`, `CREDIT_SALE`, `FEE`, `RELEASE`. 
2. Timeout/500 `UNKNOWN`, consultar provedor; nunca `FAILED`/`DECLINED` por ausência de resposta. 
3. `pay_pix`, `pay_pix_silent`, `approve_card`, `decline_card`, `delay`, `timeout`, `error500`; `pay_pix_silent` Caso A; `422 ACTION_METHOD_MISMATCH`. 
4. `provider_action` saque `usar_modo_ativo`, `ok`, `recusa`, `timeout`, `erro500`, `demora`; mapeamento `pay_pix/approve_card→ok`, `decline_card→recusa`, `delay→demora`, `pay_pix_silent` N/A. `provider_config.active_mode`. 
5. Webhook `payment.approved`, `payment.declined`, `payment.failed`, `payment.expired`; 3; `AUTO`, `MANUAL`; `2s`, `4s`; sem redirect; falha webhook não muda dinheiro. 
6. Ledger append-only `PENDING`, `AVAILABLE`, `POSTED`, `RELEASED`; append-only por aplicação; `releasePending`; saldo = soma; fee `4% + R$0,50`, `FEE_PERCENT_BPS=400`, `FEE_FIXED_CENTS=50`. **R$197=19700; FEE=-838; líquido=18862**. 
7. **Conciliação** `PROVIDER_PAID_GATEWAY_NOT_PAID`, `UNKNOWN`, `WITHDRAWAL_UNKNOWN`, `WEBHOOK_EXHAUSTED`, `DIVERGENCE`; Caso A consulta `POST /charges/:id/reconcile`. 
8. **Conciliação `PAID` agora registra `CREDIT_SALE` + `FEE` atomicamente**, inclusive em `pay_pix_silent`; `postSaleAndFee` evita duplicação. (Correção em `src/modules/provider/providerRouter.js`.) 
9. `maskDocument`; `X-Signature` parcial; no innerHTML. 
10. Contradições avisadas: mínimo original A/C + B desejável vs entregável A/B/C + D; retry referência `2s,4s,8s` vs instrução `2s,4s`; Caso B original `FALHOU`; Caso B `CONCLUÍDO` vs implementação `CONCLUÍDO` query normalizada `COMPLETED`. 
11. **Etapa 12 autorizada:** `POST /charges/:id/refund`, `POST /charges/:id/chargeback`, `POST /chargebacks/:id/resolve`, `GET /refunds`, `GET /chargebacks`. Estorno total `PAID`, uma vez; `reason`; `Idempotency-Key`; replay/conflito. `ADJUSTMENT -A +F` reverte `CREDIT_SALE +A`, `FEE -F`, **taxa restituída**; original intacto; `PAID`. Chargeback `OPEN→WON|LOST`, `WON`, `LOST`, `result`; `LOST` reversão, `WON`, `OPEN`. `POST /charges/:id/refund` `amount_cents` informado é rejeitado; estorno parcial não aceito. No saque. 
12. **Conciliação + eventos:** `PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED`, `PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED`, `event_log` `charge.refund`, `chargeback.*`, `ledger.adjustment`; provider event `payment.refunded`/`payment.chargeback` **não implementado**; provider `REFUNDED`/`CHARGEBACKED`, `CHARGEBACK`, `CHARGEBACK_LOST`, `LOST`. Frontend `Estornar`, `Chargeback`. 

**Casos**
- `casos/caso-a.md`: Pix `CONFIRMED` x `PENDING`; `PROVIDER_PAID_GATEWAY_NOT_PAID`; Conciliar. 
- `casos/caso-b.md`: `R$480`, `UNKNOWN`, reserva, query `CONCLUÍDO`, `COMPLETED`; `REFUSED` alternativo. 
- `casos/caso-c.md`: `EV-3001`, `payment.approved`, `301`, `Location`, 3 tentativas, Reenviar, `mode=301/ok`. 
- `casos/caso-d.md`: produtor irritado só escrita. 
- `tests/cases.test.js`: A/B/C reais; D verifica estrutura; **não** reproduz Caso B original incorreto. 

**Limites / “não sei”**
- **Não** é gateway real: sem provedor/banco/adquirente, credenciais, chave real, dinheiro, liquidação real, transferência bancária, tokenização, antifraude, split, moeda real, SLA, prazo legal; estorno/chargeback são simulação local, sem reversão real. 
- `FakeProvider`; `POST /provider/events` local sem HMAC provedor→gateway na implementação; `provider_ref`, `event_id`, `CONFIRMED`, `CONCLUÍDO` são simulados. `provider.queryWithdrawal` lê `provider_config`, não consulta instituição. 
- Sem `provider_action="FALHOU"`; sem novos endpoints. 
- Sem conta bancária de destino, multi-produtor, tenant/account separado, autenticação/autorização, rate limit, retention policy, backup, encryption at rest, KMS. Account `producer`. 
- Sem fila persistente externa; retry em processo `setTimeout`, attempts persistidos; restart pode interromper dispatch in-flight; sem scheduler automático. `PENDING`, `UNKNOWN`, `PROCESSING` não são resolvidos sozinhos no tempo sem chamar `reconcile`/`release-pending`. 
- `EXPIRED` suportado, mas não gerado automaticamente. `ADJUSTMENT` usado em estorno/chargeback; `WITHDRAWAL_COMPLETED` schema reservado, não usado. `RELEASE` append-only. 
- Release `BALANCE_RELEASE_DELAY_MS`; Pix não tem prazo separado nesta implementação. 
- `UNKNOWN` não sei resultado externo sem resposta conclusiva. **Não sei / não consegui verificar** provedor real, receptor Duda real `http://duda.example/webhook`, `TX-1001` real, `W-2001` real, `504` real, CPF real, prazo Pix/cartão legal. 
- Receptor `lento`, timeout/503 etc simulados; `mode=off` `503`; `UNKNOWN` não libera saldo. 
- Caso original `EV-3001`. **Caso D não reproduzido.** 

**Verificação** `npm test`, `node --check`, páginas `/`, `/checkout.html`, `/producer.html`, `/provider.html`, `/support.html`, `GET /health`, receptor `:4000`. **Pasta limpa:** `npm install`, `npm test`, `npm start`; **121/121 testes**, **0 falhas**. Quatro páginas, `/health` e receptor `:4000` responderam **HTTP 200** com `npm start`; navbar e página ativa conferidos nos 4 HTML; fluxo Pix ponta a ponta (cobrança → pagamento → webhook entregue → saldo a liberar) executado; interações do frontend (checkout, vendedor, provedor, suporte, XSS como texto, API offline) exercitadas em **jsdom**, sem erros de script. **Não verificado:** teste visual em navegador real (layout, CSS, tela de celular, foco por teclado). 

**Ferramentas/modelos de IA usados:** `a preencher pelo autor`

*(Campo propositalmente não preenchido pelo agente; autor declara ferramentas/modelos.)*
