# AmploPay — Simulador de Gateway de Pagamentos

Simulador local de um gateway de pagamentos. O sistema recebe cobranças de um checkout (Pix ou cartão), conversa com um **provedor de pagamentos falso**, registra todo o dinheiro em um **livro-razão (ledger)**, avisa o vendedor por **webhooks assinados** e oferece um **painel de suporte** para investigar problemas e divergências.

> Todos os dados são fictícios. Nenhum pagamento real é feito, nenhuma informação sai da máquina local.

---

## 1. Apresentação do trabalho

O objetivo do projeto é reproduzir, em escala pequena, o funcionamento interno de um gateway de pagamentos real e os problemas que aparecem no dia a dia desse tipo de sistema:

- O mesmo pedido de pagamento chega duas vezes (clique duplo, rede instável).
- O provedor demora, dá timeout ou responde erro 500, e não se sabe se o pagamento passou.
- O banco confirma o pagamento, mas o gateway não é avisado.
- O webhook para o vendedor falha, é redirecionado ou chega duplicado.
- O vendedor pede saque e o provedor não responde com clareza.
- Uma venda já paga precisa ser estornada ou sofre chargeback.

Para cada situação, o código tem uma resposta segura: **idempotência**, **máquina de estados**, **estado UNKNOWN com reconciliação**, **ledger imutável (append-only)**, **assinatura HMAC**, **retentativas com espera crescente** e **detecção de divergências**.

O sistema roda como dois servidores:

| Servidor | Porta padrão | Função |
|---|---|---|
| Gateway | `3000` | API REST + as quatro telas (Checkout, Vendedor, Provedor falso, Suporte) |
| Receptor do produtor | `4000` | Simula o servidor do vendedor que recebe os webhooks |

---

## 2. Tecnologias, linguagens e ferramentas utilizadas

### 2.1 Linguagens

| Linguagem | Onde é usada |
|---|---|
| **JavaScript (ES Modules)** | Todo o back-end (`src/`) e a lógica das telas (`public/*.js`) |
| **SQL (dialeto SQLite)** | Criação das tabelas e índices (`database/schema.sql`) e todas as consultas |
| **HTML5** | Estrutura das quatro telas (`public/*.html`) |
| **CSS3** | Estilo visual compartilhado (`public/styles.css`), com variáveis CSS |

### 2.2 Plataforma e bibliotecas

| Ferramenta | Versão | Para que serve no projeto |
|---|---|---|
| **Node.js** | `>= 22.13.0` | Ambiente de execução do servidor |
| **node:sqlite** (`DatabaseSync`) | embutido no Node | Banco de dados SQLite sem dependência externa |
| **node:crypto** | embutido no Node | IDs aleatórios, hash SHA-256 e assinatura HMAC-SHA256 |
| **node:test** + **node:assert** | embutido no Node | Execução dos testes automatizados |
| **fetch / AbortController** | embutido no Node | Envio dos webhooks com timeout |
| **Express** | `^5.3.0` | Servidor HTTP, rotas e middlewares |
| **Zod** | `^4.6.7` | Validação dos dados recebidos pela API |
| **CORS** | `^2.8.6` | Libera chamadas entre as portas 3000 e 4000 |
| **dotenv** | `^18.0.10` | Carrega as variáveis do arquivo `.env` |
| **npm** | — | Gerenciador de pacotes e scripts |

### 2.3 Conceitos e técnicas aplicadas

- Arquitetura em **módulos** (charges, provider, ledger, webhooks, withdrawals, support).
- Padrão **Repository** para isolar o acesso ao banco.
- **Máquina de estados** para controlar as transições de status.
- **Transações SQL** (`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`).
- **Idempotência** via cabeçalho `Idempotency-Key` e hash do corpo.
- **Contabilidade por partidas** (ledger append-only, nunca altera lançamentos antigos).
- **Assinatura HMAC-SHA256** com comparação em tempo constante.
- **Retentativa com backoff** (espera crescente entre tentativas).
- Dinheiro sempre em **centavos inteiros** (sem ponto flutuante).
- **Mascaramento de dados sensíveis** (CPF e assinatura) no suporte.

---

## 3. Como executar

### 3.1 Pré-requisitos

- Node.js 22.13.0 ou superior.

### 3.2 Instalação

```bash
npm install
cp .env.example .env
```

### 3.3 Scripts disponíveis

| Comando | O que faz |
|---|---|
| `npm start` | Inicia o gateway (3000) e o receptor do produtor (4000) |
| `npm run dev` | Mesmo que `start`, reiniciando ao salvar arquivos (`node --watch`) |
| `npm test` | Roda todos os testes automatizados (`node --test`) |

### 3.4 Telas

Com o servidor rodando, acesse:

- `http://localhost:3000/` ou `/checkout.html` — Checkout do comprador
- `http://localhost:3000/producer.html` — Painel do vendedor
- `http://localhost:3000/provider.html` — Provedor falso
- `http://localhost:3000/support.html` — Suporte técnico
- `http://localhost:3000/health` — Verificação de saúde da API e do banco

O banco `data/amplopay.db` é criado automaticamente na primeira execução.

---

## 4. Variáveis de ambiente (`.env.example`)

| Variável | Padrão | Significado |
|---|---|---|
| `PORT` | `3000` | Porta do gateway |
| `PRODUCER_PORT` | `4000` | Porta do receptor do produtor |
| `DB_PATH` | `./data/amplopay.db` | Caminho do arquivo SQLite |
| `DEFAULT_WEBHOOK_URL` | `http://localhost:4000/hook` | Para onde os webhooks são enviados |
| `WEBHOOK_SECRET` | `whsec_ficticio_...` | Segredo usado na assinatura HMAC |
| `PROVIDER_TIMEOUT_MS` | `6000` | Tempo limite das chamadas ao provedor |
| `WEBHOOK_TIMEOUT_MS` | `5000` | Tempo limite de cada tentativa de webhook |
| `WEBHOOK_RETRY_DELAYS_MS` | `2000,4000` | Esperas entre as 3 tentativas de webhook |
| `BALANCE_RELEASE_DELAY_MS` | `60000` | Tempo até o saldo "a liberar" virar "disponível" |
| `FEE_PERCENT_BPS` | `400` | Taxa percentual em pontos-base (400 = 4%) |
| `FEE_FIXED_CENTS` | `50` | Taxa fixa em centavos (R$ 0,50) |
| `CURRENCY` | `BRL` | Moeda da simulação |

