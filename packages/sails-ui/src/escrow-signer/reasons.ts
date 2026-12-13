/**
 * Refusals in Portuguese, each saying what to do. The SDK and the vault refuse in English (protocol text); the screen
 * never shows that raw. An unknown refusal still says what to do and keeps the original as a technical detail.
 */
const FIXED: Record<string, string> = {
  // Escrow registration
  'this escrow is already registered': 'Este escrow já está registrado neste assinador. Volte e use o escrow da lista.',
  'another policy is already registered for this escrow; it is never replaced': 'Este escrow já tem outra política registrada aqui, e ela nunca é trocada. Confira com a outra parte se o identificador do escrow está certo.',
  'account collision with another escrow; this escrow cannot use this signer': 'A conta deste escrow coincide com a de outro escrow seu. Peça um novo identificador de escrow.',
  'account collision with another escrow': 'A conta deste escrow coincide com a de outro escrow seu. Peça um novo identificador de escrow.',
  'bad escrow id': 'O identificador do escrow só pode ter letras, números, - e _ (até 128).',
  'unknown role': 'Escolha o seu papel na lista.',
  'the policy is not the Gen-2 template': 'Esta não é a política do escrow Sails. Não registre; peça a política de novo a quem montou o escrow.',
  'the policy needs exactly six keys': 'A política precisa ter exatamente seis chaves. Peça a política completa de novo.',
  'the five keys must differ': 'A política repete uma chave. Não registre; peça a política de novo.',
  'exactly three arbiter keys': 'A política precisa ter três operadores. Peça a política completa de novo.',
  'a private extended key was given': 'A política traz uma chave privada, o que nunca deve acontecer. Não registre e avise quem a enviou.',
  'the internal key is not the unspendable H for these keys': 'A chave interna da política não é a que ninguém consegue gastar. Não registre; peça a política de novo.',
  'your key is not at your role in this policy': 'A sua chave não está no seu papel nesta política. Confira se escolheu o papel certo e se enviou a chave deste escrow.',

  // Deposit and recovery
  'this is not a transaction': 'Isto não é uma transação. Cole a transação de depósito completa, em hex.',
  'the transaction does not pay this escrow': 'Esta transação não paga este escrow. Confira se colou o depósito certo.',
  'the transaction pays this escrow more than once': 'Esta transação paga este escrow mais de uma vez. Não use este depósito; fale com a outra parte.',
  'another deposit is already recorded for this escrow': 'Este escrow já tem outro depósito registrado. Confira qual é o depósito certo.',
  'record the deposit of this escrow first': 'Registre primeiro o depósito deste escrow.',
  'this is not an escrow recovery file': 'Este arquivo não é um arquivo de recuperação de escrow. Abra o arquivo que você salvou ao registrar o depósito.',
  'this recovery file version is not supported': 'Esta versão do arquivo de recuperação não é aceita por este assinador. Arquivos de versões de teste antigas não servem: use o arquivo baixado com esta versão.',
  'the file is corrupted': 'O arquivo de recuperação foi alterado ou está danificado. Use outra cópia dele.',
  'unknown role in the file': 'O arquivo de recuperação traz um papel desconhecido. Use outra cópia dele.',
  'bad escrow id in the file': 'O arquivo de recuperação traz um identificador de escrow inválido. Use outra cópia dele.',
  'the file does not match its own escrow output': 'O arquivo de recuperação não bate com o próprio escrow. Use outra cópia dele.',
  'the address in the file does not match the policy': 'O endereço gravado no arquivo de recuperação não é o da política do escrow. Não use este arquivo; use outra cópia dele.',
  'the escrow output was not found': 'A transação colada não é o depósito deste arquivo. Cole a transação de depósito certa.',
  'the file is for another escrow': 'O arquivo e a transação colada são de escrows diferentes. Confira os dois.',
  'this escrow was already spent': 'Este escrow já foi gasto.',

  // Exits and signatures
  'your role does not sign this way out': 'O seu papel não assina por este caminho. Escolha outro caminho.',
  'this escrow is not registered here': 'Este escrow não está registrado neste assinador. Restaure-o pelo arquivo de recuperação ou entre nele primeiro.',
  'another decision was already signed for this escrow output': 'Você já assinou outra decisão para este depósito, e um operador assina uma só por depósito.',
  'this is not a PSBT': 'Isto não é um arquivo PSBT. Abra o arquivo .psbt que recebeu.',
  // Signing requests (envelope from the Market).
  'this request already carries your signature': 'Este pedido já tem a sua assinatura. Não é preciso assinar de novo; devolva a resposta que você já gerou.',
  'this request is not for a Bitcoin escrow': 'Este pedido não é de um escrow em bitcoin. Este assinador só assina escrows em bitcoin.',
  'this request is for another network': 'Este pedido é de outra rede, não da rede deste escrow. Não assine e avise quem enviou o pedido.',
  'this request asks another key to sign': 'Este pedido pede a assinatura de outra chave, não a do seu papel neste escrow. Não assine e avise quem enviou o pedido.',
  'unknown envelope version': 'Este pedido está num formato que este assinador não conhece. Use uma versão do assinador compatível.',
  'unknown chain': 'Este pedido é de uma rede que este assinador não conhece. Não assine.',
  'unknown network for this chain': 'Este pedido é de uma rede que este assinador não aceita. Não assine.',
  'unknown operation': 'Este pedido traz uma operação desconhecida. Não assine e avise quem enviou o pedido.',
  'unknown payload version': 'O conteúdo deste pedido está numa versão que este assinador não conhece. Use uma versão do assinador compatível.',
  'missing escrow or round': 'O pedido não diz de qual escrow ou de qual rodada ele é. Peça um pedido novo.',
  'bad return destination': 'O endereço de volta deste pedido é inválido. Peça um pedido novo.',
  'bad expiry': 'O prazo deste pedido é inválido. Peça um pedido novo.',
  'the request has expired': 'Este pedido venceu. Peça um pedido novo na página da negociação.',
  'malformed request': 'Este pedido está incompleto ou danificado. Peça um pedido novo.',
  'malformed bitcoin payload': 'O conteúdo deste pedido está incompleto ou danificado. Peça um pedido novo.',
  'bad signer key': 'A chave indicada neste pedido é inválida. Não assine e avise quem enviou o pedido.',
  // Setup requests (key round, policy confirmation, deposit record).
  'this is not the request asked for': 'Este pedido não é do tipo esperado nesta etapa. Peça um pedido novo na página da negociação.',
  'payload version 3 is for a key registration round only': 'Este pedido traz um conteúdo que não corresponde à operação. Não assine e peça um pedido novo.',
  'a key registration round carries the role and its challenges only, never a key': 'Este pedido traz uma chave, e o pedido de entrada nunca traz chave. Não confirme e avise quem enviou o pedido.',
  'a round has two different 32-byte hex challenges': 'Este pedido de entrada está incompleto ou danificado. Peça um pedido novo.',
  'the round is not this proof\'s': 'Este pedido está montado para outra rodada. Peça um pedido novo.',
  'a policy confirmation carries the role and the policy only': 'Este pedido de confirmação traz campos a mais. Não confirme e peça um pedido novo.',
  'only a party confirms the policy': 'Só comprador e vendedor confirmam o endereço do escrow.',
  'the round is not for this policy': 'Este pedido não corresponde a este endereço de escrow. Peça um pedido novo.',
  'a deposit record carries the role, the policy and the transaction only': 'Este pedido de depósito traz campos a mais. Não confirme e peça um pedido novo.',
  'only a party records the deposit': 'Só comprador e vendedor registram o depósito.',
  'the round is not for this deposit': 'Este pedido não corresponde a este depósito. Peça um pedido novo.',
  'a setup record is payload version 1': 'O conteúdo deste pedido está numa versão que este assinador não conhece. Use uma versão do assinador compatível.',
  'PSBT does not decode': 'A transação deste pedido não pôde ser lida. Peça um pedido novo.',
  'request input lacks witnessUtxo': 'A transação deste pedido está incompleta. Peça um pedido novo.',
  'this PSBT does not spend the deposit of this escrow': 'Este PSBT não gasta o depósito deste escrow. Confira se recebeu o arquivo certo.',
  'this PSBT does not name one way out of this escrow': 'Este PSBT não usa um caminho deste escrow. Não assine; peça o arquivo de novo.',
  'this PSBT is not the one its decision allows': 'Este PSBT foi alterado: não é a transação que a decisão permite. Não assine; peça o arquivo de novo.',
  'these PSBTs are for different ways out': 'Estes arquivos são de saídas diferentes. Junte só os arquivos da mesma saída.',
  'no PSBT': 'Abra pelo menos um arquivo PSBT.',
  'not the transaction of this decision': 'Um dos arquivos é de outra transação. Junte só os arquivos da mesma saída.',
  'expected exactly one input': 'A transação precisa gastar só o depósito do escrow. Não assine.',
  'unexpected signature kind': 'Um arquivo traz um tipo de assinatura que não é aceito. Peça o arquivo de novo.',
  'a signature for a leaf outside this escrow': 'Um arquivo traz uma assinatura de outro escrow. Peça o arquivo de novo.',
  'only 64-byte signatures (SIGHASH_DEFAULT) are accepted': 'Um arquivo traz uma assinatura em formato não aceito. Peça que assinem de novo por este assinador.',
  'a signature from a key outside its leaf': 'Um arquivo traz a assinatura de uma chave que não faz parte deste caminho. Peça o arquivo de novo.',
  'an invalid signature': 'Um arquivo traz uma assinatura inválida. Peça que assinem de novo.',
  'not enough signatures for this leaf': 'Ainda faltam assinaturas para esta saída.',
  'at least one output': 'Informe pelo menos um destino.',
  'bad output amount': 'Um valor de destino é inválido. Use um número inteiro de sats.',
  'output below dust': 'Um destino recebe menos do que o mínimo da rede. Aumente o valor.',
  'outputs exceed the escrow amount': 'Os destinos somam mais do que há no escrow. Diminua os valores.',
  'bad funded amount': 'O valor do depósito registrado é inválido. Registre o depósito de novo.',
  'bad funded outpoint': 'O depósito registrado é inválido. Registre o depósito de novo.',
  'unknown path': 'Escolha um caminho de saída da lista.',
  'a finite, positive fee-rate cap is required': 'O teto de taxa precisa ser um número maior que zero. Ajuste na tela principal.',
  'bad seed': 'As chaves deste assinador estão danificadas. Restaure pelas 24 palavras.',
  'the secret is 32 bytes': 'As chaves deste assinador estão danificadas. Restaure pelas 24 palavras.',

  // Vault
  'wrong password': 'Senha errada. Tente de novo.',
  'not a signer backup file': 'Este arquivo não é um backup do assinador.',
  'the backup does not match its fingerprint': 'O arquivo de backup está danificado. Use outra cópia ou as 24 palavras.',
  'backup key derivation too weak': 'Este arquivo de backup não tem a proteção mínima exigida. Use as 24 palavras.',
  'backup key derivation out of range': 'Este arquivo de backup tem um parâmetro fora do permitido. Use outra cópia ou as 24 palavras.',
  'another signer is already stored in this browser': 'Este navegador já guarda outro assinador. Use outro navegador ou perfil.',
  'password too short': 'A senha precisa ter pelo menos 8 caracteres.',
  'the stored secret is corrupt': 'O assinador guardado neste navegador está danificado. Restaure pelas 24 palavras.',
  // The request's public policy and PSBT, checked here before anything is shown
  'the internal key is not the version-2 H for these keys': 'A chave interna do escrow neste pedido não confere com as chaves. Não assine e avise quem enviou o pedido.',
  'the policy version does not follow from the keys': 'A versão da política neste pedido não confere com as chaves. Não assine e avise quem enviou o pedido.',
  'a version-2 policy is not a version-1 policy': 'A política neste pedido foi marcada com a versão errada. Não assine e avise quem enviou o pedido.',
  'unknown network': 'Este pedido de cadastro de chave está malformado. Não assine e avise quem enviou o pedido.',
  'escrowId required': 'Este pedido de cadastro de chave está malformado. Não assine e avise quem enviou o pedido.',
  'slot must be 0 or 2': 'Este pedido de cadastro de chave está malformado. Não assine e avise quem enviou o pedido.',
  'key must be 32-byte x-only hex': 'Este pedido de cadastro de chave está malformado. Não assine e avise quem enviou o pedido.',
  'challenge must be 32-byte hex': 'Este pedido de cadastro de chave está malformado. Não assine e avise quem enviou o pedido.',
  'bad key origin': 'A origem da chave neste pedido está malformada. Não assine e avise quem enviou o pedido.',
  'payload version 2 is for key registration only': 'Este pedido usa um formato que só vale para cadastrar chaves. Não assine e avise quem enviou o pedido.',
  'a public policy spends here only in version 2': 'Esta política não serve para montar este gasto. Não assine e avise quem enviou o pedido.',
  'this policy is not built from leaf keys': 'Esta política não é do cadastro sem chave de conta. Não registre e avise quem enviou.',
  'this is not a key registration request': 'Este pedido não é de cadastro de chave. Não assine e avise quem enviou o pedido.',
  'your key is not at this role and slot in this escrow': 'A chave pedida não é a sua para este papel neste escrow. Não assine e avise quem enviou o pedido.',
  'a version-3 file is for a version-2 policy': 'Este arquivo de recuperação não é do tipo certo para este escrow. Use o arquivo baixado para ele.',
  'the internal key is not the unspendable H': 'A chave interna do escrow neste pedido não é a que ninguém consegue gastar. Não assine e avise quem enviou o pedido.',
  'ten x-only keys are required': 'A política do escrow neste pedido está incompleta. Não assine; peça o pedido de novo.',
  'the leaf keys must differ': 'A política do escrow neste pedido repete uma chave. Não assine e avise quem enviou o pedido.',
  'the policy is for another network': 'Este pedido é de outra rede. Não assine; confira se abriu o assinador certo.',
  'a leaf does not follow from the keys': 'A política do escrow neste pedido não confere com as chaves. Não assine e avise quem enviou o pedido.',
  'the escrow output is not the one already committed': 'O endereço do escrow neste pedido não é o combinado. Não assine e avise quem enviou o pedido.',
  'no usable fee estimate': 'Não foi possível calcular a taxa de mineração. Tente de novo mais tarde.',
  'not a PSBT': 'O pedido não traz uma transação válida. Não assine; peça o pedido de novo.',
  'the PSBT is not the transaction of this decision': 'A transação do pedido não é a desta decisão. Não assine e avise quem enviou o pedido.',
  'exactly one input': 'A transação do pedido gasta mais de um depósito. Não assine e avise quem enviou o pedido.',
  'the input is not the funded outpoint': 'A transação do pedido não gasta o depósito deste escrow. Não assine e avise quem enviou o pedido.',
  "the input is not this escrow's funded output": 'A transação do pedido não gasta o depósito deste escrow. Não assine e avise quem enviou o pedido.',
  'unexpected locktime or sequence': 'A transação do pedido tem uma trava de tempo inesperada. Não assine e avise quem enviou o pedido.',
  'the PSBT offers another leaf than the decided path': 'A transação do pedido usa outro caminho de saída que não o decidido. Não assine e avise quem enviou o pedido.',
  'bad outputs': 'As saídas da transação do pedido são inválidas. Não assine e avise quem enviou o pedido.',
  // Requests from the Market (cooperative release)
  'this is not a proof request': 'Este pedido não é uma prova. Não assine e avise quem enviou o pedido.',
  'your key is not at this role in this escrow': 'A sua chave não está no papel que o pedido pede neste escrow. Confira se abriu o pedido no assinador certo.',
  'this request already carries a signature': 'Este pedido já vem assinado. Não assine e peça o pedido de novo.',
  'this version signs a cooperative release only': 'Este assinador, nesta versão, só assina a liberação feita pelas duas partes juntas. Não assine por aqui; avise quem enviou o pedido.',
  'your key is not a party in this escrow': 'A sua chave não é de nenhuma das partes deste escrow. Confira se abriu o pedido no assinador certo.',
  'this request is for another escrow than the one registered here': 'Este pedido é de outro escrow que não o registrado aqui. Não assine e avise quem enviou o pedido.',
  'the miner fee is above the cap set in this signer': 'A taxa de mineração passa do teto deste assinador. Não assine; peça um pedido com taxa menor, ou suba o teto na tela principal se concordar.',
  'fee cap out of range': 'O teto de taxa precisa ser um número entre 1 e 10.000 sat/vB.',
}

const PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^miner fee (\d+) is above the cap of ([\d.]+) sat\/vB$/, (m) => `A taxa de mineração (${m[1]} sats) passa do teto deste assinador (${m[2]} sat/vB). Diminua a taxa, ou suba o teto na tela principal se você concordar.`],
  [/^the file is for (\w+), not (\w+)$/, (m) => `O arquivo de recuperação é da rede ${m[1]}, e este assinador é da rede ${m[2]}. Use o assinador da rede certa.`],
  [/^a (RELEASE|REFUND) pays the (buyer|seller), not the (\w+)$/, () => 'O tipo do pedido não bate com quem recebe o pagamento. Não assine e avise quem enviou o pedido.'],
  [/^the payout address was not authorized by the (buyer|seller) for this deposit$/, (m) => `O endereço de recebimento não foi assinado pelo ${m[1] === 'buyer' ? 'comprador' : 'vendedor'} para este depósito. Não assine e avise quem enviou o pedido.`],
  [/^the spend pays someone other than the (buyer|seller)'s authorized address$/, (m) => `O pagamento vai para outro endereço que não o assinado pelo ${m[1] === 'buyer' ? 'comprador' : 'vendedor'}. Não assine e avise quem enviou o pedido.`],
  [/^bad origin for /, () => 'A origem de uma chave é inválida. Peça o pedido de novo.'],
]

/** The refusal to show, in Portuguese, from an error or an SDK reason. */
export function refusal(e: unknown): string {
  const raw = String((e as Error)?.message ?? e).trim()
  const msg = raw.replace(/^(gen2 [a-z ]+: )+/, '')
  const fixed = FIXED[msg]
  if (fixed) return `Recusado. ${fixed}`
  for (const [re, f] of PATTERNS) { const m = msg.match(re); if (m) return `Recusado. ${f(m)}` }
  // Address decoding and other library refusals.
  if (/no matching Script|Invalid checksum|has an invalid prefix|Mixed-case|Unknown letter|too short|too long/i.test(msg)) return `Recusado. Um endereço de destino é inválido ou não é desta rede. Confira o endereço. (detalhe técnico: ${msg})`
  return `Recusado por uma verificação de segurança. Confira os dados e tente de novo; se continuar, não assine e avise quem enviou o pedido. (detalhe técnico: ${msg})`
}

/** Every fixed English refusal this table covers (for the test that keeps it complete). */
export const KNOWN_REFUSALS = Object.keys(FIXED)
