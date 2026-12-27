import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { registerBitcoinEscrowChain } from '@satsails/p2p-trading-sdk/bitcoin'
// Self-hosted fonts (no request to Google Fonts): the weights index.css uses.
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './index.css'

async function start() {
  // Bitcoin escrows are signed outside this page: the SDK checks their signing requests and responses on the 'bitcoin' chain.
  registerBitcoinEscrowChain()
  // Dev-only demo mode (?demo=1): import.meta.env.DEV is statically false in production builds, so Rollup drops this chunk.
  if (import.meta.env.DEV) (await import('./demo/install')).installDemoIfRequested()
  // Dev-only typography study (?type=inter|geist|plex|current); same DEV gate.
  if (import.meta.env.DEV) (await import('./dev/typeStudy')).installTypeStudyIfRequested()
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  )
}

void start()
