# Proposta: Linear como ferramenta de acompanhamento do trabalho, com PRD por funcionalidade

> **Status: PROPOSTA, aguardando decisão do dono do repositório (`alan-schramm`).** Este documento não muda nenhuma regra até ser aprovado. Enquanto isso, o GitHub Project #3 e `docs/GITHUB_PROJECT.md` continuam valendo sem alteração.
>
> Data: 2026-12-05. Base: `main@a2d078f1`.

## 1. O que se propõe

Duas mudanças ligadas:

1. **PRD por funcionalidade.** Cada funcionalidade de produto ganha um documento curto em `docs/product/prd/`, que agrupa os requisitos `UX-NNN` do registro, descreve a jornada, define o que fica de fora e lista as decisões em aberto. O dono aprova o PRD no PR dele, por escrito. Só depois a funcionalidade vira trabalho. Template: [`docs/product/prd/PRD_TEMPLATE.md`](../product/prd/PRD_TEMPLATE.md).
2. **Linear no lugar do GitHub Project #3** para acompanhar o trabalho do dia a dia: o que está em andamento, com quem e em qual ordem.

O que **não** muda:

- O repositório continua sendo a fonte da verdade duradoura: PRD, RFC, ADR, registro `UX-NNN`, invariantes e evidências. A regra de `ENGINEERING_GOVERNANCE.md` §2 continua: "a verdade canônica nunca vive só num card".
- Código, PRs, CI, proteção da `main` e a política de merge (`MERGE_AUTONOMY_POLICY.md`) continuam no GitHub, sem alteração.
- RFC e ADR continuam obrigatórios onde `GOVERNANCE.md` §3 exige.

## 2. Por que

- **O fluxo de produto até o código não tem um documento intermediário.** O registro `UX-NNN` lista requisitos soltos, e as aprovações estão espalhadas em despachos. Falta um lugar que diga "esta funcionalidade, este escopo, estas decisões, aprovado".
- **O GitHub Project #3 tem limites que a própria documentação registra** (`GITHUB_PROJECT.md` §1.8 e §1.9): agrupamento e automações não são configuráveis pela API, e as automações previstas dependem de configuração manual na interface.
- **O Linear oferece ciclos, projetos com marcos, dependências nativas e integração com o GitHub** (o PR se vincula à issue e move o status sozinho). Também tem um conector oficial (MCP), o que permite que agentes leiam e atualizem o trabalho com as mesmas permissões de um usuário.

## 3. Fluxo completo

```
PRD (rascunho, no repo) → PR do PRD → dono responde às decisões e aprova
  → RFC/ADR, se a funcionalidade tocar semântica de protocolo (GOVERNANCE.md §3)
  → Project no Linear (um por PRD) → issues = fatias verticais demonstráveis
  → branch com o ID do Linear → PR no GitHub → CI → merge pela política vigente
  → Validation → homologação → Done e `[x]` no UX-NNN → PRD "Entregue"
```

## 4. Decisões pedidas ao dono

Cada item traz a recomendação. Basta responder no PR com o número e "sim", "não" ou a alternativa.

**D1. Adotar o Linear no lugar do GitHub Project #3?**
Recomendação: **sim, substituindo o Project #3**. Rodar os dois em paralelo cria duas fontes de status que divergem. O Project #3 fica congelado em modo leitura e **não é apagado**, para preservar o histórico e permitir voltar atrás (§8).

**D2. O que acontece com as GitHub Issues?** O repositório é **público**, e `GOVERNANCE.md` §6C restringe o que pode ser publicado.
- Opção A (recomendada): **o GitHub Issues continua como porta de entrada pública** (bugs e contribuições externas, pelos templates atuais). O trabalho interno passa a nascer só no Linear, que é privado. As issues abertas que estão em execução são importadas para o Linear. As referências `#NNN` nos documentos continuam válidas como histórico.
- Opção B: sincronização bidirecional de todas as issues entre Linear e GitHub. Preserva os números `#NNN`, mas **publica no GitHub tudo o que for criado no Linear**, inclusive rascunhos de planejamento. Não recomendada pela regra §6C.

**D3. Quem é dono do workspace do Linear?**
Hoje o workspace foi criado por Renan Campos, com o nome "Renan Campos" e o time `REN` (endereço `linear.app/sails-protocol`). Recomendação:
- renomear o workspace para "Sails Protocol" e o time para uma chave do projeto, como `SAI`;
- tornar `alan-schramm` **admin e dono** do workspace, já que ele é o dono do repositório.

**D4. O que acontece quando um PR é mergeado?**
O Linear move o status pelo time inteiro e não consegue diferenciar por label. A automação prevista em `GITHUB_PROJECT.md` §1.9 diferenciava: tiers 1 e 2 iam para Done, e tiers 3 e 4 iam para Validation. Recomendação: **todo merge vai para Validation**, e uma pessoa move para Done. Isso respeita a regra "PR mergeado ≠ propriedade validada". O custo é um clique a mais nas mudanças reversíveis.

**D5. Adotar o PRD como etapa obrigatória?**
Recomendação: **obrigatório para funcionalidade nova de produto ou UI que agrupe dois ou mais `UX-NNN` ou que tenha decisão em aberto**. Não é necessário para bug, ajuste reversível isolado ou trabalho só de infraestrutura. O PRD deve ter no máximo três páginas: se passar disso, a funcionalidade deve ser dividida.

**D6. Quem aprova o PRD?**
Recomendação: o dono do repositório, por comentário escrito no PR do PRD, citando o SHA. Quando o autor do PRD for o próprio dono, a aprovação é o merge do PR, com as decisões registradas no próprio documento.

