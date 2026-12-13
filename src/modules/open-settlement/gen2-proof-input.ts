// A proof a participant's signer returns as its signed proof PSBT, read at the route before the usual verification.
import * as bitcoin from 'bitcoinjs-lib'
import { ValidationError } from '../../common/errors'

/**
 * The signature in a signer's signed proof (possession or payout address): its one script-path signature. Only read
 * here; the proof is then verified exactly as a bare signature is, against the text the node issued.
 */
export function gen2ProofSignature(signedPsbt: string): string {
  let sigs: { signature: Uint8Array }[] | undefined
  try {
    sigs = bitcoin.Psbt.fromBase64(String(signedPsbt)).data.inputs[0]?.tapScriptSig
  } catch {
    throw new ValidationError('The signed proof is not a readable PSBT.')
  }
  if (sigs?.length !== 1 || sigs[0].signature.length !== 64) throw new ValidationError('A signed proof carries exactly one signature.')
  return Buffer.from(sigs[0].signature).toString('hex')
}
