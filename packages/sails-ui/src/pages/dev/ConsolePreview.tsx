/** Dev-only (see App.tsx): the Sails Console views per role (#885), example data only. Nothing reads or writes. */
import { useState } from 'react'
import { Page, PageHeader } from '../../components/layout/PageHeader'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { FilterChip } from '../../components/ui/filter-chip'
import { StatStrip } from '../../components/ui/StatStrip'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tabs, tabPanelProps } from '../../components/ui/tabs'
import { CONSOLE_ROLES, type Block, type Cell, type Tone } from './consoleExample'

const TONE: Record<Tone, string> = {
  ok: 'bg-brand-success-bg text-brand-success-fg',
  wait: 'bg-brand-warning-bg text-brand-warning-fg',
  info: 'bg-brand-info-bg text-brand-info-fg',
  bad: 'bg-brand-danger-bg text-brand-danger-fg',
}

const cell = (value: Cell) => (typeof value === 'string' ? value : <Badge className={TONE[value.tone]}>{value.text}</Badge>)

function BlockView({ block }: { block: Block }) {
  if (block.kind === 'stats') return <StatStrip items={block.items.map(([label, value]) => ({ label, value }))} />
  return (
    <Card className="p-4">
      <h2 className="text-headline">{block.title}</h2>
      {block.kind === 'table' ? (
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
          {block.items.length > 0 && (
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
            // Disabled: this preview never acts.
            <div className="mt-3 flex flex-wrap gap-2">{block.actions.map((a) => <Button key={a} variant="outline" disabled>{a}</Button>)}</div>
          )}
        </>
      )}
    </Card>
  )
}

export function ConsolePreview() {
  const [roleId, setRoleId] = useState(CONSOLE_ROLES[0].id)
  const [screenId, setScreenId] = useState(CONSOLE_ROLES[0].screens[0].id)
  const role = CONSOLE_ROLES.find((r) => r.id === roleId) ?? CONSOLE_ROLES[0]
  const screen = role.screens.find((s) => s.id === screenId) ?? role.screens[0]
  return (
    <Page width="detail">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        Pré-visualização de desenvolvimento: dados simulados. Nada aqui lê, grava ou paga.
      </div>
      <PageHeader title="Sails Console" meta={role.lead} />
      <div role="group" aria-label="Visão" className="mb-3 flex flex-wrap gap-2">
        {CONSOLE_ROLES.map((r) => (
          <FilterChip key={r.id} label={r.label} selected={r.id === role.id} onToggle={() => { setRoleId(r.id); setScreenId(r.screens[0].id) }} />
        ))}
      </div>
      <Tabs className="overflow-x-auto overflow-y-hidden" idBase="console" label={`Telas: ${role.label}`} items={role.screens.map((s) => ({ value: s.id, label: s.label }))} value={screen.id} onChange={setScreenId} />
      <div {...tabPanelProps('console', screen.id)} className="mt-4 grid grid-cols-1 gap-4">
        {screen.blocks.map((block, i) => <BlockView key={i} block={block} />)}
        <Card className="border-dashed p-4">
          <h2 className="text-headline">Código que falta ({role.issue})</h2>
          <p className="mt-1 text-body-sm text-brand-text-secondary">Já existe: {screen.has}</p>
          <ul className="mt-2 list-disc pl-5 text-body-sm">{screen.missing.map((m) => <li key={m}>{m}</li>)}</ul>
        </Card>
      </div>
    </Page>
  )
}
