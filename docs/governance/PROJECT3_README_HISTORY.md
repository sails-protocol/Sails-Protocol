# Project #3 README: registro histórico preservado

> **Status:** preservação documental (docs-only). Não é fonte de verdade operacional, não altera decisões, ADRs, critérios nem contadores. Formal Day 0 **3/54**; CC12–CC17 **0/6**.

**Origem:** campo `readme` do GitHub Project #3 (privado), lido em 2026-11-11 com base na `main` `2c2a9e02`. **Motivo:** o campo `readme` tem limite de 65.536 caracteres e chegou a 65.523. O CTO 24 autorizou aliviar o limite preservando integralmente o parágrafo histórico em registro versionado, com link estável no README ([#105, comentário 6809412018](https://github.com/sails-protocol/Sails-Protocol/issues/105#issuecomment-6809412018)). **Procedimento:** o parágrafo foi copiado literalmente, sem edição, antes de ser substituído no README por um resumo com link para este arquivo. **A partir desta versão**, o texto literal fica só na versão anterior deste arquivo, no histórico do Git; aqui ficam as provas e as condições técnicas.

## Verificação de integridade

| Trecho | Caracteres | SHA-256 (UTF-8, sem quebra de linha final) |
|---|---|---|
| Parágrafo "Decisões vigentes (CTO, 2026-11-04 a 06)" | 2263 | `d32efee7ad4e25ab973ab3169cf06ab3663f95dc80c0c57601b279410e8c7207` |
| Nota datada adjacente (errata EPM de 2026-11-11) | 530 | `f0ea1970e3de44ddc167bb0620f4b406558de3a546a3c250756532719b956161` |
| README completo antes da substituição | 65523 | `1393988830dc481d487538d73ec730cae1fe64becc32a0855e3052293ca8f10a` |

O texto integral dos dois trechos não é repetido aqui. Ele está na [versão anterior deste arquivo](https://github.com/sails-protocol/Sails-Protocol/blob/c3a22f3c0559d1f64492d4549f728242815b029b/docs/governance/PROJECT3_README_HISTORY.md), no commit `c3a22f3c0559d1f64492d4549f728242815b029b`. Em um clone: `git show 98e5993ca2b0ff7d6cb5941d3409537397ad2f36`. Para conferir: o texto entre as cercas dessa versão, sem as linhas de cerca, deve produzir o SHA-256 da tabela.

## 1. Provas e condições técnicas do período (2026-11-04 a 06)

Fotografia histórica, não estado atual. Mergeado não é homologado.

| Assunto | Situação registrada no período | Prova |
|---|---|---|
| E1 multioperador, v0.5 | NO-GO para congelamento; E1-B1 a B4 pendentes; sem código | [registro](https://github.com/sails-protocol/Sails-Protocol/issues/105#issuecomment-6637636550) |
| [#580](https://github.com/sails-protocol/Sails-Protocol/pull/580), ADR-003 | Draft; GO condicionado do GK só às duas correções documentais; sem GO de merge | [#580](https://github.com/sails-protocol/Sails-Protocol/pull/580) |
| [#581](https://github.com/sails-protocol/Sails-Protocol/pull/581), teste de `eventProjectionClaims` | Draft; parecer limitado ao fixture; não fecha o #341 | [registro](https://github.com/sails-protocol/Sails-Protocol/issues/105#issuecomment-6637578605) |
| #341, [#582](https://github.com/sails-protocol/Sails-Protocol/pull/582) e [#583](https://github.com/sails-protocol/Sails-Protocol/pull/583) | Mergeadas, só testes; `main` `9c2d3f7b` verde; GK final: GO condicionado | [parecer](https://github.com/sails-protocol/Sails-Protocol/issues/341#issuecomment-6648386051) |
| [#584](https://github.com/sails-protocol/Sails-Protocol/pull/584) | Draft, merge NO-GO; GK NO-GO em `599202b8`. O `build` de `0c1247e4` falhou na tentativa 1 (`eventProjectionClaims`) e passou na reexecução, o que não prova inocência | decisões do CTO [D1 a D4](https://github.com/sails-protocol/Sails-Protocol/issues/341#issuecomment-6648677613), [D5/D6](https://github.com/sails-protocol/Sails-Protocol/pull/584#issuecomment-6663224562) |
| B″ | NO-GO pré-implementação: faltava a especificação C1 a C5. Tier 3 em NO-GO até auditoria do GK e autorização do CTO | [parecer](https://github.com/sails-protocol/Sails-Protocol/issues/341#issuecomment-6675288389), [CTO 23](https://github.com/sails-protocol/Sails-Protocol/issues/341#issuecomment-6674164743) |
| D7/C3.2, [#585](https://github.com/sails-protocol/Sails-Protocol/pull/585) | O GK confirmou o defeito WDK como crítico para fundos. A #585 (Draft, `7bd64f0a`) era a correção, em auditoria do GK, não homologada, com `build` vermelho no head | [registro](https://github.com/sails-protocol/Sails-Protocol/issues/341#issuecomment-6685234381) |

No período, a #341 estava aberta, e Day 0 e deploy estavam em NO-GO.

## 2. Nota datada adjacente (2026-11-11)

"Draft" para a #581 e a #585 é o status histórico do período. As duas foram mergeadas em 2026-11-09 (`b2ca015b` e `c371ffb8`). A nota foi autorizada pelo CTO em [#105](https://github.com/sails-protocol/Sails-Protocol/issues/105#issuecomment-6799538974).

## 3. Leitura

As decisões e as provas públicas estão na [Issue #105](https://github.com/sails-protocol/Sails-Protocol/issues/105) e nas issues e PRs citadas.