## 5. Como o Project #3 vira Linear

O Linear **não tem campos personalizados**. O que hoje é campo no Project #3 vira um recurso nativo do Linear ou um **grupo de labels exclusivo** (só um valor por issue).

| GitHub Project #3 (`GITHUB_PROJECT.md` §1) | Linear |
|---|---|
| Status: Backlog, Ready, In Progress, Validation, Blocked, Done | Status do time com os mesmos nomes, mais Canceled e Duplicate, que são nativos |
| Workstream (14 valores) | Grupo de labels `Workstream`, com os mesmos 14 valores |
| Priority P0 a P3 | Prioridade nativa: Urgent = P0, High = P1, Medium = P2, Low = P3 |
| Evidence Status (4 valores) | Grupo de labels `Evidence`, **nunca automatizado**, mantendo a regra de §1.4 |
| Risk / Consequence (4 tiers) | Grupo de labels `Tier` |
| Mission / Milestone | Project do Linear (uma missão ou um PRD), com marcos |
| Dependências (vínculos nativos) | Relações nativas "blocks / blocked by" |
| Assignees | Responsável nativo |
| Labels de tipo e risco (`GITHUB_PROJECT.md` §7) | Labels com os mesmos nomes: `architecture`, `research`, `technical-debt`, `protocol-sensitive`, `security-sensitive`, `stop-gate`, `product-ux` |
| 8 views (§1.8) | Views salvas com os mesmos filtros |

**Desvio a registrar:** `GITHUB_PROJECT.md` §7 diz que dado que muda com o tempo (Evidence Status) deve ser campo, não label. No Linear não há campo personalizado, então ele vira um grupo de labels exclusivo. A garantia de que não se acumulam valores conflitantes vem do grupo, que permite um só valor por issue.

**Template de issue no Linear:** reproduz `.github/ISSUE_TEMPLATE/implementation.md`, com as seções Problema, Propriedade desejada, Escopo (dentro e fora), Referências canônicas, Tier, Critério de aceite (fatia vertical) e Evidência exigida, mais um campo "PRD / UX-NNN".

**Integração com o GitHub:**
- o nome da branch leva o ID da issue (ex.: `sai-123-metodos-pagamento`), e o PR se vincula sozinho;
- PR aberto move para In Progress, e PR mergeado move para Validation (D4).

## 6. Documentos a atualizar depois da aprovação

O Project #3 é citado em 23 arquivos. A maior parte é histórica e **não deve ser reescrita**. Só os documentos que dizem "onde ver o trabalho atual" precisam mudar:

| Arquivo | Mudança |
|---|---|
| `docs/GITHUB_PROJECT.md` | Status "histórico até 2026-12-xx", com ponteiro para o novo documento do Linear. As seções 7 e 8 (labels e proteção de branch) continuam válidas. |
| `docs/LINEAR_WORKSPACE.md` (novo) | Configuração aplicada e verificada, no mesmo padrão de `GITHUB_PROJECT.md` §1. |
| `docs/ENGINEERING_GOVERNANCE.md` §2 | "Linear explains the work" no lugar de "GitHub Project explains the work". |
| `docs/engineering/AI_SESSION_ONBOARDING.md` §3 e `AGENTS.md` item 5 | Consultar o Linear como estado vivo do trabalho. |
| `CONTRIBUTING.md` (linhas 236 a 239) e `docs/00-INDEX.md` (linhas 89 e 173) | Ponteiros. |
| `docs/product/PRODUCT_REQUIREMENTS_REGISTRY.md` (linha 13) | "campos do Project #3" passa a ser "status e labels do Linear". |

## 7. Plano de migração

1. **Aprovação** deste documento (D1 a D6) no PR.
2. **Workspace:** renomear, dar admin ao dono, criar o time, os status, os grupos de labels, o template de issue e as views (§5). Ativar a integração com o GitHub só para `sails-protocol/Sails-Protocol`.
3. **Inventário do Project #3:** listar os itens abertos com status e campos. *Limitação desta proposta:* o token do GitHub usado aqui não tem o escopo `read:project`, então os itens do Project #3 ainda não foram contados. Há 81 issues abertas no repositório.
4. **Importação:** trazer para o Linear só o que está em execução ou pronto (Ready e In Progress), preservando o link para a issue original. O backlog antigo é triado antes de entrar.
5. **Congelamento:** o Project #3 fica em modo leitura, com uma nota no README dele apontando para o Linear.
6. **Documentos:** um PR com as mudanças de §6.
7. **Primeiro PRD** no fluxo novo, como teste real do processo.

**Acesso dos agentes:** cada sessão de agente (Principal, Gatekeeper, CTO, EPM) que precise ler o estado do trabalho precisa do conector do Linear configurado no ambiente dela. Ter acesso não dá autoridade: a regra de `ENGINEERING_GOVERNANCE.md` §7 vale igual no Linear.

**Plano gratuito:** o plano gratuito do Linear tem limite de issues ativas. É preciso confirmar o limite na página de preços antes da importação e decidir sobre o plano pago, se for o caso.

## 8. Como voltar atrás

Se em 30 dias o Linear não estiver funcionando melhor que o Project #3, ou se o dono decidir voltar, o Project #3 é reativado (ele não foi apagado). As issues criadas no Linear nesse período são exportadas para GitHub Issues, e os documentos de §6 são revertidos.

## 9. Fora do escopo desta proposta

- Nenhuma mudança em proteção de branch, CI, política de merge, invariantes ou RFCs.
- Nenhuma mudança em quem autoriza merge.
- Nenhuma decisão sobre conteúdo de produto: o primeiro PRD vem num PR separado.
