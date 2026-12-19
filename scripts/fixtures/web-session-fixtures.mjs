import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

/** Actual v4 DSH log shape, with synthetic markers and no user data. */
export function createSessionFixtures(home) {
  return [undefined, 'side', 'rewind'].map(origin => {
    const id = 'recovery-' + (origin || 'source');
    const marker = 'DSH-RESTORE-CHECK-' + id;
    const cwd = '/dsh-backup-test';
    const header = { type: 'session', version: 4, id, createdAt: 1724544000000,
      cwd, delegationDepth: 0, isSeeded: false,
      ...(origin ? { parentSession: 'recovery-source', origin } : {}) };
      const events = [
        ({ type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } }),
        ({ type: 'step/start', seq: 1, time: 1000, data: { turn: 1, step: 1 } }),
        ({ type: 'user/message', seq: 2, time: 1000, surfaceOp: 'append', data: { id: 'r0', role: 'user', content: [{ type: 'text', text: 'a' }], source: { kind: 'user' } } }),
        ({ type: 'assistant/message', seq: 3, time: 2000, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r1', role: 'assistant', content: [{ type: 'text', text: 'b' }], source: { kind: 'model', provider: 'e2e', model: 'e2e' } }, stream: [] } }),
        ({ type: 'user/message', seq: 4, time: 3000, surfaceOp: 'append', data: { id: 'r2', role: 'user', content: [{ type: 'text', text: marker }], source: { kind: 'user' } } }),
      ];
    const encode = rows => zstdCompressSync(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const bytes = Buffer.concat([encode([header]), encode(events)]);
    const file = path.join(home, 'sessions', '--dsh-backup-test--', id, 'session.v4.jsonl.zstd');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return { id, marker, file, bytes };
  });
}
