# Bloqueios de promoção (a fila de execução foi retirada)

> **Status:** a fila histórica de execução que estava neste arquivo foi retirada; o planejamento é gerido fora deste repositório. O caminho foi mantido para as citações existentes. Este arquivo **não** é autorização de implementação, merge, deploy, Beta ou freeze. Os bloqueios abaixo vêm da proposta operacional do CTO de 2026-10-17 e são mantidos com o mesmo peso que tinham.
>
> **Autoridade:** `docs/BACKLOG.md`, ADRs e Issues canônicas continuam governando o escopo técnico; `docs/ROADMAP.md` descreve maturidade, elegibilidade e gates públicos. Nenhum gate foi promovido nem encerrado pela retirada da fila.

## Bloqueios de promoção

- **Não** fechar Issues por mera documentação.
- **Não** iniciar expansões apenas porque há checks verdes: a conclusão do Master Backlog e os gates de Beta são decisões distintas.
- **Não** converter pesquisa, handoff ou radar em implementação sem decisão registrada.
- **Não** promover adapter/rail/SDK a `supported` por existir nome, interface, mock ou pacote vazio. WalletAdapter ≠ SettlementProvider.
- **Não** usar números de escala projetados como evidência de throughput.
- **Não** inferir `settled` de ruling, `verified` de payment sent, `FAILED` de UNKNOWN, nem autoridade de recomendação de agente.
- **Não** reordenar `docs/BACKLOG.md` itens 22–25.
- Playground ou sandbox não deve simular um protocolo alternativo; mocks isolados não provam produção.
- Exigir evidência reproduzível de conformance, segurança, falha/recovery e realidade de integração conforme o risco.
- **Não** promover novas frentes nem abrir Beta Readiness (#165, #105) antes do Master Backlog encerrado com evidência, sem pendência econômica ou de segurança bloqueante.
- O corpus de incidentes (#420) antecede o Red Team (#77); #77 é horizonte, não autorização imediata.
- Agente não adquire autoridade por acessar ferramenta.
- DePix Terminal é Sails Market, não Core.
- Reconsultar `main`, Issues e gates no momento da execução.
- Implementações em Rust/Go não são traduções automaticamente equivalentes.
- Não alegar prontidão para 1M MAU sem prova.
- Sandbox e test harness exigem isolamento de valor econômico e semântica real do protocolo.
- Sails Market ≠ componente reutilizável.
- Método do corpus de incidentes: precedente externo → condição Sails → invariante → teste falsificável; só depois, casos adversariais.
- Antes de iniciar qualquer frente: conferir gate de entrada, autoridade responsável, contratos semânticos e evidência. Não abrir pacote vazio nem anunciar suporte sem testes.
- Kits de carteira e novos rails (#86, #152): só com contratos do Core estáveis e regras de conformance, ciclo de vida e revalidação definidas. A primeira integração demonstra falha, recovery e limites de autoridade.
- Interfaces e SDKs em outras plataformas (#75, #152): só com a superfície canônica de API/SDK e o contrato de conformance definidos.
- Taproot threshold, mercados adjacentes e automação de agentes (#121, #438, #155, #231): só com decisão específica de arquitetura ou produto, risco delimitado e threat model.
- Atualização do QVAC e pesquisa de routing (#84, #124): só com gatilho upstream, evidência ou autorização explícita do CTO.
- Red Team (#77): só depois da validação de realidade (#165) suficientemente demonstrada e da trilha de produção materialmente completa. Beta Readiness é gate de evidência, não homologação presumida.
