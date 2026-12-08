/**
 * Dev-only (see App.tsx): one Sails Console interface per role (#885), each at its own address and with no way to
 * the others. Example data only; nothing reads or writes.
 */
import { useState } from 'react'
import { useParams } from 'react-router'
import { PageHeader } from '../../components/layout/PageHeader'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { CopyButton } from '../../components/ui/CopyButton'
import { StatStrip } from '../../components/ui/StatStrip'
import { StepFlow } from '../../components/ui/StepFlow'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tabs, tabPanelProps } from '../../components/ui/tabs'
import { explorerTxUrl } from '../../lib/explorerLinks'
import { csv, download } from '../../lib/tradeRecord'
import { CONSOLE_ROLES, STAGES, type Block, type Cell, type Entry, type Tone } from './consoleExample'

const TONE: Record<Tone, string> = {
  ok: 'bg-brand-success-bg text-brand-success-fg',
  wait: 'bg-brand-warning-bg text-brand-warning-fg',
  info: 'bg-brand-info-bg text-brand-info-fg',
  bad: 'bg-brand-danger-bg text-brand-danger-fg',
}

const cell = (value: Cell) => (typeof value === 'string' ? value : <Badge className={TONE[value.tone]}>{value.text}</Badge>)

const NETWORK_NAME: Record<string, string> = { bitcoin: 'Bitcoin', ethereum: 'Ethereum', tron: 'TRON' }

const day = (iso: string) => iso.split('-').reverse().join('/')

// One place for what a line says, so the screen, the receipt and the CSV never differ.
const entryRows = (e: Entry): [string, Cell][] => [
  ['Data', day(e.date)], ...(e.origin ? [['Origem', e.origin] as [string, string]] : []), ['Valor', `${e.amount} ${e.asset}`],
  ['Rede', NETWORK_NAME[e.network] ?? e.network], ['Status', e.status], ['ID interno', e.id],
  ...(e.batch ? [['Lote', `${e.batch} (total ${e.batchTotal} ${e.asset})`] as [string, string]] : []),
  ...(e.todo ? [['O que fazer', e.todo] as [string, string]] : []),
]
const plain = (value: Cell) => (typeof value === 'string' ? value : value.text)

const saveReceipt = (e: Entry) =>
  download(`sails-${e.id}.txt`, ['Dados simulados', e.type, ...entryRows(e).map(([l, v]) => `${l}: ${plain(v)}`), `TXID: ${e.txid}`].join('\n'), 'text/plain;charset=utf-8')

const saveCsv = (entries: Entry[]) =>
  download('sails-extrato-exemplo.csv', csv([
    ['ID interno', 'Data', 'Tipo', 'Origem', 'Valor', 'Ativo', 'Rede', 'Status', 'Lote', 'TXID'],
    ...entries.map((e) => [e.id, day(e.date), e.type, e.origin ?? '', e.amount, e.asset, e.network, plain(e.status), e.batch ?? '', e.txid ?? '']),
  ]), 'text/csv;charset=utf-8')

