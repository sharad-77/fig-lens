import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');

export function resolveRustBinaryPath() {
  if (process.env.FIG_LENS_NO_RUST === '1') return null;
  const candidate = process.env.FIG_LENS_RUST_BIN || path.join(APP_ROOT, 'resources', 'bin', 'figlens-core');
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Persistent IPC bridge to the static Rust core daemon (`figlens-core daemon`).
 * Uses newline-delimited JSON over stdin/stdout with zero external runtime dependencies.
 */
export class RustCoreBridge {
  constructor(binPath = resolveRustBinaryPath()) {
    this.binPath = binPath;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rl = null;
  }

  isAvailable() {
    return Boolean(this.binPath);
  }

  start() {
    if (!this.binPath) {
      throw new Error('figlens-core native Rust binary is not available.');
    }
    if (this.child && !this.child.killed) {
      return;
    }

    this.child = spawn(this.binPath, ['daemon'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || 'Rust core error'));
      }
    });

    this.child.stderr?.on('data', (chunk) => {
      process.stderr.write(`[figlens-core:err] ${chunk}`);
    });

    this.child.on('exit', (code, signal) => {
      const err = new Error(`figlens-core exited (code=${code}, signal=${signal})`);
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
      this.rl?.close();
      this.rl = null;
      this.child = null;
    });
  }

  async call(method, params = {}) {
    if (!this.child) {
      this.start();
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject });
      const line = `${JSON.stringify({ id, method, params })}\n`;
      this.child.stdin.write(line, (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  stop() {
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Already exited
      }
      this.child = null;
    }
  }
}
