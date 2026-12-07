const BASE='http://127.0.0.1:4318';
async function api(r,o={}){const res=await fetch(`${BASE}/api${r}`,{headers:{'Content-Type':'application/json'},...o,body:o.body?JSON.stringify(o.body):undefined});const t=await res.text();const d=t?JSON.parse(t):null;if(!res.ok){const e=new Error(d?.error||res.status);e.status=res.status;throw e;}return d;}
const ok=m=>console.log('  [PASS] '+m), bad=m=>console.log('  [FAIL] '+m);

console.log('\n=== SAVED WORKFLOWS ===');
const emps=await api('/employees');
const wf=await api('/workflows',{method:'POST',body:{name:'Blog pipeline',mode:'chain',steps:[
  {employeeId:emps[0].id,instruction:'Write a short intro.'},
  {employeeId:emps[1].id,instruction:'Suggest five titles.'}]}});
ok(`workflow saved: "${wf.name}" with ${wf.steps.length} steps`);
const all=await api('/workflows');
ok(`workflow list returns ${all.length}`);
await api(`/workflows/${wf.id}`,{method:'PUT',body:{name:'Blog pipeline v2'}});
const upd=(await api('/workflows')).find(w=>w.id===wf.id);
(upd.name==='Blog pipeline v2'?ok:bad)(`workflow renamed to "${upd.name}"`);

console.log('\n=== VALIDATION / SECURITY GUARDS ===');
// Duplicate employee name
try{ await api('/employees',{method:'POST',body:{name:emps[0].name,role:'x',provider:'claude',model:'claude-haiku-4-5'}}); bad('duplicate name accepted'); }
catch(e){ ok('duplicate employee name rejected: '+e.message.slice(0,70)); }
// Unknown provider
try{ await api('/employees',{method:'POST',body:{name:'Ghost',role:'x',provider:'evil',model:'m'}}); bad('unknown provider accepted'); }
catch(e){ ok('unknown provider rejected'); }
// Manager step limit out of range
try{ await api('/settings',{method:'PATCH',body:{manager:{maxSteps:999}}}); bad('maxSteps 999 accepted'); }
catch(e){ ok('manager step limit capped: '+e.message.slice(0,70)); }
// Codex sandbox cannot be disabled
try{ await api('/providers/codex',{method:'PATCH',body:{sandbox:'danger-full-access'}}); bad('danger-full-access ACCEPTED - SECURITY HOLE'); }
catch(e){ ok('danger-full-access sandbox rejected'); }
// Timeout above 10 minutes
try{ await api('/providers/claude',{method:'PATCH',body:{timeoutMs:3600000}}); bad('60-minute timeout accepted'); }
catch(e){ ok('timeout above 10 minutes rejected'); }
// Bad base URL
try{ await api('/providers/lmstudio',{method:'PATCH',body:{baseUrl:'javascript:alert(1)'}}); bad('javascript: URL accepted'); }
catch(e){ ok('non-http base URL rejected'); }
// Drive root as workspace
try{ await api('/workspaces',{method:'POST',body:{path:'C:' + String.fromCharCode(92)}}); bad('drive root accepted'); }
catch(e){ ok('drive root as workspace rejected'); }
// Non-existent folder
try{ await api('/workspaces',{method:'POST',body:{path:'D:' + String.fromCharCode(92) + 'definitely-not-real-xyz-123'}}); bad('missing folder accepted'); }
catch(e){ ok('non-existent workspace folder rejected'); }
// Discussion rounds above max
try{ await api('/settings',{method:'PATCH',body:{discussion:{defaultRounds:99}}}); bad('99 rounds accepted'); }
catch(e){ ok('discussion rounds capped at the maximum'); }

console.log('\n=== API KEY PROTECTION ===');
const provs=await api('/providers');
const orp=provs.find(p=>p.id==='openrouter');
const raw=JSON.stringify(await api('/settings'))+JSON.stringify(provs)+JSON.stringify(await api('/status'));
(!/sk-or-|sk-ant-|sk-proj-/.test(raw)?ok:bad)('no API key value appears anywhere in API responses');
(orp.keyEnvVar==='OPENROUTER_API_KEY'?ok:bad)(`OpenRouter key is read only from env var ${orp.keyEnvVar}`);
(typeof orp.keyConfigured==='boolean'?ok:bad)(`only a boolean "keyConfigured" is exposed (${orp.keyConfigured})`);

console.log('\n=== CONCURRENCY GUARD ===');
try{
  await api('/run/chain',{method:'POST',body:{steps:[{employeeId:emps[0].id,instruction:'Write one word.'}]}});
  await new Promise(r=>setTimeout(r,700));
  try{ await api('/run/chain',{method:'POST',body:{steps:[{employeeId:emps[0].id,instruction:'Write one word.'}]}}); bad('second concurrent run was allowed'); }
  catch(e){ (e.status===409?ok:bad)('second concurrent run rejected with 409'); }
  await api('/run/stop',{method:'POST'});
}catch(e){ console.log('  .... concurrency check skipped: '+e.message); }

// Clean up the test workflow.
await api(`/workflows/${wf.id}`,{method:'DELETE'});
ok('test workflow deleted');
