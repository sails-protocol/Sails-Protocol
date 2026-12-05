# Política de Privacidade — Interfaces operadas pelo Sails

**Candidato à revisão v0.8 — não vigente.** Controlador: [razão social, endereço, jurisdição e contato de privacidade pendentes]. Data de vigência: [pendente]. Este aviso deve ser reconciliado com a implantação efetiva antes da publicação.

## 1. Escopo e responsabilidade
Este aviso descreve informações pessoais tratadas em conexão com os serviços operados pelo controlador identificado. Carteiras, nós, árbitros e provedores de pagamento independentes podem ter responsabilidades e avisos próprios, conforme suas atividades efetivas. Este aviso não rege todas as implementações do software Sails de código aberto nem todos os registros blockchain mantidos independentemente.

## 2. Informações e fontes
Conforme os serviços habilitados, as informações podem incluir:
- Informações fornecidas por você: dados públicos de identidade, ofertas, instruções de pagamento, comunicações, solicitações de suporte e evidências de disputas.
- Informações geradas durante o uso: identificadores de participantes e pares, registros de autenticação e segurança, estados de negociação e escrow, assinaturas, hashes de contas de pagamento, registros temporais e indicadores de reputação ou atestação.
- Informações de contrapartes, provedores e redes públicas: informações de pagamento ou liquidação, endereços públicos, identificadores de transações e registros públicos de blockchain.

A projeção pública de identidade na implementação de referência inclui ID do participante, chave pública, nome de exibição, Peer ID e estado de verificação. A projeção de conta de pagamento pode incluir hash determinístico, método, estado e datas de atestação, negociações concluídas, chargebacks e limite calculado de negociação. Esses identificadores e hashes podem ser associados a pessoas e não são necessariamente anônimos. Confirme os endpoints habilitados e campos obrigatórios e opcionais antes da vigência.

## 3. Finalidades e bases legais
As informações são utilizadas conforme necessário para prestar e proteger os serviços aplicáveis, coordenar transações, autenticar participantes, auxiliar na resolução de disputas, responder a solicitações e cumprir obrigações legais. Quando exigido por lei, o tratamento deve ter base legal adequada, como necessidade contratual, obrigação legal, legítimo interesse sujeito a ponderação ou consentimento válido para finalidades específicas. O controlador deve confirmar a base de cada finalidade efetiva; aceitar este aviso não constitui consentimento genérico.

## 4. Comunicações e evidências de disputas
Mensagens de negociação podem ser armazenadas e retransmitidas com informações de remetente, negociação, tipo e horário. Na UI de referência examinada, a criptografia de texto é opcional e desativada por padrão; criptografar conteúdo não oculta todos os metadados. Não presuma que toda mensagem ou anexo possui criptografia ponta a ponta. O endpoint de histórico examinado verifica a participação na negociação, enquanto o endpoint de detalhes de disputa permite acesso às partes e ao árbitro designado. Esses controles não garantem confidencialidade universal. Envie apenas evidências relevantes e evite informações sensíveis ou de terceiros desnecessárias.

## 5. Armazenamento no dispositivo e autenticação
A interface de navegador de referência protege chaves de identidade persistidas localmente com criptografia derivada de senha; chaves desbloqueadas ficam disponíveis em memória. Dispositivos comprometidos ou scripts maliciosos ainda podem expor informações. O SDK de referência mantém credenciais de sessão em memória; integrações independentes podem diferir. Nunca compartilhe frases de recuperação ou chaves privadas com o suporte. O aviso final deve identificar cookies, armazenamento local, rastreamento, duração das sessões e controles opcionais efetivos. Funcionalidades demonstrativas não comprovam serviços de identidade, backup ou recuperação implantados.

## 6. Destinatários e registros públicos
Informações podem ser divulgadas a contrapartes, árbitros designados, provedores de infraestrutura e serviços ou autoridades competentes quando necessário e legal. Registros públicos de descoberta e blockchain podem ser visíveis a terceiros e replicados independentemente. Instruções de pagamento e evidências de disputa exigem restrições de acesso apropriadas. Provedores e controladores independentes devem ser identificados conforme suas funções efetivas. O controlador deve confirmar práticas de publicidade, venda e compartilhamento antes de formular promessas categóricas.

