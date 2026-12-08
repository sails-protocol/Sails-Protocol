/**
 * Wiring map (PO, 2026-11-22): the team's checklist of what is not wired to the backend yet. One entry per
 * LOOSE_WIRES item (the Record type makes a missing one a TypeScript error). The demo is a complete working
 * simulation of the Day 0 product; production stays honest ("Em breve" / "Em preparação", CTO 437).
 *
 * Statuses (PO): "Ligado ao backend" | "Simulado na demonstração" | "Fora do Day 0 (decisão do CTO)". A fourth one,
 * "Aviso na demonstração", is for items that would handle real secrets or money outside the app (a real wallet, a
 * real key export, a payout address) or that have no settlement rail: simulating them would mislead, so even the demo
 * shows an honest notice. Developer text (pt-BR), like the contracts in LOOSE_WIRES. Pure.
 */
import type { LooseWireId } from './looseWires'

export type WireStatus = 'wired' | 'simulated' | 'outOfDay0' | 'notice'
export type WireArea = 'Mercados' | 'Rede e nós' | 'Wallet e chaves' | 'Notificações' | 'Aparência e conta' | 'Market e ofertas' | 'Trade e disputas' | 'Serviços Satsails' | 'Ajuda e idioma'

export interface WireMeta {
  status: WireStatus
  /** Out-of-Day-0 items can still be simulated in the demo (labelled), so the whole flow can be walked. */
  simulatedInDemo: boolean
  area: WireArea
  /** Screen and where to find it. */
  where: string
  owner: string
}

const BACKEND = 'Principal / backend'
const SATSAILS = 'Satsails (serviço comercial)'
const sim = (area: WireArea, where: string, owner = BACKEND): WireMeta => ({ status: 'simulated', simulatedInDemo: true, area, where, owner })
const out = (area: WireArea, where: string, owner = BACKEND): WireMeta => ({ status: 'outOfDay0', simulatedInDemo: true, area, where, owner })
const notice = (area: WireArea, where: string): WireMeta => ({ status: 'notice', simulatedInDemo: false, area, where, owner: BACKEND })