---

## 5. Estrutura de pastas

```
gateway-pagamento/
├── database/
│   └── schema.sql                 # Tabelas e índices do SQLite
├── public/                        # Front-end (servido pelo Express)
│   ├── checkout.html / .js        # Tela do comprador
│   ├── producer.html / .js        # Tela do vendedor
│   ├── provider.html / .js        # Tela do provedor falso
│   ├── support.html / .js         # Tela de suporte
│   └── styles.css                 # Estilo compartilhado
├── src/
│   ├── server.js                  # Ponto de entrada: sobe os dois servidores
│   ├── app.js                     # Monta o app Express e registra as rotas
│   ├── producerReceiver.js        # Servidor que simula o vendedor (porta 4000)
│   ├── config/env.js              # Leitura e validação das configurações
│   ├── database/db.js             # Conexão SQLite e transações
│   ├── middlewares/errorHandler.js
│   ├── utils/crypto.js            # IDs, hash e HMAC
│   └── modules/
│       ├── charges/               # Cobranças, estados, estornos e chargebacks
│       ├── provider/              # Provedor falso e reconciliação
│       ├── ledger/                # Livro-razão e cálculo de taxas
│       ├── webhooks/              # Envio e configuração de webhooks
│       ├── withdrawals/           # Saques
│       └── support/               # Log de eventos e painel de suporte
├── tests/                         # 17 arquivos, 121 testes automatizados
├── .env.example
└── package.json
```

---

## 6. Visão geral do fluxo

```
 Comprador            Gateway (3000)                 Provedor falso         Vendedor (4000)
     │                      │                              │                       │
     │ POST /charges ──────►│ cria cobrança PENDING        │                       │
     │                      │                              │                       │
     │                      │◄── POST /provider/simulate ──│ (pay_pix, timeout...) │
     │                      │ aplica evento do provedor    │                       │
     │                      │ PENDING → PAID / DECLINED    │                       │
     │                      │          → UNKNOWN (incerto) │                       │
     │                      │ grava CREDIT_SALE + FEE      │                       │
     │                      │ no ledger                    │                       │
     │                      │── webhook assinado (HMAC) ──────────────────────────►│
     │                      │   até 3 tentativas           │                       │
     │                      │                              │                       │
     │                Suporte: busca, timeline, divergências, reconciliação         │
```

---

## 7. Ponto de entrada — `src/server.js`

É o arquivo executado por `npm start`. Ele:

1. Carrega o `.env` com `import 'dotenv/config'`.
2. Lê as configurações com `getConfig()`.
3. Abre o banco com `initDatabase(config.dbPath)`.
4. Cria o app principal (`createApp`) e o coloca para ouvir na porta `PORT`.
5. Cria o receptor do produtor (`createProducerReceiver`) na porta `PRODUCER_PORT`, **usando o mesmo banco**.
6. Registra a função `shutdown()` nos sinais `SIGINT` (Ctrl+C) e `SIGTERM`. Ela fecha os dois servidores e depois o banco, garantindo um desligamento limpo.

---

## 8. Montagem da aplicação — `src/app.js`

A função `createApp(overrides)` constrói o servidor Express. Ela recebe `overrides` para que os testes possam injetar um banco em memória (`:memory:`).

### 8.1 Criação das dependências

```js
const repository = new ChargeRepository(db);
const provider = new FakeProvider({ db, repository, timeoutMs, feePercentBps, feeFixedCents });
const webhookService = new WebhookService({ db, config });
const withdrawalRepository = new WithdrawalRepository(db);
```

Cada módulo recebe o que precisa por parâmetro (injeção de dependência), o que facilita testar cada parte separadamente.

### 8.2 Middlewares

- `express.json({ verify })` — interpreta o corpo JSON e guarda o corpo bruto em `req.rawBody`.
- `cors()` — permite que a tela do provedor (porta 3000) chame o receptor (porta 4000).

### 8.3 Rota de saúde

`GET /health` executa `SELECT 1` no banco e devolve `{ status: 'ok', db: 'ok' | 'error' }`.

### 8.4 Registro das rotas

| Prefixo | Router | Módulo |
|---|---|---|
| `/charges` | `createChargeRouter` | Cobranças |
| `/charges` | `createReconcileRouter` | Reconciliação de cobrança |
| `/` | `createReversalRouter` | Estornos e chargebacks |
| `/provider` | `createProviderRouter` | Provedor falso |
| `/withdrawals` | `createWithdrawalRouter` | Saques |
| `/` | `createWebhookRouter` | Webhooks e configuração do produtor |
| `/support` | `createSupportRouter` | Painel de suporte |
| `/` | `createSupportGlobalRouter` | Saldo, ledger, eventos e conciliação |

### 8.5 Arquivos estáticos e erros

A pasta `public/` é servida em `/` e em `/public`. A raiz `/` abre o `checkout.html`. Por último entra o `errorHandler`, que captura qualquer erro das rotas. As principais instâncias ficam em `app.locals` para uso nos testes.

---

## 9. Configuração — `src/config/env.js`

- `toPositiveInteger(value, fallback)` — converte o texto para número inteiro positivo; se for inválido, usa o valor padrão. Isso impede que um `.env` mal preenchido quebre o sistema.
- `parseRetryDelays(value)` — transforma `"2000,4000"` em `[2000, 4000]`, descartando valores inválidos.
- `getConfig(env)` — devolve um objeto com todas as configurações já tratadas (portas, caminho do banco, segredos, timeouts, taxas e moeda).

---

## 10. Banco de dados

### 10.1 Conexão — `src/database/db.js`

**`initDatabase(dbPath)`**

