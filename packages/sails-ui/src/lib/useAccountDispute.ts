import { useEffect, useState } from 'react'
import { sailsClient } from './sailsClient'
import { loadDisputeFields, type DisputeFields } from './reputation'

/** The node's dispute fields for an account (the signed-in user's own object does not carry them); null while loading. */
export function useAccountDispute(userId: string | undefined): DisputeFields | null {
  const [fields, setFields] = useState<{ id: string; f: DisputeFields } | null>(null)
  useEffect(() => {
    if (!userId) return
    let cancelled = false
    void loadDisputeFields((id) => sailsClient.reputation.get(id), userId).then((f) => { if (!cancelled) setFields({ id: userId, f }) })
    return () => { cancelled = true }
  }, [userId])
  return fields && fields.id === userId ? fields.f : null
}
