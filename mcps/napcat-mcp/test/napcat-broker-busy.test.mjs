import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {fileURLToPath} from "node:url";
import test from "node:test";

const cli=fileURLToPath(new URL("../ops/reload-broker-backend.ps1",import.meta.url));
const rust=fileURLToPath(new URL("../rust-mcp/ops/Switch-RustNapCatMcp.ps1",import.meta.url));
const busy={status:409,code:"HTTP_IN_FLIGHT_BUSY",retryAfterMs:150,configCommitted:false,stdinClosed:false};

async function exercise(context,plan,{legacy=false,timeout=3,rustSwitch=false}={}){
  const home=fs.realpathSync(os.tmpdir());
  const root=fs.mkdtempSync(path.join(home,"napcat-http-gate-"));
  const stateFile=path.join(root,"broker-state.json");
  const secretFile=path.join(root,"broker-private.env.json");
  const bin=path.join(root,"input.bin");
  fs.writeFileSync(bin,"not an executable");
  fs.writeFileSync(secretFile,JSON.stringify({CODEX_MCP_BROKER_CONTROL_TOKEN:"test-primary",
    ...(legacy?{NAPCAT_MCP_TOKEN:"test-previous"}:{}),CODEX_MCP_BROKER_STATE:stateFile}));
  fs.writeFileSync(stateFile,JSON.stringify({endpoints:{napcat:{backend:{pid:0}}}}));
  const calls=[];
  const broker=http.createServer((request,response)=>{
    const reply=(status,data)=>{
      response.writeHead(status,{"Content-Type":"application/json"});
      response.end(JSON.stringify(data));
    };
    if(request.method==="GET") return reply(200,{ok:true,pid:177,backend:{pid:0}});
    assert.equal(request.url,"/__control/reload-backend");
    const received=[];
    request.on("data",chunk=>received.push(chunk));
    request.on("end",()=>{
      const body=JSON.parse(Buffer.concat(received).toString());
      assert.equal(body.endpoint,"napcat");
      assert(!body.force && !body.drain);
      const entry=plan[Math.min(calls.length,plan.length-1)];
      calls.push({at:Date.now(),primary:request.headers.authorization==="Bearer test-primary"});
      if(entry.status===200)return reply(200,{ok:true,brokerPid:177,before:{generation:1},after:{generation:2}});
      reply(entry.status,{ok:false,...entry,endpoint:"napcat"});
    });
  });
  broker.listen(0,"127.0.0.1");
  await once(broker,"listening");
  context.after(async()=>{
    broker.closeAllConnections();
    await new Promise(resolve=>broker.close(resolve));
    assert.equal(fs.realpathSync(path.dirname(root)),home);
    assert.equal(path.dirname(fs.realpathSync(root)),home);
    assert(path.basename(root).startsWith("napcat-http-gate-"));
    fs.rmSync(root,{recursive:true});
  });
  const uri="http://127.0.0.1:"+broker.address().port;
  const escaped=value=>"'"+value.replaceAll("'","''")+"'";
  const source=rustSwitch
    ? "$ErrorActionPreference='Stop';function Get-CimInstance { [pscustomobject]@{ExecutablePath=(Get-ChildItem -LiteralPath "+escaped(root)+" -Filter napcat-mcp.exe -Recurse|Select-Object -First 1).FullName; Name='node.exe'} }; & "+
      escaped(rust)+" -BrokerUrl "+escaped(uri)+" -NapCatRoot "+escaped(root)+" -ReleasesRoot "+escaped(path.join(root,"releases"))+
      " -BrokerPrivateEnv "+escaped(secretFile)+" -BackupRoot "+escaped(path.join(root,"backups"))+" -RustExeSource "+escaped(bin)
    : "$ErrorActionPreference='Stop';function Stop-Process { throw 'unexpected stop' }; & "+escaped(cli)+
      " -BrokerRoot "+escaped(root)+" -BrokerHealthUrl "+escaped(uri+"/health")+" -TimeoutSeconds "+timeout+" -AllowLegacyChildRecycle";
  const child=spawn("powershell.exe",["-NoProfile","-NonInteractive","-Command",source],{
    windowsHide:true,timeout:20000,env:{...process.env,CODEX_MCP_BROKER_CONTROL_TOKEN:"test-primary",NAPCAT_MCP_COMMAND:"",NAPCAT_MCP_TOKEN:"test-previous"}});
  let text="";
  for(const output of [child.stdout,child.stderr])output.on("data",data=>{text+=data.toString()});
  const [exit,signal]=await once(child,"close");
  assert.equal(signal,null);
  return {exit,text,calls};
}

test("NapCat reload retries an explicit busy gate with no legacy recycle", {skip:process.platform!=="win32"},async context=>{
  const result=await exercise(context,[busy,{status:200}],{legacy:true});
  assert.equal(result.exit,0,result.text);
  assert.equal(result.calls.length,2);
  assert(result.calls.every(call=>call.primary));
  assert(result.calls[1].at-result.calls[0].at>=125);
  assert.match(result.text,/control_endpoint/);
});

test("persistent busy refuses the legacy fallback once the bounded wait expires", {skip:process.platform!=="win32"},async context=>{
  const result=await exercise(context,[busy],{timeout:1});
  assert.notEqual(result.exit,0,result.text);
  assert.match(result.text,/409/);
  assert(!result.text.includes("legacy_backend_already_idle"));
  assert(result.calls.length>0&&result.calls.length<=10);
});

test("an unverified conflict cannot trigger a second reload", {skip:process.platform!=="win32"},async context=>{
  const result=await exercise(context,[{status:409,code:"RELOAD_ALREADY_IN_PROGRESS"}],{legacy:true});
  assert.notEqual(result.exit,0,result.text);
  assert.equal(result.calls.length,1);
});

test("only explicit refusal before close can be retried; network errors and disabled control do not recycle", {skip:process.platform!=="win32"},async context=>{
  for(const rejection of [{...busy,stdinClosed:true},{...busy,configCommitted:true},{status:503},{status:404,error:"Broker control endpoint is disabled"}]){
    await context.test(rejection.status+" "+JSON.stringify(rejection),async child=>{
      const result=await exercise(child,[rejection,{status:200}],{legacy:true});
      assert.notEqual(result.exit,0,result.text);
      assert.equal(result.calls.length,1);
      assert(!result.text.includes("legacy_backend_already_idle"));
    });
  }
});

test("a busy backend without a delay hint can drain and an explicit auth rejection can use the legacy credential", {skip:process.platform!=="win32"},async context=>{
  const result=await exercise(context,[{...busy,code:"BACKEND_BUSY_BEFORE_CLOSE",retryAfterMs:undefined},{status:401},{status:200}],{legacy:true});
  assert.equal(result.exit,0,result.text);
  assert.deepEqual(result.calls.map(entry=>entry.primary),[true,true,false]);
  assert(result.calls[1].at-result.calls[0].at>=450);
});

test("Rust switch tolerates a temporary busy signal before checking the chosen program", {skip:process.platform!=="win32"},async context=>{
  const result=await exercise(context,[busy,{status:200}],{rustSwitch:true});
  assert.equal(result.exit,0,result.text);
  assert.equal(result.calls.length,2);
  assert.match(result.text,/verifiedPid|napcat-mcp.exe/);
});