// A list, not a nine-column table: it has to fit a phone.
function StatementEntry({ entry: e }: { entry: Entry }) {
  const url = explorerTxUrl(e.network, e.txid)
  return (
    <li className="border-t border-brand-border pt-3 first:border-t-0 first:pt-0">
      <h3 className="text-body-sm font-semibold">{e.type}</h3>
      <dl className="mt-1 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-1">
        {entryRows(e).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-body-sm text-brand-text-secondary">{label}</dt>
            <dd className="break-words text-body-sm">{cell(value)}</dd>
          </div>
        ))}
        {e.txid && (
          <div className="contents">
            <dt className="text-body-sm text-brand-text-secondary">TXID</dt>
            <dd className="break-all font-mono text-body-sm">{e.txid}</dd>
          </div>
        )}
      </dl>
      <details className="mt-2">
        <summary className="min-h-9 touch:min-h-11 cursor-pointer text-body-sm underline">Linha do tempo</summary>
        <ol className="mt-1 grid gap-1 text-body-sm">
          {STAGES.map((name, i) => (
            // Only the entry has a date here: no date is invented for the later steps.
            <li key={name} className={i <= e.stage ? '' : 'text-brand-text-muted'}>
              {name}: {i === 0 ? day(e.date) : i <= e.stage ? 'feito' : 'pendente'}
              {i === 1 && e.batch && ` (${e.batch})`}
            </li>
          ))}
        </ol>
      </details>
      {e.txid && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <CopyButton value={e.txid} label="Copiar TXID" ariaLabel={`Copiar TXID de ${e.id}`} className="min-h-9 touch:min-h-11 px-3" />
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Ver na blockchain: ${e.id}`} className="inline-flex min-h-9 touch:min-h-11 items-center text-body-sm underline">
              Ver na blockchain
            </a>
          )}
          <Button variant="outline" onClick={() => saveReceipt(e)} aria-label={`Baixar recibo de ${e.id}`} className="touch:min-h-11">Baixar recibo</Button>
        </div>
      )}
    </li>
  )
}

const ALL = 'todos'

function Choice({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="text-body-sm text-brand-text-secondary">
      <span aria-hidden="true">{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="min-w-40"><SelectValue /></SelectTrigger>
        <SelectContent>{[[ALL, 'Todos'], ...options].map(([v, text]) => <SelectItem key={v} value={v}>{text}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  )
}

// The CSV saves what the filters show.
function Statement({ entries, note }: { entries: Entry[]; note: string }) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [network, setNetwork] = useState(ALL)
  const [stage, setStage] = useState(ALL)
  const shown = entries.filter((e) => (!from || e.date >= from) && (!to || e.date <= to)
    && (network === ALL || e.network === network) && (stage === ALL || String(e.stage) === stage))
  const networks = [...new Set(entries.map((e) => e.network))]
  return (
    <>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <label className="text-body-sm text-brand-text-secondary">De<Input type="date" value={from} onChange={(ev) => setFrom(ev.target.value)} /></label>
        <label className="text-body-sm text-brand-text-secondary">Até<Input type="date" value={to} onChange={(ev) => setTo(ev.target.value)} /></label>
        <Choice label="Rede" value={network} onChange={setNetwork} options={networks.map((n) => [n, NETWORK_NAME[n] ?? n])} />
        <Choice label="Status" value={stage} onChange={setStage} options={STAGES.map((name, i) => [String(i), name])} />
      </div>
      <p role="status" className="sr-only">{shown.length} lançamentos</p>
      {shown.length === 0
        ? <p role="status" className="mt-3 text-body-sm">Nenhum lançamento com esses filtros.</p>
        : <ul className="mt-3 grid gap-3">{shown.map((e) => <StatementEntry key={e.id} entry={e} />)}</ul>}
      <p className="mt-3 text-body-sm text-brand-text-secondary">{note}</p>
      <Button variant="outline" disabled={shown.length === 0} onClick={() => saveCsv(shown)} className="mt-3 touch:min-h-11">Baixar CSV (exemplo)</Button>
    </>
  )
}

function BlockView({ block }: { block: Block }) {
  if (block.kind === 'stats') return <StatStrip items={block.items.map(([label, value]) => ({ label, value }))} />
  return (
    <Card className="p-4">
      <h2 className="text-headline">{block.title}</h2>
      {block.kind === 'steps' && (
        <StepFlow className="mt-2" label={`Passo ${block.current + 1} de ${block.steps.length}: ${block.steps[block.current]}`} steps={block.steps.map((label, i) => ({ label, yours: i === block.current }))} />
      )}
      {block.kind === 'statement' ? (
        <Statement entries={block.entries} note={block.note} />
      ) : block.kind === 'table' ? (
        <div className="mt-2 overflow-x-auto" tabIndex={0} role="region" aria-label={block.title}>
          <Table>
            <TableHeader><TableRow>{block.head.map((h) => <TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader>
            <TableBody>
              {block.rows.map((row, i) => <TableRow key={i}>{row.map((c, j) => <TableCell key={j}>{cell(c)}</TableCell>)}</TableRow>)}
            </TableBody>
          </Table>
        </div>
      ) : (
        <>
          {block.kind === 'facts' && block.items.length > 0 && (
            <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[12rem_minmax(0,1fr)]">
              {block.items.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-body-sm text-brand-text-secondary">{label}</dt>
                  <dd className="break-words text-body-sm">{cell(value)}</dd>
                </div>
              ))}
            </dl>
          )}
          {block.note && <p className="mt-2 text-body-sm text-brand-text-secondary">{block.note}</p>}
          {block.actions && (
            // Disabled: this preview never acts (the downloads above only save the example data).
            <div className="mt-3 flex flex-wrap gap-2">{block.actions.map((a) => <Button key={a} variant="outline" disabled>{a}</Button>)}</div>
          )}
        </>
      )}
    </Card>
  )
}

export function ConsolePreview() {
  const { roleId } = useParams()
  const [screenId, setScreenId] = useState('')
  const role = CONSOLE_ROLES.find((r) => r.id === roleId)
  if (!role) return <main className="p-6 text-body-sm">Interface inexistente.</main>
  const screen = role.screens.find((s) => s.id === screenId) ?? role.screens[0]
  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-6">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        Pré-visualização de desenvolvimento: dados simulados. Nada aqui lê, grava ou paga.
      </div>
      <p className="mb-2 text-caption text-brand-text-muted">Sails Console</p>
      <PageHeader title={role.label} meta={role.lead} />
      <Tabs className="overflow-x-auto overflow-y-hidden" idBase="console" label={`Telas: ${role.label}`} items={role.screens.map((s) => ({ value: s.id, label: s.label }))} value={screen.id} onChange={setScreenId} />
      <div {...tabPanelProps('console', screen.id)} className="mt-4 grid grid-cols-1 gap-4">
        {screen.blocks.map((block, i) => <BlockView key={i} block={block} />)}
        <Card className="border-dashed p-4">
          <h2 className="text-headline">Código que falta ({role.issue})</h2>
          <p className="mt-1 text-body-sm text-brand-text-secondary">Já existe: {screen.has}</p>
          <ul className="mt-2 list-disc pl-5 text-body-sm">{screen.missing.map((m) => <li key={m}>{m}</li>)}</ul>
        </Card>
      </div>
    </main>
  )
}
