/**
 * DEV only: example data for the Sails Console preview (/dev/console, #885). Nothing here is read from a server.
 * Each screen carries `has` (what the backend already serves) and `missing` (code to be written, with its owner),
 * which is what the EPM distributes. Developer text in pt-BR, like the other dev pages.
 */
export type Tone = 'ok' | 'wait' | 'info' | 'bad'
export type Cell = string | { tone: Tone; text: string }

export type Block =
  | { kind: 'stats'; items: [label: string, value: string][] }
  | { kind: 'table'; title: string; head: string[]; rows: Cell[][] }
  | { kind: 'facts'; title: string; items: [label: string, value: Cell][]; note?: string; actions?: string[] }

export interface Screen { id: string; label: string; blocks: Block[]; has: string; missing: string[] }
export interface Role { id: string; label: string; lead: string; issue: string; screens: Screen[] }

const TXID = '4f9c…a21e (exemplo)'
const ADDRESS = 'bc1q…exemplo7k2m'
const tone = (t: Tone, text: string): Cell => ({ tone: t, text })

/** One receivables screen for every paid role: one module in the product too. */
const receivables = (note?: string): Screen => ({
  id: 'receivables',
  label: 'Recebimentos',
  blocks: [
    { kind: 'stats', items: [['A receber', '0,00182000 BTC'], ['Agendado', '0,00041000 BTC'], ['Pago e confirmado', '0,00950000 BTC']] },
    {
      kind: 'table', title: 'Repasses', head: ['Repasse', 'Valor', 'Estado', 'TXID', 'Confirmações'],
      rows: [
        ['Lote 14', '0,00041000 BTC', tone('info', 'Agendado'), '—', '—'],
        ['Lote 13', '0,00120000 BTC', tone('wait', 'Transmitido'), TXID, '1 de 3'],
        ['Lote 12', '0,00830000 BTC', tone('ok', 'Confirmado'), TXID, '3 de 3'],
      ],
    },
    ...(note ? [{ kind: 'facts' as const, title: 'Regra', items: [], note }] : []),
  ],
  has: 'Só o registro interno do que é devido (ledger).',
  missing: ['Leitura por participante (Principal)', 'Alocação, #887 (Principal)', 'Pagamento e conciliação, #888 (Principal)'],
})

const access = (who: string, sees: string, never: string): Screen => ({
  id: 'access',
  label: 'Cadastro e acesso',
  blocks: [
    { kind: 'facts', title: 'Cadastro', items: [['Situação', tone('wait', 'Endereço em comprovação')]], note: who },
    { kind: 'facts', title: 'Permissões', items: [['Pode ver', sees], ['Nunca vê ou faz', never]] },
    {
      kind: 'facts', title: 'Endereço de recebimento (BTC)',
      items: [['Ativo hoje', ADDRESS], ['Novo endereço', tone('wait', 'Em carência')]],
      note: 'Troca: cadastrar, provar que controla, carência, ativo. Repasse já autorizado continua no endereço anterior.',
      actions: ['Cancelar a troca'],
    },
    {
      kind: 'facts', title: 'Avisos e suspensão', items: [],
      note: 'Avisos sem conteúdo sensível. Suspensão bloqueia no nó Sails; direitos já apurados e histórico continuam.',
    },
  ],
  has: 'Entrada por identidade assinada.',
  missing: ['Papéis e autorização no nó Sails, #885 (Principal)', 'Endereço com prova de controle, #886 (Principal)', 'Avisos e suspensão, #885 (Principal)'],
})

