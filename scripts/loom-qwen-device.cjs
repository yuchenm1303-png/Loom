// Outbound HTTPS only. Never accept an endpoint, command or credential from a job.
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: wait} = require('node:timers/promises');
const dir = path.join(process.env.LOCALAPPDATA, 'Loom', 'QwenDevice');
const key = fs.readFileSync(path.join(dir, 'device.key'), 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Missing device credential');
let last = '';
function status(value) {
  if (last !== value) {
    console.log(new Date().toLocaleString(), value);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({pid:process.pid, value, at:new Date()}));
    last = value;
  }
}
async function post(route, data) {
  const response = await fetch('https://account.smirel.com/model/v1/device/'+route, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(32000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify(data)
  });
  if (!response.ok) throw Error('Gateway '+response.status);
  return response.json();
}
function prepare(p) {

    if (p.model.trim().toLowerCase() !== 'qwen3.5-9b-local' || !Array.isArray(p.messages)) throw Error();
    const messages = p.messages.map(m => {
      if (!['system','developer','user','assistant','tool'].includes(m.role)) throw Error();
      let content = m.content ?? '';
      if (Array.isArray(content)) content = content.map(c => {
        if (c.type !== 'text' || typeof c.text !== 'string') throw Error();
        return c.text;
      }).join('');
      if (typeof content !== 'string') throw Error();
      return {role:m.role, content, tool_calls:m.tool_calls, tool_call_id:m.tool_call_id, name:m.name};
    });
    const cap = Number(p.max_completion_tokens ?? p.max_tokens ?? 4096);
    return JSON.stringify({model:'qwen-local', messages, stream:p.stream === true,
      max_tokens:Number.isInteger(cap) && cap > 0 ? Math.min(cap,8192) : 4096,
      tools:p.tools, tool_choice:p.tool_choice, temperature:p.temperature, top_p:p.top_p,
      stream_options:p.stream_options, stop:p.stop, cache_prompt:false});
}
async function run({id,payload}, deliver = post) {
  let code = 200;
  const send = (bytes, done) => deliver('result',{id, status:code, done, chunk:bytes.toString('base64')});
  const error = message => send(Buffer.from(JSON.stringify({error:{message}})),true);
  let body;
  try { body = prepare(payload); }
  catch { code = 400; return error('Text-only model or invalid request'); }
  const abort = new AbortController();
  let started = false;
  try {
    const response = await fetch('http://127.0.0.1:18981/v1/chat/completions', {
      method:'POST', redirect:'error', headers:{'Content-Type':'application/json'}, body,
      signal:AbortSignal.any([abort.signal, AbortSignal.timeout(900000)])
    });
    if (!response.ok) {
      code = response.status === 400 ? 400 : 503;
      return error('Qwen could not process this request');
    }
    let parts = [], total = 0, since = 0;
    for await (const part of response.body) {
      parts.push(part);
      total += part.length;
      if (total > 262144 || (payload.stream && Date.now()-since >= 500)) {
        started = true;
        await send(Buffer.concat(parts),false);
        parts = [];
        total = 0;
        since = Date.now();
      }
    }
    return await send(Buffer.concat(parts),true);
  } catch {
    if (started) return send(Buffer.alloc(0),true);
    code = 503;
    return error('Qwen device unavailable');
  } finally { abort.abort(); }
}
async function main() {
  status('connecting');
  for (;;) {
    try {
      const job = await post('next',{});
      if (job.id) {
        status('processing');
        await run(job);
      }
      status('connected');
    } catch (exc) {
      status(/^Gateway [0-9]+$/.test(exc.message) ? exc.message : 'offline');
      await wait(15000);
    }
  }
}
async function check() {
  // A non-existent job must pass device authentication but never be accepted.
  try {
    await post('result',{id:'probe', status:200, done:true, chunk:''});
    throw Error('Unexpected probe acceptance');
  } catch (exc) {
    if (exc.message !== 'Gateway 409') throw exc;
  }
  console.log('Device authenticated');
  const payload = {model:'qwen3.5-9b-local', messages:[{role:'user',content:'Reply only OK'}], max_tokens:16};
  const chunks = [];
  await run({id:'probe',payload}, async (_, result) => {
    if (result.status !== 200) throw Error('Local inference failed');
    chunks.push(Buffer.from(result.chunk,'base64'));
  });
  const reply = JSON.parse(Buffer.concat(chunks)).choices[0].message.content;
  if (!reply) throw Error('Empty reply');
  console.log('Local Qwen replied:', reply.slice(0,32));
}
if (process.argv.includes('--check')) check();
else {
  process.title = 'Loom Qwen - close this window to stop sharing';
  console.log('Loom Qwen | Close this window to stop sharing | Ctrl+C to quit');
  main();
}
