'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process archives old ledger, starts new engine, and persists one-time reset',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dualbox-start-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'ledger.json');
 fs.writeFileSync(file,JSON.stringify({strategyId:'invented-btc5m-dual-box-maker-adaptive-v8',accounts:{}}));
 const portServer=net.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));
 const port=portServer.address().port;await new Promise(r=>portServer.close(r));
 const child=spawn(process.execPath,['index.js'],{cwd:path.join(__dirname,'..'),
  env:{PATH:process.env.PATH,PORT:String(port),PAPER_LEDGER_PATH:file,LIVE_TRADING:'false'},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
 t.after(()=>{if(child.exitCode==null)child.kill('SIGKILL');});
 let state;
 for(let i=0;i<60;i++){
  if(child.exitCode!=null)throw Error('Process exited: '+output);
  try{const r=await fetch('http://127.0.0.1:'+port+'/api/state');if(r.ok){state=await r.json();break;}}catch{}
  await new Promise(r=>setTimeout(r,50));
 }
 assert.ok(state,'HTTP startup timed out: '+output);
 assert.equal(state.strategy.id,'invented-btc5m-dual-box-taker-adaptive-v10');
 assert.equal(state.accounts['5m'].cash,1500);assert.equal(state.accounts['5m'].totalClosed,0);
 assert.equal(state.accounts['5m'].positions.length,0);
 assert.equal(state.boxes.UP.paused,false);assert.equal(state.boxes.DOWN.paused,false);
 assert.equal(fs.readdirSync(dir).filter(n=>n.includes('.archive-')).length,1);
 assert.equal(JSON.parse(fs.readFileSync(file)).strategyId,state.strategy.id);
 child.kill('SIGTERM');
 await new Promise(r=>child.once('exit',r));
});
