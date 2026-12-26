/** Screen copy of the escrow signer (pt-BR). Plain text only: rendered with textContent. */
import type { Gen2Role } from '../../../sails-sdk/src/modules/gen2-escrow'
import type { Gen2SpendPath } from '../../../sails-sdk/src/modules/gen2-spend'

export const ROLE: Record<Gen2Role, string> = {
  BUYER: 'Comprador', SELLER: 'Vendedor', ARBITER_1: 'Operador de arbitragem 1', ARBITER_2: 'Operador de arbitragem 2', ARBITER_3: 'Operador de arbitragem 3',
}

export const PATH: Record<Gen2SpendPath, string> = {
  BILATERAL: 'Comprador e vendedor juntos',
  BUYER_WITH_QUORUM: 'Comprador com 2 dos 3 operadores',
  SELLER_WITH_QUORUM: 'Vendedor com 2 dos 3 operadores',
}

export const T = {
  brand: 'Assinador de escrow Sails',
  header: 'O Sails nunca recebe sua chave privada.',
  returnNote: 'Depois de assinar, você volta para a página da negociação. Se cancelar, também volta, e nada é assinado.',
  pendingRequest: 'Há um pedido de assinatura esperando. Desbloqueie para conferir.',
  framed: 'Este assinador não abre dentro de outra página. Abra-o direto, numa janela própria.',
  testNetwork: (n: string) => `Rede de teste (${n}). Não use com bitcoin real.`,
  technicalDetails: 'Detalhes técnicos',
  copyId: 'Copiar ID completo',
  idCopied: 'ID copiado.',
  version: (v: string) => `Versão ${v}. Confira o arquivo SHA256SUMS do pacote antes de abrir uma cópia.`,

  // Setup
  welcome: 'Este navegador ainda não tem um assinador.',
  create: 'Criar assinador novo',
  restorePhrase: 'Restaurar com as palavras',
  restoreFile: 'Restaurar com o arquivo de backup',
  chooseTitle: 'Quantas palavras você quer anotar?',
  chooseText: 'Você escolhe: 12 ou 24 palavras. Em qualquer caso, anote na ordem, em papel, e guarde com cuidado.',
  chooseN: (n: number) => `${n} palavras`,
  phraseTitle: (n: number) => `Anote as ${n} palavras, na ordem`,
  phraseText: 'Elas recuperam as suas chaves em qualquer navegador. Quem tiver estas palavras controla a sua parte dos escrows. Não tire foto nem guarde no computador.',
  phraseWritten: (n: number) => `Anotei as ${n} palavras`,
  checkTitle: 'Confira o que você anotou',
  checkText: 'Digite as palavras pedidas, do papel. Sem isso o assinador não é usado.',
  wordN: (n: number) => `Palavra ${n}`,
  checkFailed: 'Alguma palavra não confere. Olhe o papel de novo.',
  passwordTitle: 'Senha do assinador',
  passwordText: 'Protege as chaves guardadas aqui e o arquivo de backup. Não é a senha de entrar no Sails. Ela não recupera nada sozinha: guarde as palavras.',
  password: 'Senha do assinador',
  unlockNote: 'Esta é a senha do assinador. Não é a senha de entrar no Sails.',
  passwordAgain: 'Repita a senha',
  passwordShort: 'A senha precisa ter pelo menos 8 caracteres.',
  passwordMismatch: 'As senhas não são iguais.',
  phraseInput: 'As palavras (12 ou 24), separadas por espaço',
  restorePhraseText: 'Aceitamos frases compatíveis de 12 ou 24 palavras. Se a frase veio de outra carteira ou serviço, ela é aceita, mas isso não garante os mesmos endereços. As palavras recuperam as chaves deste assinador. Depois, para cada escrow em andamento, abra o arquivo de recuperação dele (Restaurar escrow pelo arquivo de recuperação).',
  phraseInvalid: 'Estas palavras não formam uma frase válida de 12 ou 24 palavras. Confira a ordem e a grafia.',
  fileInput: 'Arquivo de backup',
  fileInvalid: 'Este arquivo não é um backup do assinador.',
  downloadBackup: 'Baixar arquivo de backup',
  backupNote: 'O backup é cifrado antes do download.',
  continue: 'Continuar',
  back: 'Voltar',

  // Lock
  unlockTitle: 'Desbloquear o assinador',
  unlock: 'Desbloquear',
  wrongPassword: 'Senha errada.',
  forgotPassword: 'Esqueci a senha: usar as palavras',
  forgotTitle: 'Recuperar com as palavras',
  forgotText: 'Digite as palavras deste mesmo assinador e escolha uma senha nova. Os escrows guardados aqui continuam. Um arquivo de backup baixado antes continua com a senha antiga.',
  phraseOfAnother: 'Estas palavras são de outro assinador. Nada foi alterado aqui. Confira se você pegou o papel certo.',
  fingerprint: 'Impressão das chaves',

  // Home
  escrows: 'Escrows registrados',
  none: 'Nenhum escrow registrado.',
  feeCap: 'Teto de taxa deste assinador (sat/vB)',
  feeCapText: 'Nenhum pedido passa deste teto, venha de onde vier.',
  saveFeeCap: 'Salvar teto',
  join: 'Entrar num escrow',
  restoreEscrow: 'Restaurar escrow pelo arquivo de recuperação',
  signReceived: 'Assinar pedido recebido',
  combine: 'Juntar assinaturas e gerar a transação',
  lock: 'Bloquear',
  noDeposit: 'Aguardando depósito. Quando ele for feito, registre-o aqui: o arquivo de recuperação é gerado nessa hora.',
  notCovered: 'Você ainda não confirmou que guardou o arquivo de recuperação. Sem ele, as palavras não recuperam este escrow.',
  savedAt: (d: string) => `Você confirmou em ${d} que guardou o arquivo de recuperação.`,
  restoredAt: (d: string) => `Restaurado do arquivo de recuperação em ${d}.`,
  uncoveredBanner: (n: number) => (n === 1 ? 'Falta confirmar que você guardou o arquivo de recuperação de 1 escrow.' : `Falta confirmar que você guardou o arquivo de recuperação de ${n} escrows.`),
  escrow: 'Escrow',
  role: 'Papel',
  address: 'Endereço do escrow',
  deposit: 'Depósito',
  recordDeposit: 'Registrar depósito',
  downloadRecovery: 'Baixar arquivo de recuperação',
  newExit: 'Montar saída',

  // Join
  joinTitle: 'Entrar num escrow',
  escrowId: 'Identificador do escrow',
  escrowIdBad: 'Use só letras, números, - e _ (até 128).',
  yourRole: 'Seu papel',
  showXpub: 'Mostrar a chave da conta deste escrow',
  xpubText: 'Envie esta chave pública para montar o escrow. Ela serve só para este escrow.',
  policyInput: 'Política completa do escrow (JSON com template e keys)',
  checkPolicy: 'Conferir política',
  policyBad: 'Não deu para ler a política.',
  registerTitle: 'Registrar este escrow',
  registerText: 'A política foi conferida aqui: o modelo é o do escrow Sails, a chave interna não gasta, e a sua chave está no seu papel. Três operadores; dois decidem uma disputa, sempre junto com uma das partes. Uma política registrada nunca é trocada.',
  register: 'Registrar',

  // Deposit and recovery
  depositTitle: 'Registrar depósito',
  depositText: 'Cole a transação de depósito inteira (hex). O assinador confere que ela paga este escrow uma única vez, registra o depósito e baixa o arquivo de recuperação. Guarde esse arquivo: junto com as palavras, é ele que recupera este escrow.',
  recordAndDownload: 'Registrar depósito e baixar o arquivo de recuperação',
  depositInput: 'Transação de depósito (hex)',
  recoveryTitle: 'Restaurar escrow',
  recoveryText: 'Abra o arquivo de recuperação do escrow e cole a transação de depósito (hex). Não dá para saber daqui se a saída já foi gasta: se foi, a transmissão falha.',
  recoveryInput: 'Arquivo de recuperação',

  // Exit
  exitTitle: 'Montar saída',
  wayOut: 'Como sai',
  paysTo: 'Recebe',
  proofTitle: 'Confira a prova antes de assinar',
  noFunds: 'Isto não envia fundos. Você só assina uma prova.',
  proofPossession: 'O que você prova',
  proofPossessionText: 'que a chave deste papel no escrow é sua',
  proofDestination: 'Seu endereço de recebimento',
  forDeposit: 'Para o depósito',
  payeeChecked: 'no endereço que essa pessoa assinou para este depósito (conferido aqui)',
  outputsInput: 'Destinos: um por linha, "endereço valor_em_sats"',
  outputsBad: 'Cada linha precisa de um endereço e um valor inteiro em sats.',
  review: 'Revisar',

  // Setup requests from the Market (key round, policy confirmation, deposit record)
  keyRoundTitle: 'Entrar neste escrow',
  keyRoundText: 'Este passo cria neste dispositivo as chaves de assinatura desta negociação. Nenhum fundo é enviado nesta etapa. O Sails nunca recebe sua chave privada.',
  policyTitle: 'Confira o endereço do escrow',
  policyText: 'Conferido aqui: este endereço foi montado com as suas chaves, neste papel. Confirmar registra o escrow neste assinador.',
  checksum: 'Código do escrow',
  depositRecordText: 'Conferido aqui: esta transação paga o endereço deste escrow uma única vez. Isto não mostra se o depósito já foi confirmado. Confirmar baixa o arquivo de recuperação: guarde-o junto com as palavras.',
  confirm: 'Confirmar',

  // The recovery file, after the download was asked for: only the person knows whether it was kept
  recoveryKeepTitle: 'Guarde o arquivo de recuperação',
  recoveryKeepText: (file: string) => `Pedimos ao navegador para baixar ${file}. Esta página não consegue ver se ele foi salvo: abra a pasta de downloads e confira. Sem esse arquivo, as palavras não recuperam este escrow.`,
  recoveryKeepReturn: 'Ao confirmar, você volta para a negociação.',
  recoveryKept: 'Conferi e guardei o arquivo',
  recoveryKeptFailed: 'Não deu para registrar a sua confirmação neste navegador. Tente de novo.',
  recoveryAgain: 'Baixar de novo',
  continueUnconfirmed: 'Continuar sem confirmar',
  returnUnconfirmed: 'Voltar para a negociação sem confirmar',

  // Review / confirm
  confirmTitle: 'Confira antes de assinar',
  confirmTitleRefund: 'Confira antes de assinar a devolução',
  confirmTextRefund: 'Você assina só esta devolução por acordo, só por este caminho. Os fundos voltam para o vendedor, no endereço que ele assinou para este depósito. O valor líquido e a taxa abaixo foram calculados aqui.',
  // After a dispute decision, the favoured party's part of the decided spend (its own quorum leaf).
  // It says what this signature authorizes, never that the decision was checked here or the trade is done.
  confirmTitleDecidedRelease: 'Confira a liberação de bitcoin ao comprador decidida na disputa.',
  confirmTitleDecidedRefund: 'Confira a devolução de bitcoin ao vendedor decidida na disputa.',
  confirmTextDecided: 'Você está autorizando esta transação para o endereço que informou. Além da sua assinatura, são necessárias as assinaturas de pelo menos duas das três operadoras. A outra parte não precisa assinar. Confira abaixo o valor líquido e a taxa da rede.',
  operationDecidedRelease: 'Liberação decidida na disputa',
  operationDecidedRefund: 'Devolução decidida na disputa',
  refundBuyerNote: 'Depois de assinar esta devolução, você não poderá mais marcar o pagamento como enviado neste trade.',
  operation: 'Tipo',
  operationRefund: 'Devolução por acordo',
  operationRelease: 'Liberação',
  confirmText: 'Você assina só esta transação, só por este caminho. Os valores abaixo foram calculados aqui.',
  input: 'Valor no escrow',
  toAddress: 'Destino',
  amount: 'Valor',
  fee: 'Taxa de mineração',
  network: 'Rede',
  sign: 'Assinar',
  cancel: 'Cancelar',
  cancelText: 'Cancelar volta à negociação sem assinar.',
  // The manual (file) flow has no page to return to: it must not promise one.
  cancelTextFile: 'Cancelar não assina nada.',
  signed: 'Assinado. Envie o arquivo PSBT para quem assina a seguir ou para quem junta as assinaturas.',
  downloadPsbt: 'Baixar PSBT assinado',
  notSigned: 'Nada foi assinado',

  // Received / combine
  receivedTitle: 'Assinar pedido recebido',
  psbtInput: 'Pedido de assinatura (arquivo .json) ou PSBT (arquivo ou texto)',
  signedRequest: 'Assinado. O arquivo de resposta foi baixado: devolva-o na página da negociação.',
  downloadResponse: 'Baixar resposta assinada',
  requestNotJson: 'Este pedido de assinatura não pôde ser lido. Abra o arquivo .json que recebeu, sem alterar.',
  noEscrowForPsbt: 'Nenhum escrow registrado aqui aceita este PSBT.',
  combineTitle: 'Juntar assinaturas',
  combineText: 'Abra os arquivos PSBT assinados da mesma saída. Pode marcar vários de uma vez ou escolher um de cada vez: eles se somam.',
  psbtChosen: (names: string[]) => `${names.length === 1 ? '1 arquivo escolhido' : `${names.length} arquivos escolhidos`}: ${names.join(', ')}.`,
  clearPsbts: 'Limpar arquivos escolhidos',
  psbtFiles: 'Arquivos PSBT',
  incomplete: (who: string) => `Ainda faltam assinaturas. Já assinaram: ${who}.`,
  partialText: 'Se outra pessoa ainda vai assinar, baixe o arquivo abaixo e envie a ela. Quando ela devolver o arquivo assinado, junte de novo.',
  complete: (who: string) => `Pronto. Assinaram: ${who}. Transmita a transação abaixo pelo seu nó ou por um explorador.`,
  txHex: 'Transação final (hex)',
  downloadTx: 'Baixar transação',
  downloadCleanPsbt: 'Baixar PSBT com as assinaturas válidas',

}

export const btc = (sats: bigint) => {
  const s = sats.toString().padStart(9, '0')
  return `${s.slice(0, -8)},${s.slice(-8)} BTC (${sats.toLocaleString('pt-BR')} sats)`
}