export const CONSOLE_ROLES: Role[] = [
  {
    id: 'arbiter', label: 'Árbitro', lead: 'Só os casos atribuídos a você.', issue: 'UX-032',
    screens: [
      {
        id: 'queue', label: 'Casos',
        blocks: [
          { kind: 'stats', items: [['Para decidir', '2'], ['Em execução', '1'], ['Liquidados', '14']] },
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
        ],
        has: 'Detalhe, valor, motivo, descrições de evidência e registro da decisão.',
        missing: ['Resposta da outra parte e linha do tempo única (Principal)', 'Anexo de arquivo, #234 (Principal)', 'Guardar o fundamento (Principal)', 'Resumo único antes de assinar (Principal)'],
      },
      {
        id: 'execution', label: 'Execução',
        blocks: [{ kind: 'facts', title: 'Caso D-0181', items: [['Decisão registrada', tone('ok', 'Feito')], ['Transação transmitida', tone('wait', 'Aguardando')], ['Liquidação confirmada', '—']], note: 'Com a rede cara: “Aguardando condições de rede”, sem prazo.' }],
        has: 'Decisão registrada e TXID.',
        missing: ['Leitura de transmissão e de confirmações (Principal)'],
      },
      receivables('Só remuneração aprovada. A reserva de arbitragem não é saldo pessoal.'),
      access('Árbitro aprovado antes de receber casos.', 'Seus casos, evidências autorizadas, seus recebimentos.', 'Casos de outro árbitro; guardar chave arbitral; mudar destino de fundos.'),
    ],
  },
  {
    id: 'integrator', label: 'Wallet integradora', lead: 'O que a sua integração originou, sem dados privados dos traders.', issue: 'card 889',
    screens: [
      {
        id: 'performance', label: 'Desempenho',
        blocks: [
          { kind: 'stats', items: [['Originadas', '128'], ['Concluídas', '96'], ['Conversão (96 de 128)', '75%'], ['Volume liquidado', '1,84200000 BTC']] },
          { kind: 'table', title: 'Por semana', head: ['Semana', 'Originadas', 'Concluídas', 'Volume liquidado'], rows: [['1', '62', '45', '0,80100000 BTC'], ['2', '66', '51', '1,04100000 BTC']] },
        ],
        has: 'Nada.',
        missing: ['Gravar a integradora de origem antes do endereço de depósito, #889 (Principal)', 'Leitura agregada e papel de integradora (Principal)'],
      },
      receivables(),
      access('Integradora admitida antes de qualquer direito a comissão.', 'Seus agregados e seus repasses.', 'Dados de trader; dados de outra integradora.'),
    ],
  },
  {
    id: 'operator', label: 'Operador do Sails Node', lead: 'Só o seu node. Nunca negociações, chats ou participantes.', issue: 'UX-034',
    screens: [
      {
        id: 'health', label: 'Saúde',
        blocks: [
          { kind: 'stats', items: [['Status', 'Saudável'], ['Versão da API', '0.9.0'], ['Banco de dados', '12 ms'], ['Redis', '3 ms']] },
          { kind: 'table', title: 'Alertas', head: ['Alerta', 'Desde', 'Estado'], rows: [['Disco acima de 80%', 'há 2 horas', tone('wait', 'Aberto')], ['Banco lento', 'ontem', tone('ok', 'Resolvido')]] },
          { kind: 'facts', title: 'Backup e restauração', items: [['Último backup', 'hoje, 03:00'], ['Última restauração testada', 'há 6 dias']], note: 'Fonte fora do ar aparece como “Indisponível”, nunca zero ou verde.' },
        ],
        has: 'Status, tempo do banco e do Redis, versão da API.',
        missing: ['Versão da imagem, alertas, backup e restauração (Aux 02)', 'Último sinal e vários nodes (Principal)'],
      },
      {
        id: 'contribution', label: 'Contribuição',
        blocks: [{ kind: 'facts', title: 'Contribuição elegível', items: [['Situação', tone('wait', 'Sem direito apurado')]], note: 'Node no ar não significa comissão devida.' }],
        has: 'Nada.',
        missing: ['Critério de elegibilidade (CTO/PO)', 'Papel de operador no nó Sails (Principal)'],
      },
      receivables('Só do que for elegível.'),
      access('Operador vinculado ao node que opera.', 'Seu node, sua contribuição, seus repasses.', 'Negociações, chats, participantes; nodes de outros.'),
    ],
  },
  {
    id: 'treasury', label: 'Tesouraria e Conciliação', lead: 'Interna, acesso restrito, só leitura. Não paga nada e não redireciona fundos.', issue: 'card 885',
    screens: [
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
          kind: 'table', title: 'Lotes de pagamento', head: ['Lote', 'Valor', 'Estado', 'TXID', 'O que fazer'],
          rows: [
            ['14', '0,00410000 BTC', tone('info', 'Pendente'), '—', 'Aguardar'],
            ['12', '0,02100000 BTC', tone('ok', 'Confirmado'), TXID, 'Nada'],
            ['11', '0,00080000 BTC', tone('bad', 'Investigar'), TXID, 'Valor na rede difere do lote'],
          ],
        }],
        has: 'Modelo de lote.',
        missing: ['Pagamento, status na rede e motivo da divergência, #888 (Principal)'],
      },
    ],
  },
]
