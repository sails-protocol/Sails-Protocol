/**
 * DEV only: example data for the Sails Console preview (/dev/console, #885). Nothing here is read from a server.
 * Each screen carries `has` (what the backend already serves) and `missing` (code to be written, with its owner),
 * which is what the EPM distributes. Developer text in pt-BR, like the other dev pages.
 */
export type Tone = 'ok' | 'wait' | 'info' | 'bad'
export type Cell = string | { tone: Tone; text: string }

export type Block =
  | { kind: 'stats'; items: [label: string, value: string][] }
  | { kind: 'steps'; title: string; steps: string[]; current: number; note?: string; actions?: string[] }
  | { kind: 'table'; title: string; head: string[]; rows: Cell[][] }
  | { kind: 'statement'; title: string; entries: Entry[]; note: string }
  | { kind: 'facts'; title: string; items: [label: string, value: Cell][]; note?: string; actions?: string[] }

/** The four states of a payout, in order (CTO): a receber, programado, enviado, confirmado. */
export const STAGES = ['A receber', 'Programado', 'Enviado', 'Confirmado'] as const
export type Stage = 0 | 1 | 2 | 3

/** One line of a statement; `date` is YYYY-MM-DD. No `txid` until a transaction was actually sent. `network` picks the explorer. */
export interface Entry {
  id: string; date: string; type: string; amount: string; asset: string; network: string
  status: Cell; stage: Stage; txid?: string; todo?: string
  /** What earned it, the payment batch and the batch's total; `amount` is only this participant's share. */
  origin?: string; batch?: string; batchTotal?: string
}

export interface Screen { id: string; label: string; blocks: Block[]; has: string; missing: string[] }
export interface Role { id: string; label: string; lead: string; issue: string; screens: Screen[] }

// Obviously made-up hashes: the explorer will not find them.
const TXID_13 = 'e13'.padEnd(64, '0')
const TXID_12 = 'e12'.padEnd(64, '0')
const TXID_11 = 'e11'.padEnd(64, '0')
const STATEMENT_NOTE = 'O link mostra a transação no explorador; “Confirmado” vem da conciliação do Sails com a rede. Os TXIDs daqui são exemplos e o explorador não vai encontrá-los.'
const ADDRESS = 'bc1q…exemplo7k2m'
const tone = (t: Tone, text: string): Cell => ({ tone: t, text })

/** One receivables screen for every paid role: one module in the product too. */
const receivables = (note?: string): Screen => ({
  id: 'receivables',
  label: 'Recebimentos',
  blocks: [
    { kind: 'stats', items: [['A receber', '0,00041000 BTC'], ['Enviado', '0,00120000 BTC'], ['Confirmado', '0,00830000 BTC']] },
    {
      kind: 'statement', title: 'Extrato', note: STATEMENT_NOTE,
      entries: [
        { id: 'REP-0015', stage: 0, origin: 'Negociação T-0231', date: '2026-12-05', type: 'Lançamento', amount: '0,00012000', asset: 'BTC', network: 'bitcoin', status: tone('info', 'A receber') },
        { id: 'REP-0014', stage: 1, origin: 'Negociação T-0227', batch: 'LOTE-0014', batchTotal: '0,00410000', date: '2026-12-04', type: 'Repasse', amount: '0,00041000', asset: 'BTC', network: 'bitcoin', status: tone('info', 'Programado') },
        { id: 'REP-0013', stage: 2, origin: 'Negociação T-0219', batch: 'LOTE-0013', batchTotal: '0,00640000', date: '2026-12-03', type: 'Repasse', amount: '0,00120000', asset: 'BTC', network: 'bitcoin', status: tone('wait', 'Enviado, 1 de 3 confirmações'), txid: TXID_13 },
        { id: 'REP-0012', stage: 3, origin: 'Negociações T-0188 e T-0190', batch: 'LOTE-0012', batchTotal: '0,02100000', date: '2026-11-28', type: 'Repasse', amount: '0,00830000', asset: 'BTC', network: 'bitcoin', status: tone('ok', 'Confirmado, 3 de 3 confirmações'), txid: TXID_12 },
      ],
    },
    {
      kind: 'facts', title: 'Quando a leitura falha',
      items: [['A receber', 'Indisponível'], ['Enviado', 'Indisponível'], ['Confirmado', 'Indisponível']],
      note: 'Não foi possível ler agora. Nunca aparece como zero. “Confirmado” só com evidência na rede Bitcoin.',
    },
    ...(note ? [{ kind: 'facts' as const, title: 'Regra', items: [], note }] : []),
  ],
  has: 'Só o registro interno do que é devido (ledger).',
  missing: ['Leitura por participante (Principal)', 'Alocação, #887 (Principal)', 'Pagamento e conciliação, #888 (Principal)', 'Repasse em BTC real com confirmação no extrato; saldo registrado não conta como repasse (Aux 01)', 'Menor lote viável em regtest (Aux 01) e quem paga a rede: o PO aprova, a tela não mostra valor nem custo antes (CTO/PO)'],
})

