# Especificação Consolidada — Gateway de Pagamentos

## Etapa 1 — Cobrança

A etapa de cobrança representa o início do fluxo de pagamento, quando o produtor solicita a criação de uma transação (`POST /charges`) e pode consultá-la (`GET /charges/{id}`). O gateway valida os dados, aplica controle de idempotência para evitar duplicidades, gera um identificador único, define o estado inicial como pendente (`PENDING`) e devolve a instrução de pagamento (como o código Pix).

**1. Quais informações mínimas uma cobrança precisa ter, e por que guardar o valor como inteiro em centavos?**
Uma cobrança precisa conter: identificador único (`id`), valor em centavos (`amount_cents`), moeda, método de pagamento (`pix` ou `card`), instrução de pagamento (como `pix_code`), dados básicos do comprador (nome, e-mail e documento), status no gateway e no provedor (`provider_ref` / `provider_status`), `Idempotency-Key` e timestamps (`created_at` e `updated_at`). Os valores monetários são armazenados como inteiros em centavos para evitar imprecisões de ponto flutuante (casas decimais) em somas, subtrações, reservas e cálculos de taxas.

**2. Quais estados a cobrança pode ter? Quais transições são permitidas e quais nunca podem acontecer?**
Os estados possíveis são: Pendente (`PENDING`), Pago (`PAID`), Recusado (`DECLINED`), Falhou (`FAILED`), Expirado (`EXPIRED`) e Desconhecido (`UNKNOWN`).

* **Transições permitidas:** De `PENDING` para `PAID`, `DECLINED`, `FAILED`, `EXPIRED` ou `UNKNOWN`; e de `UNKNOWN` para `PAID`, `DECLINED`, `FAILED` ou `EXPIRED` após confirmação confiável do provedor ou conciliação.
* **Transições proibidas:** Nunca é permitido retornar de um estado final para `PENDING`, alterar uma cobrança já confirmada como `PAID` para outro estado, liquidar duas vezes o mesmo pagamento ou tratar timeout diretamente como `FAILED`/`DECLINED`.

**3. O que acontece se o mesmo pedido de cobrança for enviado duas vezes?**
O gateway utiliza a `Idempotency-Key` combinada ao hash dos dados da requisição (`request_hash`). Se a mesma chave for enviada com os mesmos dados, o sistema não cria uma nova cobrança nem duplica saldo, retornando a resposta original salva. Se a chave for reutilizada com dados diferentes, retorna erro `HTTP 409 Conflict`. Caso o pedido seja enviado sem `Idempotency-Key`, cada requisição válida gera uma nova cobrança.

---

## Etapa 2 — Pagamento e Provedor

Nesta etapa ocorre a comunicação com o provedor financeiro (banco ou adquirente) para processar o pagamento. O gateway precisa lidar com fluxos síncronos e assíncronos, atrasos na rede, recusas e falhas de comunicação sem comprometer a consistência financeira.

**4. Qual é a diferença entre Pix e cartão no fluxo de pagamento?**

* **Pix:** A cobrança nasce como `PENDING` com um código Pix e aguarda a confirmação assíncrona do banco/provedor. Quando pago, o saldo do produtor é liberado imediatamente.
* **Cartão:** O provedor solicita autorização ao emissor, podendo aprovar ou recusar na hora (ou de forma simulada posterior). A aprovação no cartão não significa que o dinheiro já está disponível para saque, entrando inicialmente como saldo a liberar.

**5. Se o provedor não responder dentro do limite de tempo, qual é o estado da cobrança e por que não marcá-la como "falhou"?**
A cobrança assume o estado `UNKNOWN` (desconhecido). Um timeout indica apenas ausência de resposta no tempo esperado, e não uma recusa confirmada — o provedor pode ter processado o pagamento do outro lado. Marcar como `FAILED` geraria divergência financeira e risco de não creditar um pagamento aprovado; por isso, o gateway deve consultar o provedor usando a chave de idempotência para confirmar o desfecho real.

