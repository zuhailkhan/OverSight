// Dev loop with no extra dependencies: tsc recompiles src/ into dist/ on save,
// and node --watch restarts the server when dist/ changes.
import { spawn, spawnSync } from 'node:child_process';

const tsc = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const shell = process.platform === 'win32';

// Build once first so dist/ exists before the server starts.
const first = spawnSync(tsc, ['tsc'], { stdio: 'inherit', shell });
if (first.status !== 0) process.exit(first.status ?? 1);

const children = [
    spawn(tsc, ['tsc', '--watch', '--preserveWatchOutput'], { stdio: 'inherit', shell }),
    spawn(process.execPath, ['--watch', 'dist/index.js'], { stdio: 'inherit' }),
];

const stop = () => { for (const c of children) c.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', code => { if (code) stop(); });
