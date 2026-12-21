// Verification side only. The paired private key belongs to the existing,
// trusted App Server host observing its own operation, not to browser JS,
// model text, or a temporary whole-home agent credential. No launch/network.
import { createHash,createPublicKey,verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { realpathSync,readFileSync } from 'node:fs'
import { reviewPilotGrantBytes } from './current-technical-review-pilot.mjs'

const CODEX='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const REQUIREMENT='=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"'
const fmt='raya/current-official-transport-observation/v1'
const hash=x=>createHash('sha256').update(x).digest('hex')
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const kinds=new Set(['openai-official-app-server-owned-stdio','verifier-process-started','verifier-process-exited','official-turn-completed'])
export function describeInstalledOfficialCodex() {
  if(process.platform!=='darwin'||realpathSync(CODEX)!==CODEX) return null
  try {
    // Read only. This checks the installed file's actual signature. It does
    // not run Codex, read profile credentials or authenticate an App session.
    execFileSync('/usr/bin/codesign',['--verify','--strict','-R',REQUIREMENT,CODEX],
      {timeout:12000,stdio:'ignore'})
    return Object.freeze({path:CODEX,teamId:'2DC432GLL2',codeSha256:hash(readFileSync(CODEX))})
  }catch{return null}
}
export const officialObservationBytes=o=>reviewPilotGrantBytes({domain:fmt,observation:o})
export function createExistingOfficialWitnessVerifier({observerPublicKey,officialBinary,clock=Date.now}={}) {
  if(!officialBinary||officialBinary.teamId!=='2DC432GLL2'||officialBinary.path!==CODEX||
     !hex(officialBinary.codeSha256))throw Error('PILOT_OFFICIAL_BINARY_NOT_PINNED')
  const pub=createPublicKey(observerPublicKey)
  if(pub.asymmetricKeyType!=='ed25519')throw Error('PILOT_OFFICIAL_WITNESS_KEY_REQUIRED')
  function accepted(envelope,mode) {
    if(!envelope||Object.keys(envelope).length!==2||!Object.hasOwn(envelope,'observation')||
       !Object.hasOwn(envelope,'signature')||typeof envelope.signature!=='string'||
       !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature))return null
    const o=envelope.observation
    if(!o||!kinds.has(o.kind)||o.teamId!==officialBinary.teamId||o.codeSha256!==officialBinary.codeSha256||
       (o.kind==='openai-official-app-server-owned-stdio')!==(mode==='transport')||
       !Number.isFinite(Date.parse(o.at))||Date.parse(o.at)>clock()+1000||clock()-Date.parse(o.at)>30_000) return null
    const bytes=officialObservationBytes(o)
    if(bytes.length>16_384)return null
    const s=Buffer.from(envelope.signature,'base64url')
    if(s.toString('base64url')!==envelope.signature||!verify(null,bytes,pub,s))return null
    return {...o,verified:true}
  }
  return Object.freeze({verifyExistingTransport:x=>accepted(x,'transport'),verifyWitness:x=>accepted(x,'evidence')})
}