**6. Como evitar processar duas vezes o mesmo aviso do provedor?**
O sistema registra cada evento recebido pelo seu identificador único (`event_id`) em uma tabela de controle (`processed_provider_events`), verifica se a cobrança já está no estado final (`PAID`) e executa a atualização de status e os lançamentos financeiros dentro de uma mesma transação atômica (`db.transaction`). Assim, mensagens repetidas do provedor são ignoradas sem gerar movimentação duplicada.

---

## Etapa 3 — Webhooks (Aviso ao Produtor)

Após a confirmação do pagamento, o gateway notifica o sistema do produtor via requisições HTTP `POST` (webhooks). Para garantir confiabilidade e segurança nesse envio, o sistema utiliza assinaturas criptográficas, retentativas automáticas com espera crescente e logs de auditoria.

**7. Quais informações vão no evento, e como o produtor sabe que ele veio do gateway e não de um impostor?**
O corpo do evento leva dados essenciais como `event_id`, tipo do evento (`event_type`), `charge_id`, `status`, valor em centavos, método e timestamp, acompanhados dos cabeçalhos `X-Event-Id` e `X-Signature`. A autenticidade é garantida por uma assinatura `HMAC-SHA256` gerada com um segredo compartilhado entre gateway e produtor: o receptor recalcula o HMAC sobre o payload e rejeita a requisição com `HTTP 401` se a assinatura estiver ausente ou inválida.

**8. Quantas tentativas de envio serão feitas, com que intervalo, e o que fazer quando as tentativas acabam?**
O gateway realiza até 3 tentativas de entrega com intervalos crescentes (backoff exponencial, como `0s, 0,8s, 1,6s` ou `2s, 4s, 8s`) e um tempo limite por requisição. Se todas falharem sem resposta de sucesso (`2xx`), o envio é encerrado e marcado como esgotado/falho (`FAILED` / `exhausted`) nos logs para investigação e reenvio manual posterior, sem alterar o estado financeiro já confirmado do pagamento.

**9. Como evitar processar o mesmo evento duas vezes? E o que muda se o produtor responder 301, 500 ou muito devagar?**
O receptor armazena os `event_id` já recebidos e, em caso de reenvio duplicado, responde `HTTP 200 OK` sem reaplicar os efeitos da notificação. Quanto às respostas do produtor:

* **Erro 500:** É tratado como falha temporária e entra na fila de retentativas.
* **Resposta muito devagar:** Estoura o timeout configurado no cliente HTTP do gateway, abortando a conexão e agendando nova tentativa.
* **Redirecionamento 301:** O gateway não segue redirecionamentos automaticamente por segurança (`redirect: 'manual'`), tratando como falha de entrega até que o produtor configure corretamente a URL final em HTTPS.

---

## Etapa 4 — Saldo, Taxas e Conciliação

Esta etapa trata da contabilidade interna do gateway (ledger), do cálculo das taxas aplicadas sobre as vendas, das regras de disponibilidade do dinheiro e da verificação contínua para garantir que os registros do gateway e do provedor estejam sincronizados.

**10. Por que guardar lançamentos em vez de atualizar apenas o saldo?**
Manter um livro-razão (ledger) com lançamentos imutáveis de créditos, débitos, taxas e reservas — sem nunca apagar registros anteriores — garante rastreabilidade, auditoria completa e precisão contábil. O saldo atual é sempre derivado da soma desses lançamentos, permitindo reconstruir o histórico e identificar a origem de qualquer centavo.

**11. Dê um exemplo numérico de taxa e valor líquido de uma venda, e diga quando esse dinheiro fica disponível.**
A taxa é composta por um percentual sobre a venda mais um valor fixo. Considerando uma taxa de **3,99% + R$ 0,39** em uma venda de **R$ 100,00 (10.000 centavos)**:

* **Taxa percentual:** R$ 3,99 (399 centavos)
* **Tarifa fixa:** R$ 0,39 (39 centavos)
* **Taxa total:** R$ 4,38 (438 centavos)
* **Valor líquido do produtor:** R$ 95,62 (9.562 centavos)

