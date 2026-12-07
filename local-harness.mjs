import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const root = dirname(fileURLToPath(import.meta.url));
const executable = join(process.env.USERPROFILE, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
const entry = join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  DSH_HOME: join(root, 'profile'),
  DSH_TELEMETRY_DISABLED: '1',
  DSH_PERMISSION_MODE: 'workspace-write',
  LLAMACPP_API_KEY: process.env.LLAMACPP_API_KEY || 'local',
};
const patch = join(root, 'local-model.patch.yml');
const children = new Set();
const runs = new Map();
const services = new Map();

function launch(profile, args, workspace) {
  const child = spawn(executable, ['--expose-internals', entry, profile, '--patch', patch, ...args], {
    cwd: workspace,
    env: { ...env, DSH_CWD: workspace },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  return child;
}

async function workspacePath(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Provide an absolute workspace path.');
  const resolved = await realpath(path);
  if (!(await stat(resolved)).isDirectory()) throw new Error('Workspace must be a directory.');
  await mkdir(env.DSH_HOME, { recursive: true });
  return resolved;
}

async function startService(path) {
  const workspace = await workspacePath(path);
  if (services.has(workspace)) return services.get(workspace);
  const child = launch('web', ['--host', '127.0.0.1', '--port', '0', '--no-open'], workspace);
  child.stdin.end();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Harness Web UI did not start in 30 seconds.'));
    }, 30_000);
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1800); });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      const match = /^dsh web: (http:\/\/127\.0\.0\.1:[0-9]+\/\S*)$/.exec(line.trim());
      if (match) {
        clearTimeout(timer);
        resolve({ workspace, webUrl: match[1] });
      }
    });
    child.once('error', error => reject(error));
    child.once('close', code => {
      clearTimeout(timer);
      services.delete(workspace);
      reject(new Error(`Harness Web UI exited (${code}). ${diagnostic}`));
    });
  });
  services.set(workspace, ready);
  return ready;
}

async function webClient(webUrl) {
  const rootUrl = new URL(webUrl);
  const entryPage = await fetch(rootUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const cookie = entryPage.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  if (!cookie) throw new Error('Harness Web UI did not issue a local session cookie.');
  return async (method, args, timeoutMs = 8000) => {
    const rpcId = randomUUID();
    const response = await fetch(new URL(`/api/${method}`, rootUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: rootUrl.origin, referer: rootUrl.origin + '/' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`${method} returned HTTP ${response.status}.`);
    const body = await response.json();
    if (body.rpcId !== rpcId) throw new Error(`${method} returned a mismatched request ID.`);
    if (!body.result?.ok) throw new Error(`${method}: ${body.result?.error?.message || 'Unknown Web API error'}`);
    return body.result.value;
  };
}

async function startRun({ workspace: path, task }) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('Provide a nonempty task.');
  const workspace = await workspacePath(path);
  let response;
  try {
    response = await fetch('http://127.0.0.1:8080/v1/models', { signal: AbortSignal.timeout(3000) });
  } catch {
    throw new Error('The local model server at 127.0.0.1:8080 is unreachable. Start it using your usual setup, then retry.');
  }
  if (!response.ok) throw new Error(`The local model server returned HTTP ${response.status}.`);
  const { webUrl } = await startService(workspace);
  const rpc = await webClient(webUrl);
  const { workspace: project } = await rpc('workspace/create', { request: { path: workspace } });
  const { sessionId } = await rpc('session/create', { request: { workspaceId: project.workspaceId } });
  await rpc('session/selectModel', { request: { sessionId, provider: 'llamacpp-local', model: 'qwen4-35b-local' } });
  const run = { runId: randomUUID(), sessionId, sessionReused: false, webUrl, workspace, workspaceTitle: project.title, status: 'running' };
  const accepted = await rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: task }] } });
  if (!accepted.accepted) throw new Error('Harness Web UI did not accept the task.');
  runs.set(run.runId, { run, rpc });
  return run;
}