1. Se o caminho não for `:memory:`, cria a pasta do arquivo (`fs.mkdirSync`).
2. Abre o banco com `new DatabaseSync(...)` (SQLite nativo do Node).
3. Ativa `foreign_keys`, define `busy_timeout = 5000` e, em arquivo, usa `journal_mode = WAL` (melhor concorrência de leitura e escrita).
4. Executa o `schema.sql`. Como todas as instruções usam `IF NOT EXISTS`, rodar de novo não apaga nada.

**`withTransaction(db, fn)`**

Executa `fn` dentro de `BEGIN IMMEDIATE ... COMMIT`. Se der erro, faz `ROLLBACK` e repassa o erro original. Se já existir uma transação aberta, apenas executa `fn` (permite chamar uma operação transacional dentro de outra). O `IMMEDIATE` trava a escrita logo no início, evitando que duas requisições simultâneas usem o mesmo saldo.

### 10.2 Esquema — `database/schema.sql`

Regra geral: **dinheiro sempre em centavos (`INTEGER`)**.

| Tabela | Para que serve |
|---|---|
| `charges` | Cobranças: valor, método (`pix`/`card`), status, dados do cliente, código Pix, referência do provedor |
| `idempotency_keys` | Registro das chaves de idempotência e do escopo (`charge` ou `withdrawal`) |
| `provider_events` | Eventos recebidos do provedor, com status `RECEIVED → PROCESSING → PROCESSED / FAILED` (deduplicação) |
| `provider_transactions` | O "lado do provedor": status que o banco/provedor tem para cada transação |
| `webhook_deliveries` | Cada webhook gerado: destino, payload, assinatura, status e número de tentativas |
| `webhook_attempts` | Cada tentativa de envio: código HTTP, duração, resultado (`SUCCESS`, `TIMEOUT`, `REDIRECT_BLOCKED`...) |
| `provider_config` | Modo ativo do provedor falso e respostas configuradas para saques |
| `producer_config` | URL e segredo do produtor, modo do receptor |
| `producer_received_events` | Eventos que o receptor já processou (para detectar duplicados) |
| `receiver_logs` | Log de tudo o que chegou ao receptor e do que ele respondeu |
| `refunds` | Estornos (no máximo um por cobrança: índice único em `charge_id`) |
| `chargebacks` | Disputas com status `OPEN`, `WON` ou `LOST` |
| `ledger_entries` | Livro-razão: todos os lançamentos de dinheiro |
| `withdrawals` | Saques: `PROCESSING`, `COMPLETED`, `REFUSED` ou `UNKNOWN` |
| `event_log` | Linha do tempo unificada de tudo o que aconteceu com cada entidade |

Os `CHECK` garantem que só valores válidos entrem no banco (por exemplo, `amount_cents > 0` e status dentro da lista permitida). Os índices aceleram as buscas por status, data, chave de idempotência e referência do provedor.

---

## 11. Utilitários de criptografia — `src/utils/crypto.js`

| Função | O que faz |
|---|---|
| `generateId(prefix)` | Gera IDs como `chg_3f9a1c...` a partir de `crypto.randomUUID()` (16 caracteres após o prefixo) |
| `stableStringify(value)` | Converte objeto em JSON **com as chaves em ordem alfabética**. Assim `{a,b}` e `{b,a}` geram o mesmo texto |
| `hashBody(value)` | SHA-256 do JSON estável. Usado para comparar se dois pedidos com a mesma chave são realmente iguais |
| `signHmac(rawBody, secret)` | Assinatura HMAC-SHA256 em hexadecimal |
| `verifyHmac(rawBody, header, secret)` | Confere a assinatura (aceita o prefixo `sha256=`) usando `crypto.timingSafeEqual`, que compara em tempo constante e evita ataques de temporização |

Prefixos de ID usados no sistema: `chg` (cobrança), `prov` (transação do provedor), `pev` (evento do provedor), `evt` (evento de webhook), `whd` (entrega de webhook), `wdr` (saque), `ref` (estorno), `cbk` (chargeback), `idem` (chave gerada automaticamente).

---

## 12. Tratamento de erros — `src/middlewares/errorHandler.js`

- **`AppError`** — classe de erro com `statusCode`, `code` (ex.: `CHARGE_NOT_FOUND`) e `details`.
- **`errorHandler`** — middleware final do Express. Responde sempre no formato:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [...] } }
```

Em erros 500 a mensagem é genérica (`Erro interno no gateway.`), para não expor detalhes internos.

---

## 13. Log de eventos — `src/modules/support/eventLog.js`

- `nowIso()` — data/hora atual em formato ISO.
- `logEvent(db, {...})` — grava uma linha em `event_log` com: tipo e ID da entidade, tipo do evento, **ator** (`gateway`, `fake-provider`, `support`, `producer`), status de origem e destino, resumo legível e metadados em JSON.
- `getEvents(db, tipo, id)` — retorna a linha do tempo de uma entidade em ordem cronológica.

Praticamente toda operação do sistema chama `logEvent`, o que permite ao suporte reconstruir a história completa de cada cobrança ou saque.

---

## 14. Módulo de Cobranças — `src/modules/charges/`

### 14.1 Validação — `chargeSchemas.js`

Schema Zod `createChargeSchema`:

- `amount_cents`: inteiro positivo.
- `currency`: apenas `BRL` (padrão).
- `method`: `pix` ou `card`.
- `customer`: `name` (1 a 120 caracteres), `email` válido, `document` (1 a 32 caracteres).
- `description`: opcional, até 200 caracteres.

### 14.2 Máquina de estados — `chargeStateMachine.js`

```
              ┌──────► PAID      (final)
              ├──────► DECLINED  (final)
  PENDING ────┼──────► FAILED    (final)
     │        └──────► EXPIRED   (final)
     │
     └──► UNKNOWN ───► PAID / DECLINED / FAILED / EXPIRED