Quanto à disponibilidade, vendas via **Pix** entram diretamente como saldo disponível (`AVAILABLE`), enquanto vendas no **cartão** entram inicialmente como saldo pendente/a liberar (`PENDING`) e só passam para disponível após o prazo de liquidação configurado.

**12. Como descobrir que gateway e provedor discordam (por exemplo, "pago no provedor, pendente aqui")?**
Por meio da rotina de conciliação (`GET /reconciliation`), que cruza os registros locais do gateway (`status`) com os dados informados pelo provedor (`provider_status`). Quando há divergência de status, valores ou transações ausentes em um dos lados, o sistema sinaliza a inconsistência para que o estado seja corrigido de forma controlada e auditada.

---

## Etapa 5 — Saque

A etapa de saque permite que o produtor transfira seu saldo disponível para uma conta externa (`POST /withdrawals`). Como envolve saída definitiva de recursos, exige bloqueio prévio de saldo, idempotência rigorosa e tratamento seguro para falhas de comunicação com o provedor.

**13. O que acontece com o saldo do produtor desde o pedido até a conclusão, em cada desfecho (sucesso, recusa, desconhecido)?**
No momento da solicitação, o valor do saque é imediatamente reservado no ledger, saindo do saldo disponível para evitar duplo gasto:

* **Sucesso (`COMPLETED`):** A reserva é efetivada e o débito se torna definitivo.
* **Recusa (`REFUSED`):** A reserva é estornada e o valor retorna integralmente ao saldo disponível.
* **Desconhecido (`UNKNOWN`):** A reserva permanece bloqueada até que uma consulta posterior ao provedor confirme o desfecho real.

**14. Quando o provedor não responde, qual é o estado do saque e por que não devolver o saldo na hora?**
O saque fica no estado `UNKNOWN` (indefinido) com o saldo mantido em reserva. O valor não pode ser devolvido imediatamente porque o timeout não garante que a transferência falhou — o provedor pode ter concluído o pagamento sem retornar a resposta a tempo. Liberar o saldo antes da confirmação permitiria que o produtor solicitasse um novo saque, gerando pagamento duplicado e prejuízo financeiro.

**15. Como evitar pagar duas vezes o mesmo saque, e como o suporte descobre o desfecho real?**
A duplicidade é evitada exigindo `Idempotency-Key` no pedido (retornando a operação existente se os dados forem iguais ou rejeitando com conflito se divergirem) e executando a checagem de saldo e a reserva dentro de uma transação atômica. Para descobrir o desfecho de um saque em `UNKNOWN`, o suporte consulta diretamente o provedor utilizando a chave de idempotência da transação e cruza o retorno com os logs do ledger para confirmar a baixa ou estornar a reserva.

---

## Etapa Bônus — Estorno e Disputa (Chargeback)

Esta etapa cobre as reversões financeiras de cobranças já pagas (`PAID`), garantindo que devoluções solicitadas pelo produtor ou contestações abertas pelo comprador sejam refletidas corretamente no saldo e na conciliação.

**16. Como funcionam as regras de elegibilidade, contabilidade e resiliência em estornos e chargebacks?**

* **Elegibilidade e estados:** O estorno (`refund`, total ou parcial) aplica-se a cobranças pagas mediante validação de saldo para cobrir a devolução; já o `chargeback` representa uma contestação junto à bandeira/provedor e percorre um ciclo próprio de disputa (aberto, ganho ou perdido).
* **Contabilidade no ledger:** Nenhum lançamento original é apagado; registraram-se novos lançamentos em centavos inteiros dentro de transação atômica para refletir a saída ou retenção cautelar do valor e o tratamento das taxas.
* **Resiliência e conciliação:** Utiliza `Idempotency-Key` nas solicitações de estorno, deduplicação por `event_id` nos avisos de disputa do provedor e sinalização na conciliação caso o provedor indique `refunded` ou `chargebacked` enquanto o gateway ainda constar como `paid`.