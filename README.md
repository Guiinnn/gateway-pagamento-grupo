# AmploPay - Simulador de Gateway de Pagamentos

O AmploPay é um projeto acadêmico que simula o funcionamento interno de um gateway de pagamentos. Ele permite estudar cobranças, pagamentos, webhooks, livro-razão, saques, estornos, chargebacks e conciliação em um ambiente local.

Todos os dados são fictícios. Nenhum pagamento real é processado e nenhuma informação é enviada para provedores ou bancos externos.

## Integrantes

- Mariana Rodrigues
- Wallace Ramos
- Yago Nocelli

## Como o projeto foi desenvolvido

A equipe apresentou os projetos individuais e analisou as propostas para identificar as melhores soluções. Depois, os requisitos e as funcionalidades foram organizados em conjunto.

Para evitar conflitos de versão durante a fase inicial, o desenvolvimento foi centralizado em um único repositório e realizado com programação em conjunto.

## O que o sistema faz

- cria cobranças por Pix ou cartão;
- simula aprovações, recusas, atrasos, timeouts e erros do provedor;
- evita cobranças duplicadas com idempotência;
- registra os movimentos financeiros em um ledger;
- envia webhooks assinados ao vendedor;
- permite consultar, conciliar e investigar divergências;
- processa saques com reserva de saldo;
- permite estornos totais e disputas de chargeback;
- oferece páginas separadas para comprador, vendedor, provedor e suporte.

## Tecnologias

| Área | Tecnologia |
|---|---|
| Front-end | HTML5, CSS3 e JavaScript |
| Back-end | JavaScript com Node.js e Express |
| Banco de dados | SQLite com `node:sqlite` |
| Validação | Zod |
| Configuração | dotenv |
| Testes | `node:test` |

Requisitos:

- Node.js 22.13.0 ou mais recente;
- npm.

## Como executar

Na pasta do projeto, execute:

```bash
npm install
npm start
```

O sistema será iniciado em:

| Serviço | Endereço |
|---|---|
| Gateway e páginas | http://localhost:3000 |
| Receptor do vendedor | http://localhost:4000 |

Para parar o sistema, pressione `Ctrl + C`.

## Páginas disponíveis

| Página | Endereço |
|---|---|
| Checkout | http://localhost:3000/checkout.html |
| Vendedor | http://localhost:3000/producer.html |
| Provedor falso | http://localhost:3000/provider.html |
| Suporte | http://localhost:3000/support.html |

## Fluxo básico

1. O comprador cria uma cobrança no Checkout.
2. A cobrança começa com o status `PENDING`.
3. O Provedor falso aprova, recusa ou simula uma falha.
4. Quando aprovado, o gateway registra os valores no ledger.
5. Um webhook é enviado ao receptor na porta 4000.
6. O vendedor acompanha o pagamento e pode solicitar um saque.
7. O Suporte pode buscar registros, verificar divergências e reconciliar resultados incertos.

## Estados principais

### Cobranças

- `PENDING`: aguardando o resultado do provedor;
- `PAID`: pagamento confirmado;
- `DECLINED`: pagamento recusado;
- `FAILED`: pagamento falhou;
- `EXPIRED`: cobrança expirou;
- `UNKNOWN`: o resultado não pôde ser confirmado.

Cobranças em `UNKNOWN` não são tratadas automaticamente como recusadas. É necessário consultar o provedor ou executar uma conciliação.

### Saques

- `PROCESSING`: saque em processamento;
- `COMPLETED`: saque concluído;
- `REFUSED`: saque recusado;
- `UNKNOWN`: o provedor não confirmou o resultado.

Quando o resultado de um saque é incerto, o saldo reservado não é liberado automaticamente.

## Estrutura do projeto

```text
database/   estrutura das tabelas SQLite
public/     páginas HTML, CSS e JavaScript
src/        servidor e regras de negócio
  modules/
    charges/
    ledger/
    provider/
    support/
    webhooks/
    withdrawals/
tests/      testes automatizados
casos/      situações usadas nos testes e estudos
data/       banco SQLite local
```

Arquivos principais:

- `src/server.js`: inicia o gateway e o receptor;
- `src/app.js`: configura o servidor Express e suas rotas;
- `src/producerReceiver.js`: recebe os webhooks na porta 4000;
- `database/schema.sql`: cria as tabelas do banco;
- `public/`: contém as quatro páginas do sistema.

## Configurações opcionais

O projeto funciona sem `.env`. Caso queira personalizar as configurações, crie um arquivo `.env` na raiz:

```env
PORT=3000
PRODUCER_PORT=4000
DB_PATH=./data/amplopay.db
DEFAULT_WEBHOOK_URL=http://localhost:4000/hook
WEBHOOK_SECRET=whsec_ficticio_amplopay_local_dev
PROVIDER_TIMEOUT_MS=6000
WEBHOOK_TIMEOUT_MS=5000
WEBHOOK_RETRY_DELAYS_MS=2000,4000
BALANCE_RELEASE_DELAY_MS=60000
FEE_PERCENT_BPS=400
FEE_FIXED_CENTS=50
CURRENCY=BRL
```

