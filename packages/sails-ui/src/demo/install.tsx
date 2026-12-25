/** DEV-ONLY entry point: main.tsx imports this behind `import.meta.env.DEV`. */
import { demoRequested, installDemoBackend } from './demoBackend'

export function installDemoIfRequested() {
  if (demoRequested()) installDemoBackend()
}