const JOURNEY = ['Convite', 'Login', 'Carteira', 'Backup', 'Prova', 'Repasses']

const enter = (roleName: string): Screen => ({
  id: 'enter',
  label: 'Entrar',
  blocks: [
    {
      kind: 'facts', title: 'Primeiro acesso', items: [['Papel', roleName], ['Convite', tone('ok', 'Válido, de uso único')]],
      note: 'O convite é individual e tem validade. Vencido ou já usado: peça outro a quem administra.', actions: ['Criar minha passkey'],
    },
    {
      kind: 'steps', title: 'Próximas vezes', steps: JOURNEY, current: 1, actions: ['Entrar com passkey'],
      note: 'Sem senha própria e sem e-mail para entrar. Entrar não cria carteira. Login e carteira são independentes.',
    },
    {
      kind: 'facts', title: 'Perdi o aparelho ou a passkey', items: [],
      note: 'Quem administra revoga a passkey antiga e manda um convite novo. Isso não recupera a carteira, não devolve sozinho um papel privilegiado nem troca o endereço.',
    },
  ],
  has: 'Entrada por identidade assinada.',
  missing: ['Convite e aprovação de papel (Principal)', 'Passkey (Principal)', 'Domínio da Console, a passkey fica presa a ele (CTO/PO)'],
})

const wallet = (): Screen => ({
  id: 'wallet',
  label: 'Carteira',
  blocks: [
    {
      kind: 'steps', title: 'Onde você vai receber', steps: JOURNEY, current: 2, actions: ['Criar carteira neste aparelho', 'Conectar endereço que já tenho'],
      note: 'A frase de recuperação nunca sai do seu aparelho. A Console não tem cópia.',
    },
    { kind: 'facts', title: 'Backup', items: [], note: 'Anote a frase fora deste aparelho antes de continuar. Se perder o aparelho e a frase, ninguém recupera esses fundos.', actions: ['Conferir 3 palavras'] },
    {
      kind: 'facts', title: 'Provar que o endereço é seu', items: [['Endereço', ADDRESS], ['Estado', tone('wait', 'Aguardando prova')]],
      note: 'Estados: Aguardando prova, Elegível (prova de controle e vínculo aprovado), Revogado. Sem endereço elegível, o valor fica registrado e retido, sem pagamento nem transferência para a Sails.',
    },
    {
      kind: 'facts', title: 'Trocar o endereço', items: [['Ativo hoje', ADDRESS], ['Novo endereço', tone('wait', 'Aguardando prova')]],
      note: 'Pede autenticação forte nova e prova do novo endereço. Repasse já autorizado continua no endereço anterior.',
    },
    { kind: 'facts', title: 'Restaurar em outro aparelho', items: [], note: 'Com a mesma frase, o endereço é o mesmo.', actions: ['Restaurar carteira'] },
  ],
  has: 'Nada.',
  missing: ['Prova da carteira WDK no navegador (UI)', 'Endereço com prova de controle, #886 (Principal)', 'Vínculo aprovado do endereço e valor retido sem endereço, #886 (Principal)'],
})

const access = (who: string, sees: string, never: string): Screen => ({
  id: 'access',
  label: 'Acesso',
  blocks: [
    { kind: 'facts', title: 'Permissões', items: [['Pode ver', sees], ['Nunca vê ou faz', never]], note: who },
    { kind: 'facts', title: 'Mais de um papel', items: [], note: 'Quem tem mais de um papel alterna entre eles; cada um mostra só o que é dele.' },
    {
      kind: 'facts', title: 'Avisos e suspensão', items: [],
      note: 'Avisos sem conteúdo sensível. Suspensão bloqueia no nó Sails; direitos já apurados e histórico continuam.',
    },
  ],
  has: 'Entrada por identidade assinada.',
  missing: ['Papéis e autorização no nó Sails, #885 (Principal)', 'Avisos e suspensão, #885 (Principal)'],
})

