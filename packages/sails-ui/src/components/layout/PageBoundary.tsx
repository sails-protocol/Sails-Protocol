import { Component, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import { Button } from '../ui/button'
import { StateBlock } from '../ui/StateBlock'
import { t } from '../../i18n'

interface Props { path: string; children: ReactNode }
interface State { failed: boolean; stillOffline: boolean }

/**
 * Keeps the menu on screen when a page cannot open: its file did not download (connection lost, or a new version
 * replaced it) or it failed while rendering. Without it React removes the whole app and the screen stays blank.
 * Going to another page clears it. Trying again reloads the document, because React.lazy keeps a failed download.
 */
class Boundary extends Component<Props, State> {
  state: State = { failed: false, stillOffline: false }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true }
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.path !== this.props.path) this.setState({ failed: false, stillOffline: false })
  }

  retry = () => {
    // Reloading without a connection would swap this message for the browser's own error page.
    if (navigator.onLine === false) this.setState({ stillOffline: true })
    else window.location.reload()
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <StateBlock
        kind="error"
        title={t('common.pageFailed.title')}
        description={t(this.state.stillOffline ? 'common.pageFailed.offline' : 'common.pageFailed.body')}
        action={<Button onClick={this.retry} className="min-h-10 touch:min-h-11 px-4">{t('common.pageFailed.reload')}</Button>}
      />
    )
  }
}

export function PageBoundary({ children }: { children: ReactNode }) {
  return <Boundary path={useLocation().pathname}>{children}</Boundary>
}
