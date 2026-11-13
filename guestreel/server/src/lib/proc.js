import { spawn } from 'node:child_process';

/**
 * Run a command, collecting stdout as a Buffer. Rejects with stderr tail on failure.
 */
export function run(cmd, args, { maxStdout = 512 * 1024 ** 2, timeoutMs = 30 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let outLen = 0;
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      outLen += d.length;
      if (outLen > maxStdout) {
        child.kill('SIGKILL');
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-10000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else {
        const tail = err.trim().split('\n').slice(-6).join('\n');
        reject(new Error(`${cmd} exited ${code ?? signal}: ${tail}`));
      }
    });
  });
}

export const ffmpeg = (args, opts) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], opts);
export const ffprobe = (args, opts) => run('ffprobe', ['-v', 'error', ...args], opts);
