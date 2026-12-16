# AmploPay Payment Gateway — simulador local

Gateway de pagamentos **fictício e local**, com checkout, painel do produtor, provedor falso, webhooks assinados, saldo/ledger, saque, suporte, **estorno total + chargeback**. Nenhum pagamento real é processado.

**Suba com até três comandos** (não precisa `.env`; rode dentro da pasta `Gateway grupo`):

```bash
npm install
npm start
```

Abra `http://localhost:3000`. Checkout também em `/`; Vendedor `/producer.html`; Provedor falso `/provider.html`; Suporte `/support.html`. Receptor local `http://localhost:4000`. SQLite em `./data/amplopay.db`; tudo fictício.

Testes: `npm test`. Documentação: `LEIAME.md`, `ESPECIFICACAO.md`, `casos/caso-a.md`, `casos/caso-b.md`, `casos/caso-c.md`, `casos/caso-d.md`. Nenhum comando git.