## 7. Retenção e exclusão
O controlador deve conservar informações apenas pelo período necessário à finalidade pertinente, às obrigações legais aplicáveis e às necessidades legítimas de disputas ou segurança. Os prazos ou critérios efetivos por categoria, incluindo backups, logs e evidências, devem ser confirmados antes da vigência. Excluir dados controlados pelo operador não elimina necessariamente registros públicos de blockchain ou cópias mantidas independentemente.

## 8. Tratamento internacional e salvaguardas
Regiões de hospedagem, destinatários, transferências internacionais e salvaguardas aplicáveis devem ser confirmados e divulgados. O controlador deve utilizar proteções organizacionais e técnicas adequadas; os controles de logs de referência ocultam determinados campos de credenciais, mas não garantem a exclusão de todas as informações sensíveis. Nenhuma medida elimina todo risco.

## 9. Seus direitos
Conforme a legislação aplicável, você pode solicitar acesso, correção, exclusão, portabilidade, restrição, oposição, retirada de consentimento ou optar pela exclusão de determinados tratamentos, e apresentar reclamação à autoridade competente. Solicitações podem exigir verificação proporcional de identidade e estão sujeitas a exceções legais. O controlador deve publicar um canal funcional para solicitações e os procedimentos aplicáveis de resposta e recurso. Registros públicos ou sob controle independente podem estar fora de sua autoridade de exclusão.

## 10. Crianças e alterações
Os requisitos de elegibilidade e privacidade de crianças devem ser confirmados para os mercados efetivamente atendidos. O controlador não deve coletar conscientemente informações de crianças em desacordo com a lei. Alterações materiais serão comunicadas conforme exigido; versões anteriores e datas de vigência serão preservadas.

## 11. Contato
Controlador, contato para solicitações de privacidade e data de vigência: [confirmação pendente]. Consulte os Termos de Uso e a Divulgação de Riscos.

## 12. Transparência adicional — revisão v0.8 (05/12/2026)

A implementação de referência utiliza identidade por chave pública em vez de exigir cadastro tradicional por e-mail. Isso não impede o fornecimento de dados pessoais em instruções de pagamento, chat ou provas. O campo livre de pagamento pode conter chave PIX (inclusive CPF, telefone ou e-mail). Operadores autorizados com acesso ao banco podem ler mensagens não cifradas e outros campos legíveis. A cifra é opcional e desativada por padrão no cliente inspecionado; ativá-la não protege mensagens anteriores. O navegador de referência também cifra localmente sua chave privada de escrow; outras carteiras podem diferir.

Os critérios de retenção devem ser separados: identidade e reputação para participação e integridade referencial; ofertas e trades para execução, conciliação e auditoria lícita; chat comum para comunicação e disputas pertinentes; provas para disputas abertas, recursos e preservação legal; registros de segurança para investigar abuso; sessões e limites para janelas operacionais; backups para recuperação. O código inspecionado não comprova exclusão automática de conta nem expurgo geral. Eventos encadeados por hash podem conservar cópias de mensagens e limitar a eliminação. Prazos, bases legais e descarte permanecem pendentes; blockchain pública e cópias independentes podem persistir. IPs podem ser tratados em logs, contadores e alertas de segurança; confirmar retenção na hospedagem efetiva.

Fontes externas do cliente de referência podem revelar IP e dados técnicos do navegador ao Google; declarar até comprovar a remoção. Imagens externas, serviços de rede/RPC, armazenamento de provas e IA local opcional dependem de configuração. Se habilitada, a IA local pode tratar conteúdo legível; confirmar escopo, retenção, revisão e contestação. Não identificar empresa em constituição como controladora: confirmar operadores, finalidades, destinatários e contato de privacidade testado. Pedidos manuais de direitos não implicam exclusão automática ou integral. Não se solicita aceitação; revisão não vigente.
