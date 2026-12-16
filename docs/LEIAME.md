# AmploPay - Gateway de Pagamentos

## O que este projeto faz

O AmploPay é um sistema criado para estudar como funciona um gateway de pagamentos.

Ele simula todo o processo localmente:

- criação de cobranças;
- pagamento por Pix ou cartão;
- confirmação pelo provedor falso;
- envio de notificações para o vendedor;
- controle de saldo;
- estornos e chargebacks;
- criação e consulta de saques.

Este projeto usa apenas dados fictícios. Nenhum pagamento real é feito e nenhuma informação é enviada para um serviço externo.

## Telas disponíveis

Depois de iniciar o sistema, abra:

- Checkout: http://localhost:3000/checkout.html
- Vendedor: http://localhost:3000/producer.html
- Provedor falso: http://localhost:3000/provider.html
- Suporte: http://localhost:3000/support.html

Você também pode acessar a página inicial:

- http://localhost:3000

## Como executar o projeto

### 1. Instale o Node.js

É necessário usar o Node.js versão 22 ou mais recente.

Com o projeto aberto no terminal, execute:

```bash
npm install
```

Esse comando instala as bibliotecas usadas pelo projeto.

### 2. Inicie o sistema

```bash
npm start
```

O sistema usa duas portas:

- **3000:** sistema principal e páginas;
- **4000:** servidor que recebe as notificações enviadas pelo gateway.

Para parar o sistema, pressione `Ctrl + C` no terminal.

## Como testar

Execute:

```bash
npm test
```

O projeto possui testes automáticos para verificar cobranças, saques, notificações, saldo, estornos e outras funcionalidades.

## Como usar o sistema

### Criar uma cobrança

1. Abra o **Checkout**.
2. Preencha o nome, o e-mail e o documento.
3. Escolha Pix ou cartão.
4. Informe o valor.
5. Clique no botão para criar a cobrança.

### Registrar o pagamento

1. Abra o **Provedor falso**.
2. Encontre a cobrança criada.
3. Selecione uma ação, como aprovar ou recusar o pagamento.
4. Confirme a ação.

### Acompanhar o vendedor

No painel do **Vendedor**, é possível:

- consultar o saldo;
- visualizar cobranças;
- solicitar saques;
- consultar notificações;
- acompanhar estornos e chargebacks.

### Investigar problemas

O painel de **Suporte** permite buscar uma cobrança pelo identificador e visualizar:

- situação da cobrança;
- movimentações do saldo;
- notificações enviadas;
- divergências;
- tentativas de atendimento.

## Estrutura do projeto

- `public/`: páginas e arquivos exibidos no navegador;
- `src/`: código principal do servidor;
- `src/modules/`: regras de cobranças, saques, saldo e notificações;
- `database/`: estrutura das tabelas do banco de dados;
- `data/`: banco de dados SQLite usado pelo projeto;
- `tests/`: testes automáticos;
- `casos/`: exemplos de situações estudadas no projeto.

## Configurações opcionais

O projeto funciona sem configuração adicional. Caso seja necessário, você pode criar um arquivo `.env` na raiz do projeto.

As configurações principais são:

- `PORT`: porta do sistema principal. Padrão: `3000`;
- `PRODUCER_PORT`: porta do receptor de notificações. Padrão: `4000`;
- `DB_PATH`: caminho do banco de dados;
- `DEFAULT_WEBHOOK_URL`: endereço que recebe as notificações;
- `WEBHOOK_SECRET`: chave usada para assinar notificações fictícias;
- `PROVIDER_TIMEOUT_MS`: tempo máximo de espera do provedor;
- `WEBHOOK_TIMEOUT_MS`: tempo máximo de espera de uma notificação;
- `FEE_PERCENT_BPS`: taxa percentual cobrada;
- `FEE_FIXED_CENTS`: taxa fixa em centavos.

Exemplo:

```env
PORT=3000
PRODUCER_PORT=4000
DB_PATH=./data/amplopay.db
```

## Observações importantes

- O provedor, o banco de dados e o receptor de notificações são simulados.
- Os valores de pagamento são informados em centavos.
- A situação `UNKNOWN` significa que o resultado ainda não pôde ser confirmado.
- O projeto não processa cartões, Pix ou transferências reais.
- O projeto não substitui uma integração com um provedor de pagamentos verdadeiro.
