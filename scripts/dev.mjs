import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const commands = [
  ['web', ['run', 'dev:web']],
  ['api', ['run', 'dev:api']],
];
const children = new Map();
let stopping = false;

function stopAll(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children.values()) {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(exitCode), 500).unref();
}

for (const [name, args] of commands) {
  const child = spawn(npm, args, {
    cwd: process.cwd(),
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  children.set(name, child);
  child.once('error', error => {
    console.error(`[${name}] Could not start: ${error.message}`);
    stopAll(1);
  });
  child.once('exit', (code, signal) => {
    if (!stopping) {
      console.error(`[${name}] stopped${signal ? ` (${signal})` : ` with exit code ${code ?? 1}`}. Stopping the other dev service.`);
      stopAll(code && code !== 0 ? code : 1);
    }
  });
}

process.once('SIGINT', () => stopAll(0));
process.once('SIGTERM', () => stopAll(0));