Os valores padrão são definidos em `src/config/env.js`.

## Comandos disponíveis

```bash
npm start      # inicia o gateway e o receptor
npm run dev    # inicia com reinício automático ao alterar arquivos
npm test       # executa os testes automatizados
```

## Testes

Os testes usam bancos SQLite em memória e não alteram o banco principal.

```bash
npm test
```

Até a versão atual, o projeto possui 121 testes automatizados cobrindo cobranças, estados, provedor falso, ledger, saques, webhooks, suporte, estornos e chargebacks.

## API principal

### Cobranças

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/charges` | Criar cobrança |
| `GET` | `/charges` | Listar cobranças |
| `GET` | `/charges/:id` | Consultar cobrança |
| `POST` | `/charges/:id/reconcile` | Consultar o provedor e reconciliar |
| `POST` | `/charges/:id/refund` | Fazer estorno total |
| `POST` | `/charges/:id/chargeback` | Abrir chargeback |
| `POST` | `/chargebacks/:id/resolve` | Resolver chargeback como ganho ou perdido |

### Provedor falso

| Método | Rota | Descrição |
|---|---|---|
| `GET/POST/PUT` | `/provider/mode` | Consultar ou alterar o modo ativo |
| `POST` | `/provider/simulate` | Simular uma ação sobre uma cobrança |
| `POST` | `/provider/events` | Receber um evento do provedor |
| `GET` | `/provider/transactions/:ref` | Consultar uma transação do provedor |

### Saques

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/withdrawals` | Solicitar saque |
| `GET` | `/withdrawals` | Listar saques |
| `GET` | `/withdrawals/:id` | Consultar um saque |
| `POST` | `/withdrawals/:id/reconcile` | Reconciliar um saque |

### Webhooks

| Método | Rota | Descrição |
|---|---|---|
| `GET/POST/PUT` | `/producer` | Consultar ou alterar a configuração do vendedor |
| `GET` | `/webhooks/deliveries` | Listar entregas |
| `GET` | `/webhooks/deliveries/:id` | Consultar uma entrega |
| `POST` | `/webhooks/deliveries/:id/resend` | Reenviar manualmente |

### Suporte e consultas gerais

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/health` | Verificar a API e o banco |
| `GET` | `/support/attention` | Listar itens que precisam de atenção |
| `GET` | `/support/search?q=` | Buscar registros por ID |
| `GET` | `/support/:id` | Consultar detalhes, eventos e divergências |
| `GET` | `/balance` | Consultar saldo |
| `GET` | `/ledger` | Consultar lançamentos |
| `GET` | `/events` | Consultar eventos |
| `GET` | `/reconciliation` | Consultar divergências de conciliação |

As operações sensíveis aceitam o cabeçalho `Idempotency-Key`. Isso impede que uma mesma requisição gere cobranças, saques ou estornos duplicados.

## Receptor do vendedor

O receptor funciona na porta 4000 e recebe as notificações em `POST /hook`.

Também oferece rotas administrativas:

- `GET /admin/mode`: consulta o modo atual;
- `POST/PUT /admin/mode`: liga ou desliga o receptor e escolhe respostas como `ok`, `500`, `301` ou atraso;
- `GET /logs`: mostra os webhooks recebidos.

## Regras financeiras

- todos os valores são armazenados em centavos;
- cobrança paga gera um crédito de venda e uma taxa;
- o ledger nunca altera ou apaga lançamentos antigos;
- estornos e chargebacks perdidos geram lançamentos de ajuste;
- saques reservam o saldo disponível antes da confirmação;
- a reserva é devolvida apenas quando o saque é recusado ou estornado;
- o saldo pendente é liberado após o prazo configurado.

## Recursos de segurança e confiabilidade

- assinatura HMAC-SHA256 nos webhooks;
- comparação segura da assinatura;
- verificação do corpo original recebido;
- deduplicação de eventos;
- bloqueio de redirecionamentos em webhooks;
- até três tentativas automáticas de entrega;
- mascaramento de CPF e informações sensíveis no suporte;
- transações SQL para evitar alterações simultâneas no mesmo saldo.

## Limitações

Este projeto é uma simulação educacional e não é um gateway de pagamentos real.

Não realiza:

- pagamentos com cartão ou Pix reais;
- transferências bancárias;
- integração com adquirentes;
- autenticação de usuários;
- pagamentos ou liquidações reais;
- conexão com sistemas externos de produção.

O resultado `UNKNOWN` representa uma situação incerta. Ele só pode ser resolvido quando o provedor informa um resultado conclusivo.