async function waitRun({ runId, timeoutMs = 25000 }) {
  const entry = runs.get(runId);
  if (!entry) throw new Error('Unknown run ID for this Codex chat.');
  const { run, rpc } = entry;
  if (run.status !== 'running' && run.status !== 'waiting_for_input') return run;
  const wait = Math.max(0, Math.min(timeoutMs, 25000));
  const result = await rpc('session/wait', { request: { sessionId: run.sessionId, timeoutMs: wait, maxMessages: 16 } }, wait + 5000);
  const messages = result.output.records.map(record => record.event).filter(event => event?.type === 'assistant/message');
  run.assistantText = messages.flatMap(event => (event.data?.message?.content || []).filter(part => part.type === 'text').map(part => part.text)).join('\n');
  if (result.state.pendingInput.length) run.status = 'waiting_for_input';
  else if (result.reason === 'idle' && !result.state.running && !result.state.queue.length) {
    run.status = run.assistantText ? 'succeeded' : 'failed';
    if (!run.assistantText) run.error = 'Harness became idle without a final text response. Check the visible session for details.';
  } else run.status = 'running';
  return run;
}

const workspace = { type: 'string', description: 'Absolute workspace path on this Windows PC.' };
const runId = { type: 'string', description: 'Run ID returned by start_run.' };
const delegationInstructions = [
  'Use Codex as a lightweight coordinator. Keep scoping, prompts, and reports concise. Delegate substantial investigation, implementation, and revisions to Harness and run only the independent checks needed to verify the result.',
  'Immediately hand the user the clickable Web UI URL returned for every newly created session, with the workspace name and session ID when available, before waiting for results, and use the URL returned for that run rather than an older browser tab.',
  'For tasks the user assigns to DeepSeek Harness, Harness makes all project file changes.',
  'Codex inspects the workspace, reviews the result, runs verification, and reports what it found.',
  'Send all requested revisions and review fixes, even small wording or style changes, back to Harness. Continue the same visible session when available, then verify the result again.',
  'Codex may edit project files directly only if the user explicitly asks Codex to do so.',
].join(' ');
const definitions = [
  ['doctor', 'Check the installed DeepSeek Harness executable and the local model profile.', {}, []],
  ['start_service', 'Start the installed DeepSeek Harness Web UI on loopback without opening a browser. Return its clickable URL.', { workspace }, ['workspace']],
  ['start_run', 'Delegate implementation or revisions to the installed DeepSeek Harness using local Qwen in a visible Web UI session. Returns the run ID, workspace name, session ID and URL without opening a browser. ' + delegationInstructions, { workspace, task: { type: 'string' } }, ['workspace', 'task']],
  ['wait_run', 'Wait up to 25 seconds for a local DeepSeek Harness run. Returns status and the final handoff when available. Verify the result independently and delegate any fixes to Harness unless the user explicitly asked Codex to edit the files itself.', { runId, timeoutMs: { type: 'integer', minimum: 0, maximum: 25000 } }, ['runId']],
].map(([name, description, properties, required]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
}));

async function call(name, args) {
  if (name === 'doctor') {
    await Promise.all([stat(executable), stat(patch)]);
    return { ready: true, executable, profile: env.DSH_HOME, localModel: 'qwen4-35b-local', endpoint: 'http://127.0.0.1:8080/v1' };
  }
  if (name === 'start_service') return startService(args.workspace);
  if (name === 'start_run') return startRun(args);
  if (name === 'wait_run') return waitRun(args);
  throw new Error(`Unknown tool: ${name}`);
}

const input = createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
input.on('close', () => { for (const child of children) child.kill(); });
input.on('line', async line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined) return;
  const sendResult = result => send({ jsonrpc: '2.0', id: request.id, result });
  if (request.method === 'initialize') {
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
    const requested = request.params?.protocolVersion;
    return sendResult({ protocolVersion: supported.includes(requested) ? requested : supported.at(-1), capabilities: { tools: {} }, serverInfo: { name: 'deepseek-harness-local', version: '1.0.0' }, instructions: delegationInstructions });
  }
  if (request.method === 'ping') return sendResult({});
  if (request.method === 'tools/list') return sendResult({ tools: definitions });
  if (request.method === 'tools/call') {
    try {
      const result = await call(request.params.name, request.params.arguments || {});
      return sendResult({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
    } catch (error) {
      return sendResult({ content: [{ type: 'text', text: error.message }], isError: true });
    }
  }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});
