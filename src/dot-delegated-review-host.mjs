// Private composition with the existing receiptFlow app factory. No HTTP
// route or global authority is added. Official Codex reviewer paths unchanged.
import {createDotDelegatedReviewChannel} from './dot-delegated-review-channel.mjs'
export function prepareDotDelegatedReviewHost({baseAuthority,config,mandateStillValid,clock=Date.now}={}){
 if(config?.enabled!==true)return null
 if(!baseAuthority?.checkScope||!baseAuthority?.checkCurrentDelivery||
    typeof mandateStillValid!=='function')throw Error('DOT_REVIEW_BASE_SCOPE_REQUIRED')
 let delegate=null
 let connected=false
 const receiptFlowAuthority=Object.freeze({...baseAuthority,
   verifyObservation:x=>delegate?delegate.verifyObservation(x):baseAuthority.verifyObservation?.(x),
   isAssigned:x=>delegate?delegate.isAssigned(x):x?.authorityId===config.authorityId?false:baseAuthority.isAssigned?.(x)===true,
 })
 return Object.freeze({receiptFlowAuthority,connect(app){
   if(connected||typeof app?.observeReceiptFlow!=='function'||typeof app?.getReceiptFlowTechnicalContext!=='function'||
      !app.store?.db)throw Error('DOT_REVIEW_PRIVATE_HOST_REQUIRED')
   const host=createDotDelegatedReviewChannel({config,db:app.store.db,submit:t=>app.observeReceiptFlow(t),
     readCurrent:r=>app.getReceiptFlowTechnicalContext(r),mandateStillValid,clock})
   delegate=host.extendAuthority(baseAuthority)
   connected=true
   return Object.freeze({reserve:host.reserve,start:host.start,conclude:host.conclude,status:host.status})
 }})
}

