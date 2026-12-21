// In-process connective wrapper. The original application does not call this
// function by default. No new endpoint or automatic commissioning.
import {createCurrentTechnicalReviewPilot} from './current-technical-review-pilot.mjs'
import {createExistingOfficialWitnessVerifier} from './current-official-witness.mjs'

export function prepareCurrentTechnicalReviewHost({
  baseAuthority,config,observerPublicKey,officialBinary,authorizationStillValid,clock=Date.now,
}={}) {
  if(config?.enabled!==true)return null
  if(!baseAuthority||typeof baseAuthority.checkScope!=='function'||
    typeof baseAuthority.checkCurrentDelivery!=='function'||typeof authorizationStillValid!=='function'||
    officialBinary?.codeSha256!==config.officialCodeSha256)throw Error('PILOT_EXISTING_WITNESS_AND_SCOPE_REQUIRED')
  const witness=createExistingOfficialWitnessVerifier({observerPublicKey,officialBinary,clock})
  let inner=null
  const receiptFlowAuthority = Object.freeze({...baseAuthority,
    verifyObservation:token=>inner?inner.verifyObservation(token):baseAuthority.verifyObservation?.(token),
    isAssigned:f=>inner?inner.isAssigned(f):f?.authorityId===config.pilotId?false:baseAuthority.isAssigned?.(f)===true,
  })
  let connected=false
  return Object.freeze({
    receiptFlowAuthority,
    connect(app) {
      if(connected||!app?.store?.db||typeof app.getReceiptFlowTechnicalContext!=='function'||
         typeof app.observeReceiptFlow!=='function')throw Error('PILOT_CONTROL_TOWER_HOST_REQUIRED')
      const pilot=createCurrentTechnicalReviewPilot({db:app.store.db,config,
        readCurrent:id=>app.getReceiptFlowTechnicalContext(id),submit:token=>app.observeReceiptFlow(token),
        isAuthorized:authorizationStillValid,now:clock,...witness})
      inner=pilot.decorateAuthority(baseAuthority)
      connected=true
      // Do not expose this capability object over HTTP, WK, MCP, or the SSE bus.
      return Object.freeze({
        approve:pilot.approve,bindExistingOperation:pilot.bindExistingOperation,
        started:pilot.started,measured:pilot.measured,decided:pilot.decided,status:pilot.status
      })
    },
  })
}