```

- `CHARGE_STATES` — lista dos seis estados.
- `TERMINAL_STATES` — estados finais, que **nunca mudam**.
- `ALLOWED_TRANSITIONS` — mapa de quais transições são permitidas.
- `canTransition(de, para)` — retorna `true` ou `false`.
- `assertValidTransition(de, para)` — lança erro se: o estado não existir (400), a transição for redundante (409), o estado de origem for final (409) ou a transição for proibida (409).

O estado **UNKNOWN** representa "não sabemos o resultado". Ele existe para que um timeout **nunca seja tratado como recusa**, porque o pagamento pode ter sido aprovado do lado do provedor.

### 14.3 Repositório — `chargeRepository.js`

Classe `ChargeRepository`, responsável por toda leitura e escrita da tabela `charges`.

- `findById(id)` e `findByIdempotencyKey(key)` — buscas simples.
- `list(limit)` — lista as mais recentes, limitada a 500.
- **`createPending(data)`** — cria a cobrança dentro de uma transação:
  1. Se a chave já foi usada em **outro tipo** de operação (ex.: saque), erro 409 `IDEMPOTENCY_KEY_CONFLICT`.
  2. Se já existe cobrança com a mesma chave **e o mesmo hash** do corpo, devolve a existente com `replayed: true` (não cria outra).
  3. Se existe com a mesma chave **mas corpo diferente**, erro 409.
  4. Caso contrário, gera o ID, cria o código Pix fictício (só para `pix`), insere em `charges` com status `PENDING`, registra a chave em `idempotency_keys` e grava o evento `charge.created`.
- **`transition(id, novoStatus, opções)`** — muda o status com segurança:
  - Uma cobrança `UNKNOWN` só pode sair desse estado se `allowOnlyFromProviderCheck` for `true`, isto é, **somente com informação vinda do provedor**.
  - Valida a transição com `assertValidTransition`.
  - Atualiza status, referência e status do provedor, e registra o evento com estado de origem e destino.
- `serializeCharge(charge)` — converte a linha do banco no formato JSON da API (agrupa os dados do cliente em `customer`).

### 14.4 Rotas — `chargeRouter.js`

**`POST /charges`**

1. Lê o cabeçalho `Idempotency-Key`. Se não vier, gera um automaticamente.
2. Valida o corpo com Zod (erro 422 `VALIDATION_ERROR`).
3. Calcula a taxa com `computeFee`. Se a taxa consumir todo o valor (líquido ≤ 0), recusa com 422 `AMOUNT_TOO_LOW` e informa o valor mínimo.
4. Calcula o hash apenas dos campos relevantes (valor, moeda, método, nome, e-mail, documento, descrição).
5. Chama `createPending` e responde **201** (nova) ou **200** (replay idempotente).

**`GET /charges`** — lista as cobranças (parâmetro opcional `limit`).

**`GET /charges/:id`** — detalhe de uma cobrança ou 404 `CHARGE_NOT_FOUND`.

---

## 15. Provedor falso — `src/modules/provider/`

Simula a instituição que processa o pagamento de verdade. Permite provocar, de propósito, cada tipo de resposta.

### 15.1 Schemas — `providerSchemas.js`

Ações disponíveis (`PROVIDER_ACTIONS`):

| Ação | Comportamento simulado |
|---|---|
| `pay_pix` | Pix pago e gateway avisado |
| `pay_pix_silent` | Pix pago no provedor, **mas o gateway não é avisado** |
| `approve_card` | Cartão aprovado |
| `decline_card` | Cartão recusado |
| `delay` | Espera 2 segundos e confirma |
| `timeout` | Provedor não responde a tempo: resultado incerto |
| `error500` | Provedor responde erro HTTP 500: resultado incerto |

Também define `simulateSchema` (exige `chargeId`), `providerEventSchema` (exige um `id` único do evento) e `providerModeSchema` (para trocar o modo ativo).

### 15.2 Classe `FakeProvider` — `fakeProvider.js`

**Modo ativo**

- `getActiveMode()` / `setActiveMode(mode)` — o modo fica salvo em `provider_config`, então sobrevive a reinicializações. Padrão: `pay_pix`.

**Transações do provedor**

- `ensureTransaction(...)` — cria (ou atualiza) a transação em `provider_transactions` usando `ON CONFLICT ... DO UPDATE` e liga a `provider_ref` à cobrança.
- `setProviderStatus(ref, status)` e `setProviderError(ref, status, msg)` — atualizam o status do lado do provedor; o segundo também grava `provider.timeout` ou `provider.error500` no log.
- `eventFor(...)` — monta o objeto de evento que o provedor "envia" ao gateway.

**`simulate(chargeId, action)`**

Gera (ou reaproveita) a `provider_ref`, registra `provider.request` e executa um `switch` pela ação. Para aprovação ou recusa, devolve um evento pronto para ser aplicado. Para `pay_pix_silent`, marca o provedor como `CONFIRMED` sem gerar evento. Para `timeout` e `error500`, marca o provedor como incerto.

**`applyProviderEvent(payload)`** — o coração da integração com o provedor. Dentro de uma transação:

1. **Deduplicação:** se o evento com aquele `id` já foi `PROCESSED`, retorna `duplicate: true` sem fazer nada.
2. Registra o evento como `RECEIVED` e procura a cobrança por `charge_id` ou `provider_ref`. Se não achar, marca o evento como `FAILED`.
3. **Consistência entre `type` e `status`:** se o tipo diz `payment.approved` e o status diz `DECLINED`, o evento é rejeitado (`EVENT_TYPE_STATUS_CONFLICT`).
4. **Conferência de valor:** se o `amount_cents` do evento for diferente do valor da cobrança, o evento é rejeitado (`AMOUNT_MISMATCH`) e a diferença fica registrada no lado do provedor, para o suporte enxergar.
5. Converte o evento no estado de destino (`PAID`, `DECLINED`, `FAILED` ou `EXPIRED`).
6. Só aplica se a cobrança estiver `PENDING` ou `UNKNOWN`. Se ficar `PAID`, chama `postSaleAndFee` para lançar a venda e a taxa no ledger.
7. Se não houver mudança, grava `provider.event.ignored`.
8. Marca o evento como `PROCESSED`.

`rejectProviderEvent(...)` marca o evento como `FAILED` e grava `provider.event.rejected` com o motivo.

**Saques no provedor**

- `setWithdrawalOutcome(chaveOuId, status)` — define o que o provedor vai responder quando o gateway consultar aquele saque (salvo em `provider_config`).
- `queryWithdrawal(idempotencyKey)` — consulta o resultado de um saque **pela chave de idempotência**, como um gateway real faria.

### 15.3 Rotas — `providerRouter.js`

| Rota | Função |
|---|---|
| `GET /provider/mode` | Mostra o modo ativo |
| `POST` ou `PUT /provider/mode` | Troca o modo ativo |
| `POST /provider/simulate` | Executa uma ação sobre uma cobrança |
| `POST /provider/events` | Recebe um evento "do provedor" (com deduplicação) |
| `GET /provider/transactions/:ref` | Consulta a transação no lado do provedor |
| `POST`/`PUT /provider/withdrawals/:key` | Define a resposta do provedor para um saque |
| `GET /provider/withdrawals/:key` | Consulta o saque no provedor |

Detalhes de `POST /provider/simulate`:

- Se não vier `action`, usa o modo ativo.
- Verifica se a ação combina com o método: `pay_pix` só vale para Pix e `approve_card`/`decline_card` só para cartão (senão 422 `ACTION_METHOD_MISMATCH`).
- Depois de simular:
  - **Confirmado** ou **recusado** → aplica o evento e, se mudou algo, dispara o webhook para o vendedor.
  - **Silencioso** → apenas registra que o provedor confirmou; a cobrança continua `PENDING` (gera divergência para o suporte).
  - **Timeout / erro 500** → a cobrança vai para `UNKNOWN`.

A função auxiliar `notifyProducer` busca a cobrança atualizada e chama `webhookService.dispatch`.

---

## 16. Reconciliação de cobranças — `POST /charges/:id/reconcile`

Definida em `createReconcileRouter` (`providerRouter.js`). É o caminho para tirar uma cobrança de `UNKNOWN` (ou de `PENDING` com pagamento silencioso):

1. Se a cobrança já está em estado final, responde `resolved: true` sem mudar nada.
2. Consulta a transação no provedor pela `provider_ref`.
3. Converte o status do provedor: `CONFIRMED → PAID`, `DECLINED → DECLINED`, `FAILED → FAILED`, `EXPIRED → EXPIRED`.
4. Se o provedor ainda não tem resposta conclusiva, responde `resolved: false` e **não altera nada**.
5. Se tem, faz a transição (evento `charge.reconciled`, ator `support`), lança venda e taxa no ledger quando pago e envia o webhook correspondente.

---

## 17. Livro-razão (Ledger) — `src/modules/ledger/ledger.js`

O ledger é a fonte da verdade do dinheiro. **Nenhum lançamento é alterado ou apagado**: correções são feitas com novos lançamentos de sinal contrário (modelo *append-only*).

### 17.1 Tipos de lançamento

| Tipo | Sinal | Quando ocorre |
|---|---|---|
| `CREDIT_SALE` | + | Venda paga (valor bruto) |
| `FEE` | − | Taxa do gateway sobre a venda |
| `RELEASE` | ± | Liberação: move o valor de "a liberar" para "disponível" |
| `ADJUSTMENT` | ± | Reversão por estorno ou chargeback perdido |
| `WITHDRAWAL_RESERVE` | − | Reserva do valor no pedido de saque |
| `WITHDRAWAL_RELEASED` | + | Devolução da reserva quando o saque é recusado |

### 17.2 Status de saldo

- `PENDING` → compõe o saldo **a liberar**.
- `AVAILABLE`, `POSTED`, `RELEASED` → compõem o saldo **disponível**.

### 17.3 Funções

**`computeFee(amountCents, { feePercentBps, feeFixedCents })`**

```
parte percentual = arredonda(valor × bps ÷ 10000)
taxa total       = parte percentual + taxa fixa
líquido          = valor − taxa total
```

Exemplo com os padrões (4% + R$ 0,50) para R$ 19,70 (1970 centavos): percentual = 79, taxa = 129, líquido = 1841 centavos (R$ 18,41).

**`postSaleAndFee(db, charge)`** — grava `CREDIT_SALE` (+valor) e `FEE` (−taxa), ambos `PENDING`. É idempotente: se já existe `CREDIT_SALE` para a cobrança, não lança de novo.

**`releasePending(db, agora, prazo, filtros)`** — procura lançamentos `PENDING` de venda e taxa que já passaram do prazo de liberação, ainda não foram liberados e cuja cobrança não foi estornada nem perdeu chargeback. Para cada um, grava dois lançamentos `RELEASE`: um que **cancela o pendente** (−valor, `PENDING`) e outro que **cria o disponível** (+valor, `AVAILABLE`), ligados ao original por `release_of`.

**`reverseSaleAndFee(db, charge, { referenceId, kind })`** — cria dois `ADJUSTMENT` que anulam a venda e a taxa originais. Se o original já tinha sido liberado, a reversão sai do disponível; se não, sai do pendente.

**`getLedger(db, filtros)`** — lista lançamentos por conta, cobrança, saque ou chave de idempotência.

---

## 18. Estornos e chargebacks — `src/modules/charges/reversalRouter.js`

### 18.1 Estorno — `POST /charges/:id/refund`

- Só **estorno total**: enviar `amount_cents` gera 422 `PARTIAL_REFUND_NOT_SUPPORTED`.
- Idempotente pela `Idempotency-Key` + hash do corpo.
- Bloqueios: cobrança já estornada (409), cobrança não paga (422 `CHARGE_NOT_PAID`), chargeback em aberto (409) ou chargeback perdido (409).
- `checkRefundAvailableFunds` — se a venda já foi liberada, exige saldo disponível suficiente para devolver o líquido (o dinheiro pode já ter sido sacado). Se ainda estava pendente, apenas cancela o "a liberar".
- Grava em `refunds`, chama `reverseSaleAndFee(kind: 'REFUND')` e registra `charge.refund`.

### 18.2 Abrir chargeback — `POST /charges/:id/chargeback`

Cria a disputa com status `OPEN`. **O saldo não muda enquanto a disputa estiver aberta.** Não permite abrir se já houver estorno, disputa aberta ou disputa resolvida.

### 18.3 Resolver chargeback — `POST /chargebacks/:id/resolve`

Corpo: `{ "result": "WON" }` ou `{ "result": "LOST" }`.

- **WON** — o vendedor ganhou, o saldo é mantido.
- **LOST** — o vendedor perdeu, `reverseSaleAndFee(kind: 'CHARGEBACK_LOST')` anula a venda e a taxa.
- A resolução tem sua própria chave de idempotência (`resolution_idempotency_key`). Repetir com a mesma chave devolve o resultado anterior; tentar resolver de novo com outra chave gera 409.

### 18.4 Consultas

`GET /refunds`, `GET /chargebacks` (filtro opcional `?status=`) e `GET /chargebacks/:id`.

---

## 19. Saques — `src/modules/withdrawals/`

### 19.1 Repositório — `withdrawalRepository.js`

Estados: `PROCESSING`, `COMPLETED`, `REFUSED`, `UNKNOWN`.

- `getAvailableCents(db)` — soma o saldo disponível no ledger.
- **`createWithReserve(data)`** — em transação: verifica conflito de chave, faz replay idempotente, valida valor e moeda, **confere o saldo disponível** (422 `INSUFFICIENT_FUNDS` se faltar), cria o saque como `PROCESSING` e lança `WITHDRAWAL_RESERVE` (−valor). O dinheiro sai do disponível imediatamente, evitando dois saques do mesmo saldo.
- `complete(id)` — `PROCESSING/UNKNOWN → COMPLETED`. A reserva vira débito definitivo.
- `refuse(id)` — `PROCESSING/UNKNOWN → REFUSED` e lança `WITHDRAWAL_RELEASED` (+valor), devolvendo o saldo uma única vez.
- `markUnknown(id)` — `PROCESSING → UNKNOWN`. **A reserva é mantida**: o saldo não volta enquanto não se souber o resultado.
- `reconcile(id, statusDoProvedor)` — usa a resposta do provedor para concluir ou recusar. Se o provedor ainda estiver indefinido, não muda nada e apenas registra a consulta.
- `normalizeProviderWithdrawalStatus(status)` — aceita variações em português e inglês (`CONCLUÍDO`, `COMPLETED`, `RECUSADO`, `REFUSED`, `PENDENTE`...) e converte para os estados oficiais.

### 19.2 Rotas — `withdrawalRouter.js`

**`POST /withdrawals`**

1. Lê a `Idempotency-Key` e o campo `provider_action`, que diz como o provedor deve responder: `ok`, `recusa`, `timeout`, `erro500`, `demora` ou `usar_modo_ativo`.
2. `normalizeProviderAction` aceita sinônimos (ex.: `refused` → `recusa`, `delay` → `demora`).
3. `mapActiveProviderMode` converte o modo ativo do provedor de cobranças para o equivalente de saque (`pay_pix_silent` não se aplica a saques).
4. **Valida a ação antes de reservar saldo.**
5. Chama `releasePending` para liberar valores vencidos antes de conferir o saldo.
6. Cria o saque com reserva e aplica o resultado: `ok` e `demora` concluem, `recusa` devolve a reserva, `timeout` e `erro500` deixam `UNKNOWN`.

**`GET /withdrawals`** — lista (filtro opcional `?status=`).

**`GET /withdrawals/:id`** — aceita ID ou chave; devolve o saque, seus lançamentos, eventos e a consulta ao provedor.

**`POST /withdrawals/:id/reconcile`** — consulta o provedor pela chave de idempotência e resolve o saque.

---

## 20. Webhooks — `src/modules/webhooks/`

### 20.1 Configuração do produtor — `producerConfig.js`

- `getProducerConfig(db, padrões)` — URL e segredo do vendedor, com fallback para o `.env`.
- `setProducerConfig(db, { url, secret })` — salva com *upsert* em `producer_config`.

### 20.2 Serviço — `webhookService.js` (classe `WebhookService`)

**`dispatch(charge, eventType)`**

1. Monta o payload: `event_id`, `event_type`, dados da cobrança e do cliente.
2. Serializa em JSON e assina com HMAC-SHA256.
3. Grava em `webhook_deliveries` como `PENDING` e registra `webhook.generated`.
4. Chama `deliver`.

**`deliver(deliveryId)`** — até **3 tentativas automáticas**. Entre elas espera 2 s e depois 4 s (configurável). Para ao primeiro sucesso (`DELIVERED`); se todas falharem, marca `FAILED` e registra `webhook.failed`.

**`performAttempt(...)`** — uma tentativa:

- Envia `POST` com os cabeçalhos `X-Signature`, `X-Event-Id`, `X-Event-Type` e `X-Attempt-Number`.
- Usa `AbortController` para aplicar o timeout.
- Usa `redirect: 'manual'`: **redirecionamentos (3xx) não são seguidos** por segurança e contam como falha (`REDIRECT_BLOCKED`).
- Classifica o resultado: `SUCCESS` (2xx), `HTTP_ERROR`, `TIMEOUT` ou `NETWORK_ERROR`.
- Grava tudo em `webhook_attempts` (código, duração, corpo da resposta limitado a 2000 caracteres).

**`resend(deliveryId)`** — reenvio manual pelo suporte. Conta à parte das automáticas (`trigger_type: MANUAL`), mas continua a numeração do `X-Attempt-Number`.

`getDelivery` e `listDeliveries` retornam as entregas com suas tentativas e permitem filtrar por status e tipo de evento.

### 20.3 Rotas — `webhookRouter.js`

| Rota | Função |
|---|---|
| `GET /producer` | Mostra URL e segredo configurados |
| `PUT` ou `POST /producer` | Altera URL/segredo (URL validada com Zod) |
| `GET /webhooks/deliveries` | Lista entregas (`?status=`, `?event_type=`) |
| `GET /webhooks/deliveries/:id` | Detalhe com todas as tentativas |
| `POST /webhooks/deliveries/:id/resend` | Reenvio manual |
| `POST /webhooks/resend` | Reenvio manual informando `delivery_id` no corpo |

---

## 21. Receptor do produtor — `src/producerReceiver.js`

Servidor Express separado (porta 4000) que faz o papel do sistema do vendedor. Serve para testar como o gateway reage a cada comportamento do outro lado.

### 21.1 `POST /hook`

1. Lê o corpo **bruto** (`express.raw`). A assinatura precisa ser conferida sobre os bytes exatos que chegaram.
2. Valida o `X-Signature` com `verifyHmac`. Se inválida → **401**.
3. Se o `event_id` já foi processado → **200** com `duplicate: true` (o vendedor não processa duas vezes).
4. Aplica o modo configurado:
   - receptor desligado → **503**
   - modo `500` → **500**
   - modo `301` → **301** com cabeçalho `Location`
   - modo `lento` → espera (padrão 2,5 s) antes de responder
5. Grava o evento com `INSERT OR IGNORE`. Se outra tentativa chegou primeiro durante a espera, esta recebe `duplicate`.
6. Registra `webhook.received` e responde **200**.

Toda resposta passa pela função `send`, que grava em `receiver_logs` (com a assinatura parcialmente oculta).

### 21.2 Administração

| Rota | Função |
|---|---|
| `GET /admin/mode` ou `/mode` | Estado atual do receptor |
| `POST`/`PUT /admin/mode` | Liga/desliga, troca o modo, o destino do redirect e a espera; pode limpar eventos e logs |
| `GET /logs` ou `/receiver-logs` | Últimos 200 registros recebidos |

`normalizeMode` aceita variações (`error500`, `erro_500`, `slow`, `redirect301`...) e converte para `ok`, `500`, `301` ou `lento`.

---

## 22. Suporte técnico — `src/modules/support/supportRouter.js`

### 22.1 Funções de apoio

- `STATUS_PT` / `statusLabel` — tradução dos status para português (ex.: `UNKNOWN` → "Desconhecido / em análise").
- `maskDocument(value)` — oculta o CPF: `123.***.***-00`.
- `idMatches`, `matchingRecords`, `matchingCharge` — busca por ID completo ou pelos **últimos caracteres** (mínimo 4), como um atendente faria ao ler parte do código.
- `sanitizeWebhook` — mascara o CPF no payload e mostra só o começo da assinatura.

### 22.2 Detecção de divergências — `getDivergences(db, charge)`

Compara o gateway, o ledger e o provedor e aponta:

| Divergência | Significado |
|---|---|
| `LEDGER_CREDIT_SALE_MISSING` / `LEDGER_FEE_MISSING` | Cobrança paga sem o lançamento correspondente |
| `LEDGER_DUPLICATE_CREDIT_SALE` / `LEDGER_DUPLICATE_FEE` | Lançamento em duplicidade |
| `LEDGER_CREDIT_AMOUNT_MISMATCH` / `LEDGER_FEE_AMOUNT_MISMATCH` | Valor lançado diferente do esperado |
| `MISSING_PROVIDER_TX` | Gateway aponta para transação que o provedor não tem |
| `PROVIDER_PAID_GATEWAY_NOT_PAID` | Provedor confirmou, gateway não registrou o pagamento |
| `PROVIDER_FAILED_GATEWAY_PENDING` | Provedor recusou/falhou, gateway ainda pendente |
| `AMOUNT_MISMATCH` | Valor no provedor diferente do valor no gateway |
| `PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED` | Provedor estornou, gateway não |
| `PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED` | Provedor registra chargeback, gateway não ajustou |

### 22.3 Conciliação — `getReconciliation(db)`

Monta uma tabela com todas as cobranças e saques, mostrando status do gateway, status do provedor, a diferença encontrada e a rota sugerida para conciliar. Para saques aponta `UNKNOWN` com reserva retida, saque parado em processamento e saque recusado sem devolução.

### 22.4 Saldo — `getBalance(db, filtros)`

Antes de calcular, executa `releasePending`. Retorna `available_cents` (disponível), `pending_release_cents` (a liberar), `total_cents` e os últimos lançamentos. Pode filtrar por conta ou por chave de idempotência.

### 22.5 Itens que precisam de atenção — `getAttention(db, webhookService)`

Lista automaticamente:

- cobranças `UNKNOWN`;
- cobranças `PENDING` há mais de 10 minutos;
- cobranças com divergência;
- saques `UNKNOWN` ou em processamento há muito tempo;
- webhooks com as tentativas esgotadas.

### 22.6 Rotas

**Em `/support`:**

| Rota | Função |
|---|---|
| `GET /support/attention` (e sinônimos) | Itens que precisam de atenção |
| `GET /support/balance` | Saldo |
| `GET /support/reconciliation` | Tabela de conciliação |
| `GET /support/search?q=` | Busca por ID ou final do ID |
| `GET /support/events` | Eventos com filtros |
| `GET /support` | Visão geral (ou busca, se vier `q`) |
| `GET /support/:id` | Ficha completa: dados mascarados, linha do tempo, webhooks e tentativas, ledger, transação do provedor, estornos, chargebacks e divergências. Se o final do ID bater com mais de um registro, devolve `ambiguous: true` |

**Globais:**

| Rota | Função |
|---|---|
| `GET /events` | Eventos paginados (`offset`, `limit`) |
| `GET /balance` | Saldo |
| `GET /ledger` | Lançamentos |
| `POST /balance/release-pending` | Força a liberação dos valores vencidos |
| `GET`/`POST /reconciliation` | Conciliação |

---

## 23. Front-end — `public/`

Quatro telas em HTML + JavaScript puro (sem framework), todas com a mesma barra de navegação e o mesmo `styles.css`. Os scripts usam `fetch` para chamar a API e escapam o HTML antes de exibir dados (`escapeHtml`).

### 23.1 Checkout — `checkout.html` / `checkout.js`

- Formulário com valor, método (Pix/Cartão), descrição, nome, e-mail e CPF.
- `reaisParaCentavos` — converte o texto digitado para centavos **sem usar ponto flutuante**. Aceita `19,70`, `19.70`, `1.234,56` e `R$ 19,70`; rejeita notação científica, valores negativos e mais de duas casas decimais.
- `maskCPF` — formata o CPF enquanto o usuário digita.
- `validateForm` — valida tudo antes de enviar.
- Gera e exibe a **Idempotency-Key** do pedido. O botão "Reenviar mesmo pedido" manda a mesma chave (para demonstrar o replay) e "Nova cobrança" gera outra.
- Mostra o resultado: ID, status, replay, código Pix (com botão de copiar) e botão para atualizar o status.

### 23.2 Vendedor — `producer.html` / `producer.js`

- Cartões de saldo: **Disponível**, **A liberar** e **Total**, com botão para liberar o pendente.
- Formulário de **saque** com escolha da resposta do provedor (`usar modo ativo`, `ok`, `recusa`, `timeout`, `erro 500`, `demora→ok`) e chave de idempotência própria.
- Tabelas de **vendas** e **saques**.

### 23.3 Provedor falso — `provider.html` / `provider.js`

- Seleção e gravação do **modo ativo** (pagar Pix, aprovar cartão, recusar cartão, atrasar, timeout, erro 500).
- Lista de **cobranças pendentes** com botões para simular a resposta de cada uma.
- Exibição da **resposta do provedor**.
- Controle do **receptor do produtor** (porta 4000): ligar/desligar, modo `ok` / `500` / `301` / `lento`, e consulta ao log de recebimento com busca.

### 23.4 Suporte — `support.html` / `support.js`

- **Precisam de atenção** — itens problemáticos listados automaticamente.
- **Busca** por ID ou final do ID, abrindo a ficha completa da cobrança ou do saque.
- **Saldo**, **Webhooks** (com reenvio manual), **Eventos** (com filtros) e **Conciliação** (com botão para conciliar).

---

## 24. Testes automatizados — `tests/`

Executados com `npm test`, usando o executor nativo `node:test`. Cada teste cria um banco SQLite **em memória** e sobe o app em uma porta livre, então os testes não interferem entre si nem no banco real.

**Resultado atual: 121 testes, 121 aprovados.**

| Arquivo | Testes | O que verifica |
|---|---|---|
| `app.test.js` | 1 | Rota `/health` e conexão com o banco |
| `database.test.js` | 2 | Criação do esquema e das tabelas |
| `charges.test.js` | 4 | Criação de cobrança, validação e idempotência |
| `chargeStateMachine.test.js` | 3 | Transições permitidas e proibidas |
| `provider.test.js` | 8 | Ações do provedor, deduplicação de eventos e UNKNOWN |
| `ledger.test.js` | 6 | Cálculo de taxa, lançamentos e liberação de saldo |
| `reversals.test.js` | 6 | Estornos e chargebacks |
| `withdrawals.test.js` | 9 | Saques, reserva, devolução e reconciliação |
| `webhooks.test.js` | 6 | Assinatura, retentativas, redirect e reenvio |
| `support.test.js` | 6 | Busca, divergências, mascaramento e conciliação |
| `bugfixes.test.js` | 9 | Correções: valor divergente, type × status, valor mínimo etc. |
| `cases.test.js` | 4 | Fluxos completos de ponta a ponta |
| `checkout.test.js` | 2 | Lógica da tela de checkout |
| `frontend.test.js` | 1 | Presença e estrutura das telas |
| `producer-frontend.test.js` | 2 | Tela do vendedor |
| `provider-frontend.test.js` | 11 | Tela do provedor falso |
| `support-frontend.test.js` | 18 | Tela de suporte |

---

## 25. Referência rápida da API

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Saúde da API e do banco |
| POST | `/charges` | Criar cobrança (aceita `Idempotency-Key`) |
| GET | `/charges` | Listar cobranças |
| GET | `/charges/:id` | Detalhe da cobrança |
| POST | `/charges/:id/reconcile` | Reconciliar com o provedor |
| POST | `/charges/:id/refund` | Estorno total |
| POST | `/charges/:id/chargeback` | Abrir disputa |
| POST | `/chargebacks/:id/resolve` | Resolver disputa (`WON`/`LOST`) |
| GET | `/refunds`, `/chargebacks`, `/chargebacks/:id` | Consultas de reversões |
| GET / POST / PUT | `/provider/mode` | Ver ou trocar o modo do provedor |
| POST | `/provider/simulate` | Simular resposta do provedor |
| POST | `/provider/events` | Receber evento do provedor |
| GET | `/provider/transactions/:ref` | Transação no provedor |
| GET / POST / PUT | `/provider/withdrawals/:key` | Resposta do provedor para um saque |
| POST | `/withdrawals` | Solicitar saque |
| GET | `/withdrawals`, `/withdrawals/:id` | Consultar saques |
| POST | `/withdrawals/:id/reconcile` | Reconciliar saque |
| GET / PUT / POST | `/producer` | Configuração do webhook do vendedor |
| GET | `/webhooks/deliveries`, `/webhooks/deliveries/:id` | Entregas de webhook |
| POST | `/webhooks/deliveries/:id/resend`, `/webhooks/resend` | Reenvio manual |
| GET | `/support`, `/support/:id`, `/support/search`, `/support/attention` | Painel de suporte |
| GET | `/balance`, `/ledger`, `/events`, `/reconciliation` | Saldo, lançamentos, eventos e conciliação |
| POST | `/balance/release-pending` | Liberar saldo vencido |

**Receptor do produtor (porta 4000):** `POST /hook`, `GET/POST/PUT /admin/mode`, `GET /logs`.

---

## 26. Resumo das decisões de projeto

1. **Centavos inteiros** em todo o sistema, do formulário ao banco, para evitar erros de arredondamento.
2. **Idempotência** em cobranças, saques, estornos e chargebacks: o mesmo pedido repetido nunca gera efeito duplo, e a mesma chave com corpo diferente é recusada.
3. **UNKNOWN em vez de recusa**: timeout e erro 500 não significam "não pagou"; só a consulta ao provedor resolve.
4. **Estados finais imutáveis**, garantidos pela máquina de estados.
5. **Ledger append-only**: o histórico financeiro nunca é reescrito, só complementado.
6. **Reserva de saldo no saque** antes de chamar o provedor, e devolução apenas na recusa confirmada.
7. **Webhooks assinados**, com verificação em tempo constante, até três tentativas e bloqueio de redirecionamentos.
8. **Deduplicação** nos eventos do provedor e no receptor do vendedor.
9. **Transações `BEGIN IMMEDIATE`** para impedir que requisições simultâneas usem o mesmo saldo.
10. **Rastreabilidade total** pelo `event_log` e **privacidade** no suporte com CPF e assinaturas mascarados.