export const WIRE_META: Readonly<Record<LooseWireId, WireMeta>> = {
  // Mercados (Market Spaces).
  marketDiscovery: sim('Mercados', 'Market → Mercados → Explorar mercados (Comunidades)'),
  marketMembership: sim('Mercados', 'Meus mercados; portal; página do mercado privado; Sair do mercado (membro)'),
  marketPortability: sim('Mercados', 'Meus mercados (rodapé)'),
  createMarket: sim('Mercados', 'Market → Mercados → Criar mercado'),
  marketBranding: sim('Mercados', 'Criar mercado (ícone, banner, capa); cartões e página do mercado'),
  marketInvite: sim('Mercados', 'Entrar com convite; página do mercado → Sobre → Convidar pessoas (código fictício copiável, Convidado aceita)'),
  marketInviteQr: sim('Mercados', 'Entrar com convite (QR Code)'),
  marketParticipationPrivacy: sim('Mercados', 'Configurações → Mercados'),
  marketPage: sim('Mercados', '/markets/:id; ofertas publicadas no mercado só aparecem nele · falta liquidity.discover({ marketId }) e publish({ marketId })'),
  marketEntryPolicy: sim('Mercados', 'Criar mercado (Regras de entrada); página do mercado → Entrar (etapa de KYC do operador e login social, simuladas; nenhum documento coletado)'),
  marketJoinRules: sim('Mercados', 'Página do mercado → Entrar → Regras do mercado'),
  marketJoinRequests: sim('Mercados', 'Página do mercado → Solicitar entrada; Sobre → Pedidos de entrada (administrador)'),
  marketActivity: sim('Mercados', 'Explorar → Comunidades (Mais ativas, entrada, ativos)'),
  marketSpaceTransfer: sim('Serviços Satsails', 'Meus mercados → Seu espaço → Transferir (identidade de destino, período de segurança de 7 dias)', 'Satsails (serviço comercial)'),
  marketModeration: sim('Mercados', 'Página do mercado → Conversas (fixar) e Sobre (remover citando a regra)'),
  marketIntentPost: sim('Mercados', 'Página do mercado → Chat do grupo → Publicar intenção'),
  marketDirectMessage: sim('Mercados', 'Página do mercado → Conversas privadas (resposta de exemplo da outra parte) · Day 0 (CTO 33)'),
  communities: sim('Mercados', 'Substituído por marketMembership (id mantido)'),
  // Day 0 (CTO 33, 2026-11-23): group chat, pre-trade private messages, the "Mercado ativo" badge and the managed node.
  marketGroupChat: sim('Mercados', 'Página do mercado → Chat do grupo (resposta de exemplo; só membros publicam) · Day 0 (CTO 33)'),
  marketVerification: sim('Mercados', 'Selo Mercado ativo: cartões e página do mercado · Day 0 (CTO 33)'),
  // Rede e nós.
  publicPrivateServers: sim('Rede e nós', 'Configurações → Rede e nós'),
  manualServer: sim('Rede e nós', 'Configurações → Rede e nós → Adicionar nó manualmente'),
  connectionDiagnostics: sim('Rede e nós', 'Configurações → Rede e nós → Avançado'),
  nodeCatalog: sim('Rede e nós', 'Configurações → Rede e nós → Avançado'),
  nodeStateSync: sim('Rede e nós', 'Configurações → Rede e nós → Avançado'),
  managedNode: sim('Serviços Satsails', 'Rede e nós (Onde um mercado pode rodar); Criar mercado (Onde o mercado roda) · Day 0 (CTO 33), modelo CTO 36', SATSAILS),
  merchantBadge: out('Market e ofertas', 'Perfil → Programa Merchant (Em breve); futuro selo nas ofertas · política global + elegibilidade comprovada'),
  merchantProgram: sim('Market e ofertas', 'Perfil → Programa Merchant (proposta; "Seu caminho" com os dados da demonstração); Criar mercado (nota) · proposta CTO 36, fora do Day 0'),
  marketDashboard: sim('Mercados', 'Página do mercado → Painel (quem administra); Meus mercados → Seu espaço → Ver painel · falta marketId nos trades e o endpoint de agregados'),
  personalStats: sim('Aparência e conta', 'Perfil → Minhas estatísticas · real: contagens e volume por ativo dos trades, tempo médio para liberar pelos eventos do escrow; falta histórico de reputação; a demonstração lê os trades do backend simulado'),
  spacePurchase: sim('Serviços Satsails', 'Criar mercado: escolha do tipo e "Revisar e pagar" (checkout simulado); /markets/space redireciona · fora do Day 0 (CTO 36)', SATSAILS),
  // Wallet e chaves: never simulated (real secrets or funds outside the app).
  satsailsWallet: notice('Wallet e chaves', 'Configurações → Wallet; Conectar wallet'),
  walletConnect: notice('Wallet e chaves', 'Configurações → Wallet; Conectar wallet'),
  defaultReceiveAddress: notice('Wallet e chaves', 'Configurações → Wallet'),
  keyBackup: notice('Wallet e chaves', 'Configurações → Segurança'),
  // Demo screens with no key material at all (BackupDemo.tsx); real mode "Em breve" until R0 (SDK) exists.
  keyBackupExport: sim('Wallet e chaves', 'Configurações → Segurança → Exportar backup · falta o R0 no SDK (decisão do CTO)'),
  keyBackupImport: sim('Wallet e chaves', 'Configurações → Segurança → Importar backup · falta o R0 no SDK (decisão do CTO)'),
  sessionLock: sim('Wallet e chaves', 'Configurações → Segurança'),
  // CTO 29 portable identity (2026-11-23): demo flows only; contracts pending the Principal and the GK.
  portableIdentity: sim('Wallet e chaves', 'Configurações → Identidade e recuperação (Ativar, Recuperar); Conectar wallet → Já usei o Sails em outro app ou aparelho · contrato pendente (Principal, GK)'),
  portableRecord: sim('Wallet e chaves', 'Recuperar minha identidade → resultado; Configurações → Identidade e recuperação → Dados sociais portáteis · contrato pendente (Principal, GK)'),
  groupMembershipStatus: sim('Mercados', 'Recuperar minha identidade → resultado (grupos) · contrato pendente (Principal, GK)'),
  marketOwnershipRecovery: sim('Mercados', 'Recuperar minha identidade → resultado (Seus mercados); Meus mercados (aviso ao dono, Contestar); página do mercado → Sobre · período de segurança mínimo de 7 dias, contrato pendente (Principal, GK)'),
  marketRecoveryAuthority: sim('Mercados', 'Criar mercado → Opções avançadas → Quem pode recuperar este mercado · contrato pendente (Principal, GK)'),
  escrowBackupPrompt: sim('Wallet e chaves', 'Trade com escrow aberto → Confira a recuperação da sua carteira · falta o contrato de assinatura externa'),
  savedContacts: sim('Wallet e chaves', 'Recuperar minha identidade → resultado; Configurações → Identidade e recuperação → Contatos · contrato pendente (Principal, GK)'),
  // Notificações.
  notifyTrades: sim('Notificações', 'Configurações → Notificações'),
  notifyChat: sim('Notificações', 'Configurações → Notificações'),
  notifyDisputes: sim('Notificações', 'Configurações → Notificações'),
  // Aparência e conta.
  displayCurrency: notice('Aparência e conta', 'Configurações → Aparência · "Em breve" também na demonstração: precisa de cotação com fonte (MF-05), e os preços seguem em USD'),
  otherCurrencies: notice('Market e ofertas', 'Seletor de moeda (filtro do Market, publicar oferta, Sails Agent) · só USD negocia; cada outra moeda é liberada quando o backend a demonstrar (CP093 D1, MF-01/V3)'),
  publicAvatar: sim('Aparência e conta', 'Perfil (baralho de avatares); Configurações → Aparência'),
  publicMemberSince: sim('Aparência e conta', 'Detalhe da oferta; Perfil'),
  // Market e ofertas.
  readRatings: sim('Market e ofertas', 'Lista do Market; detalhe da oferta; Perfil'),
  multiPaymentMethods: sim('Market e ofertas', 'Lista do Market; detalhe da oferta; publicar oferta'),
  assetCatalogPairs: notice('Market e ofertas', 'Seletor de ativo (publicar, filtro)'),
  // Trade e disputas.
  tradePaymentMethodChoice: sim('Trade e disputas', 'Detalhe da oferta → Forma de pagamento desta negociação (só na demonstração, com mais de um método); o trade mostra o método escolhido · openp2p.trade() sem método'),
  multisigRefundRound: sim('Trade e disputas', 'Trade MULTISIG, vendedor com fundos bloqueados → Cancelar e devolver (initiateRefund real; esta interface não assina a rodada: HOLD do Despacho 033)'),
  disputeAppealView: sim('Trade e disputas', 'Trade → disputa (contestação)'),
  // Ajuda e idioma.
  helpCenter: sim('Ajuda e idioma', 'Configurações → Ajuda e Sobre', 'Produto (conteúdo)'),
  language: { status: 'wired', simulatedInDemo: false, area: 'Ajuda e idioma', where: 'Configurações → Idioma', owner: 'UI (revisão nativa pendente)' },
}

export const WIRE_STATUS_LABEL: Readonly<Record<WireStatus, string>> = {
  wired: 'Ligado ao backend',
  simulated: 'Simulado na demonstração',
  outOfDay0: 'Fora do Day 0 (decisão do CTO)',
  notice: 'Aviso na demonstração (não simulado)',
}

export function wireCounts(meta: Readonly<Record<string, WireMeta>> = WIRE_META): Record<WireStatus, number> {
  const c: Record<WireStatus, number> = { wired: 0, simulated: 0, outOfDay0: 0, notice: 0 }
  for (const m of Object.values(meta)) c[m.status]++
  return c
}

/** In the demo a simulated wire shows "Simulado", never an unexplained "Em breve"; real mode always says "Em breve". */
export function plannedBadge(id: LooseWireId, demo: boolean): 'simulated' | 'soon' {
  return demo && WIRE_META[id].simulatedInDemo ? 'simulated' : 'soon'
}