export const CONSOLE_ROLES: Role[] = [
  {
    id: 'arbiter', label: 'Árbitro', lead: 'Só os casos atribuídos a você.', issue: 'UX-032',
    screens: [
      enter('Árbitro'),
      {
        id: 'queue', label: 'Casos',
        blocks: [
          { kind: 'stats', items: [['Para decidir', '2'], ['Em execução', '1'], ['Liquidados', '14']] },
          { kind: 'facts', title: 'Sem resposta', items: [], note: 'Não há prazo prometido aqui. Sem resposta, o caso continua visível como pendente e é escalado ao suplente operacional. Escalar não troca a chave nem dá poder de assinatura em escrow já aberto.' },
          {
            kind: 'table', title: 'Fila', head: ['Caso', 'Aguardando há', 'Valor', 'Estado', 'Próxima ação'],
            rows: [
              ['D-0192', '2 dias', '0,01500000 BTC', tone('wait', 'Aberto'), 'Ler evidências'],
              ['D-0181', '1 dia', '0,02000000 BTC', tone('info', 'Decidido, não liquidado'), 'Acompanhar execução'],
            ],
          },
        ],
        has: 'Fila só do próprio árbitro, datas, estado e decisão.',
        missing: ['Entrada própria do árbitro na navegação (UI)'],
      },
      {
        id: 'case', label: 'Caso',
        blocks: [
          { kind: 'facts', title: 'Resumo', items: [['Valor em escrow', '0,01500000 BTC'], ['Aberto por', 'Comprador'], ['Motivo', 'Pagamento enviado e não reconhecido'], ['Resposta da outra parte', 'Ainda não há']] },
          { kind: 'table', title: 'Evidências autorizadas', head: ['Item', 'Enviado por', 'Quando'], rows: [['Comprovante (descrição)', 'Comprador', 'há 2 dias'], ['Extrato (descrição)', 'Vendedor', 'há 1 dia']] },
          {
            kind: 'facts', title: 'Decisão', items: [['Endereço de quem recebe', ADDRESS], ['Fundamento', 'Escrito antes de assinar']],
            note: 'A assinatura é feita fora desta tela.', actions: ['Liberar ao comprador', 'Reembolsar o vendedor', 'Dividir'],
          },
          {
            kind: 'facts', title: 'Antes de confirmar', items: [['Decisão', 'Liberar ao comprador'], ['Vai para', ADDRESS], ['Valor', '0,01500000 BTC']],
            note: 'Revise: depois de assinada e transmitida, não há como desfazer.', actions: ['Confirmar decisão', 'Voltar'],
          },
          { kind: 'facts', title: 'Não posso decidir ainda', items: [], actions: ['Pedir mais evidências', 'Declarar conflito de interesse'] },
        ],
        has: 'Detalhe, valor, motivo, descrições de evidência e registro da decisão.',
        missing: ['Resposta da outra parte e linha do tempo única (Principal)', 'Anexo de arquivo, #234 (Principal)', 'Guardar o fundamento (Principal)', 'Resumo único antes de assinar (Principal)', 'Pedir evidência e recusar por conflito (Principal)', 'Escalonamento ao suplente operacional (Principal)', 'Saída de um escrow já aberto se o árbitro original ficar indisponível, provada antes de BTC real; alerta sozinho não vale (Principal)', 'SLA, quando titular e suplente confirmarem (CTO/PO)'],
      },
      {
        id: 'execution', label: 'Execução',
        blocks: [{ kind: 'facts', title: 'Caso D-0181', items: [['Decisão registrada', tone('ok', 'Feito')], ['Transação transmitida', tone('wait', 'Aguardando')], ['Liquidação confirmada', '—']], note: 'Com a rede cara: “Aguardando condições de rede”, sem prazo. Numa recuperação sem a segunda assinatura: “Aguardando a segunda assinatura”.' }],
        has: 'Decisão registrada e TXID.',
        missing: ['Leitura de transmissão e de confirmações (Principal)'],
      },
      wallet(),
      receivables('Só remuneração aprovada. A reserva de arbitragem não é saldo pessoal.'),
      access('Árbitro aprovado antes de receber casos.', 'Seus casos, evidências autorizadas, seus recebimentos.', 'Casos de outro árbitro; guardar chave arbitral; mudar destino de fundos.'),
    ],
  },
  {
    id: 'integrator', label: 'Wallet integradora', lead: 'O que a sua integração originou, sem dados privados dos traders.', issue: 'card 889',
    screens: [
      enter('Wallet integradora'),
      {
        id: 'performance', label: 'Desempenho',
        blocks: [
          { kind: 'facts', title: 'Sua integração', items: [['Identificador', 'int-exemplo-01'], ['Última negociação recebida', 'há 2 horas']], note: 'A carteira envia este identificador ao abrir a negociação. Sem ele, a negociação não conta como sua.' },
          { kind: 'stats', items: [['Originadas', '128'], ['Concluídas', '96'], ['Conversão (96 de 128)', '75%'], ['Volume liquidado', '1,84200000 BTC']] },
          { kind: 'table', title: 'Por semana', head: ['Semana', 'Originadas', 'Concluídas', 'Volume liquidado'], rows: [['1', '62', '45', '0,80100000 BTC'], ['2', '66', '51', '1,04100000 BTC']] },
        ],
        has: 'Nada.',
        missing: ['Gravar a integradora de origem antes do endereço de depósito, #889 (Principal)', 'Leitura agregada e papel de integradora (Principal)', 'Como a carteira envia o identificador, na documentação do SDK (Principal)'],
      },
      wallet(),
      receivables(),
      access('Integradora admitida antes de qualquer direito a comissão.', 'Seus agregados e seus repasses.', 'Dados de trader; dados de outra integradora.'),
    ],
  },
  {
    id: 'operator', label: 'Operador do Sails Node', lead: 'Só o seu node. Nunca negociações, chats ou participantes.', issue: 'UX-034',
    screens: [
      enter('Operador do Sails Node'),
      {
        id: 'health', label: 'Saúde',
        blocks: [
          { kind: 'facts', title: 'Seu node', items: [['Endereço', 'node.exemplo'], ['Vínculo', tone('ok', 'Comprovado')]] },
          { kind: 'stats', items: [['Status', 'Saudável'], ['Versão da API', '0.9.0'], ['Banco de dados', '12 ms'], ['Redis', '3 ms']] },
          { kind: 'table', title: 'Alertas', head: ['Alerta', 'Desde', 'Estado'], rows: [['Disco acima de 80%', 'há 2 horas', tone('wait', 'Aberto')], ['Banco lento', 'ontem', tone('ok', 'Resolvido')]] },
          { kind: 'facts', title: 'Backup e restauração', items: [['Último backup', 'hoje, 03:00'], ['Última restauração testada', 'há 6 dias']], note: 'Fonte fora do ar aparece como “Indisponível”, nunca zero ou verde.' },
        ],
        has: 'Status, tempo do banco e do Redis, versão da API.',
        missing: ['Versão da imagem, alertas, backup e restauração (Aux 02)', 'Último sinal e vários nodes (Principal)', 'Como o operador prova que o node é dele (Principal)', 'O que fazer em cada alerta, no manual de operação (Aux 02)'],
      },
      {
        id: 'contribution', label: 'Contribuição',
        blocks: [{ kind: 'facts', title: 'Contribuição elegível', items: [['Situação', tone('wait', 'Sem direito apurado')]], note: 'Node no ar não significa comissão devida.' }],
        has: 'Nada.',
        missing: ['Critério de elegibilidade (CTO/PO)', 'Papel de operador no nó Sails (Principal)'],
      },
      wallet(),
      receivables('Só do que for elegível.'),
      access('Operador vinculado ao node que opera.', 'Seu node, sua contribuição, seus repasses.', 'Negociações, chats, participantes; nodes de outros.'),
    ],
  },
  {
    id: 'treasury', label: 'Tesouraria e Conciliação', lead: 'Interna, acesso restrito, só leitura. Não paga nada e não redireciona fundos.', issue: 'card 885',
    screens: [
      {
        id: 'enter', label: 'Entrar',
        blocks: [{
          kind: 'facts', title: 'Entrar', items: [['Papel', 'Tesouraria (interno)']],
          note: 'Sem carteira aqui: tesouraria e reserva só registram endereços e conciliam.', actions: ['Entrar com passkey'],
        }],
        has: 'Entrada por identidade assinada.',
        missing: ['Papel interno de Tesouraria, só leitura (Principal)', 'Passkey (Principal)'],
      },
      {
        id: 'reconciliation', label: 'Conciliação',
        blocks: [
          // entrou = pago + devido + reservas
          { kind: 'stats', items: [['Entrou', '0,12000000 BTC'], ['Pago e confirmado', '0,07500000 BTC'], ['Devido', '0,03000000 BTC'], ['Em reservas', '0,01500000 BTC'], ['Diferença', '0,00000000 BTC']] },
          { kind: 'table', title: 'Devido por classe', head: ['Classe', 'A pagar', 'Pago e confirmado'], rows: [['Integradoras', '0,01800000 BTC', '0,04600000 BTC'], ['Operadores de node', '0,00700000 BTC', '0,01900000 BTC'], ['Árbitros', '0,00500000 BTC', '0,01000000 BTC']] },
          { kind: 'table', title: 'Reservas separadas', head: ['Reserva', 'Saldo', 'Uso'], rows: [['Arbitragem', '0,01500000 BTC', 'De ninguém até haver decisão aprovada']] },
        ],
        has: 'Modelos internos de obrigação, ledger e conciliação, sem leitura para tela.',
        missing: ['Leitura agregada restrita e confronto com a rede (Principal)', 'Definição das reservas na política publicada (CTO/PO)'],
      },
      {
        id: 'batches', label: 'Lotes',
        blocks: [{
          kind: 'statement', title: 'Lotes de pagamento', note: STATEMENT_NOTE,
          entries: [
            { id: 'LOTE-0014', stage: 1, date: '2026-12-05', type: 'Lote de pagamento', amount: '0,00410000', asset: 'BTC', network: 'bitcoin', status: tone('info', 'Programado'), todo: 'Aguardar' },
            { id: 'LOTE-0012', stage: 3, date: '2026-11-28', type: 'Lote de pagamento', amount: '0,02100000', asset: 'BTC', network: 'bitcoin', status: tone('ok', 'Confirmado'), txid: TXID_12, todo: 'Nada' },
            { id: 'LOTE-0011', stage: 2, date: '2026-11-21', type: 'Lote de pagamento', amount: '0,00080000', asset: 'BTC', network: 'bitcoin', status: tone('bad', 'Investigar'), txid: TXID_11, todo: 'Valor na rede difere do lote' },
          ],
        }],
        has: 'Modelo de lote.',
        missing: ['Pagamento, status na rede e motivo da divergência, #888 (Principal)', 'Quem resolve uma divergência e por onde, já que esta tela só lê (CTO/PO)'],
      },
      access('Papel interno, com identidade própria e acesso registrado.', 'Totais, classes, reservas, lotes e TXIDs.', 'Pagar manualmente, trocar endereço, redirecionar fundos; ver negociações ou chats.'),
    ],
  },
  {
    id: 'admin', label: 'Administração', lead: 'Interna: convida, suspende e revoga. Não move fundos nem vê negociações.', issue: 'card 885',
    screens: [
      {
        id: 'enter', label: 'Entrar',
        blocks: [{ kind: 'facts', title: 'Entrar', items: [['Papel', 'Administração (interno)']], note: 'Um titular e um suplente, cada um com conta e passkey próprias. Pede a passkey de novo ao trocar para este papel. Ser administrador não dá acesso a seeds, fundos nem chaves de assinatura.', actions: ['Entrar com passkey'] }],
        has: 'Nada.',
        missing: ['Papel de administração e primeiro convite (Principal)', 'Nomeação do titular e do suplente (CTO/PO)'],
      },
      {
        id: 'people', label: 'Pessoas',
        blocks: [
          { kind: 'facts', title: 'Convidar', items: [['Papel', 'Árbitro'], ['Escopo', 'arbitro-exemplo-02'], ['Pessoa confirmada por', 'Canal já conhecido'], ['Escopo aprovado por', 'responsável-exemplo'], ['Validade', '7 dias']], note: 'Quem responde pelo papel confirma a pessoa e aprova o escopo, e isso fica registrado. O convite é individual, de uso único e vence. Ter o link não basta: o papel é aplicado no backend.', actions: ['Gerar convite'] },
          {
            kind: 'table', title: 'Acessos', head: ['Escopo', 'Papel', 'Estado', 'Ação'],
            rows: [
              ['arbitro-exemplo-01', 'Árbitro', tone('ok', 'Ativo'), 'Suspender'],
              ['int-exemplo-01', 'Wallet integradora', tone('ok', 'Ativo'), 'Suspender'],
              ['node-exemplo-01', 'Operador', tone('bad', 'Suspenso'), 'Reativar ou revogar'],
              ['arbitro-exemplo-02', 'Árbitro', tone('wait', 'Convite enviado'), 'Cancelar convite'],
            ],
          },
        ],
        has: 'Nada.',
        missing: ['Convidar, suspender e revogar (Principal)', 'Registrar quem confirmou a pessoa e quem aprovou o escopo (Principal)'],
      },
      {
        id: 'log', label: 'Registro',
        blocks: [{ kind: 'table', title: 'O que foi feito', head: ['Quando', 'Quem', 'Ação'], rows: [['05/12/2026', 'admin-exemplo', 'Suspendeu node-exemplo-01'], ['04/12/2026', 'admin-exemplo', 'Convidou arbitro-exemplo-02']] }],
        has: 'Nada.',
        missing: ['Registro que só acrescenta, nunca apaga (Principal)'],
      },
    ],
  },
]
