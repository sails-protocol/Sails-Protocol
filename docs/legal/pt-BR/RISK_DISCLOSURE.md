# Divulgação de Riscos — Interfaces operadas pelo Sails

**Candidato à revisão v0.7 — não vigente.** Aplica-se somente aos serviços efetivamente oferecidos pelo operador identificado. Complementa, sem substituir, os Termos de Uso, a Política de Privacidade ou as proteções legais obrigatórias.

## Antes de negociar
Confira ativo, rede, valor, destino, instruções de pagamento, taxas, modelo de liquidação, assinaturas exigidas e procedimento de disputa. Não prossiga se a interface não puder estabelecer esses fatos. Nunca envie fundos reais a um ambiente de teste.

## Riscos materiais
- **Contraparte e pagamento:** fraudes, falsidade de identidade, atrasos, evidências falsificadas, reversões e chargebacks podem causar perdas. Atestações ou indicadores de reputação não garantem uma contraparte nem comprovam todos os pagamentos.
- **Chaves e recuperação:** perda ou comprometimento de credenciais pode impedir a recuperação ou permitir ações não autorizadas. Nunca compartilhe chaves privadas ou frases de recuperação com o suporte. A recuperação depende da carteira e do modelo de liquidação efetivos.
- **Escrow e arbitragem:** os requisitos de assinatura e detentores de chaves variam por provedor. Uma decisão é distinta da liquidação confirmada. Disputas, assinaturas ausentes ou participantes indisponíveis podem atrasar ou impedir a liquidação. Não há garantia de reembolso ou prazo.
- **Rede e software:** congestionamento, taxas, reorganizações da blockchain, destinos incorretos, defeitos e falhas de infraestrutura podem atrasar ou impedir transações. Transferências podem ser irreversíveis.
- **Ativo e liquidez:** volatilidade, perda de paridade de stablecoins, restrições do emissor e liquidez insuficiente podem causar perdas ou impedir a execução.
- **Privacidade:** registros públicos de blockchain e identificadores pseudônimos podem ser correlacionados; metadados e evidências de disputas podem expor informações pessoais. Nem todos os tipos de mensagem são necessariamente criptografados. Consulte a Política de Privacidade para informações específicas da implantação.
- **Legislação e serviços externos:** restrições, termos de provedores, requisitos de verificação e leis variam conforme a jurisdição. Código aberto e denominações técnicas de não custódia não estabelecem isenção regulatória.

## Entendendo a incerteza da liquidação

```mermaid
flowchart TD
    A["Compromisso da negociação"] --> B["Verificação do financiamento"]
    B --> C["Pagamento e evidências"]
    C --> D{"Disputa?"}
    D -->|"Não"| E["Autorização de liquidação exigida"]
    D -->|"Sim"| F["Decisão da disputa"]
    F --> E
    E --> G{"Liquidação confirmada?"}
    G -->|"Sim"| H["Resultado confirmado"]
    G -->|"Não ou desconhecido"| I["Pendente / recuperação / não resolvido"]
    I -. "Reconciliar evidências antes de nova ação" .-> G
```

**Alternativa textual:** Primeiro, as partes assumem o compromisso da negociação, verificam o financiamento e prosseguem com o pagamento e as evidências. Se surgir uma disputa, obtenha a decisão aplicável; caso contrário, prossiga para a autorização de liquidação exigida. Em ambos os casos, verifique se a liquidação foi confirmada. Se confirmada, o resultado está confirmado. Se não estiver confirmada ou for desconhecida, o resultado permanece pendente, em recuperação ou sem resolução; reconcilie as evidências disponíveis antes de agir novamente.

Diagrama conceitual ilustrativo, não a máquina de estados normativa nem uma promessa de que todos os métodos suportam todos os caminhos. Não deduza transferência confirmada de uma decisão registrada ou submissão pendente.

## Seus direitos e assistência
Se uma negociação estiver sem resolução, siga as instruções aplicáveis de disputa e recuperação e preserve evidências relevantes. Não repita uma transferência apenas porque seu estado é incerto. Utilize o canal de suporte verificado do operador para reclamações. Esta divulgação não elimina direitos legais nem exclui responsabilidades que legalmente não possam ser excluídas.

Contato do operador e data de vigência: [confirmação pendente].
