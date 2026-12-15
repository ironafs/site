import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { temp } from './deploy.mjs';

const runner = process.execArgv;
test.before(() => { process.execArgv = []; });
test.after(() => { process.execArgv = runner; });

export function terminal(...answers) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode(on) { this.isRaw = on; },
    pause() {},
    resume() {
      assert.ok(this.isRaw);
      queueMicrotask(() => {
        if (!answers.length) input.emit('end');
        else input.emit('data', Buffer.from(answers.shift() + '\r'));
      });
    },
  });
  const output = { isTTY: true, text: '', write(text) { this.text += text; } };
  return { input, output, timeout: 500 };
}

export const refused = { message: 'Private operation stopped' };

export function sessionTests(kind, start, send) {
  for (const interrupted of [false, true]) {
    test(kind + ' uses owner-only local IPC, loses baseline on ' + (interrupted ? 'interrupt' : 'finish'), async t => {
      const base = temp(t);
      const controller = new AbortController();
      const options = { base, signal: controller.signal };
      const listener = await start(options);
      t.after(() => listener.close());
      assert.equal(typeof listener.address, 'string');
      assert.ok(listener.address.startsWith(base + '/'));
      const directory = join(base, readdirSync(base)[0]);
      assert.equal(lstatSync(directory).mode & 0o777, 0o700);
      assert.equal(lstatSync(listener.address).mode & 0o777, 0o600);
      const { output } = terminal();
      await assert.rejects(start({ ...options, output }));
      assert.ok(output.text.includes(listener.address.slice(base.length + 1)));
      assert.match(output.text, /only if no session is listening/i);
      assert.ok(lstatSync(listener.address).isSocket());
      await assert.rejects(send({ gate: 'a'.repeat(64) }, options));
      await assert.rejects(send({ extra: 'synthetic-credential' }, options));
      if (interrupted) controller.abort();
      else await listener.close();
      await listener.done;
      assert.deepEqual(readdirSync(base), []);
      await assert.rejects(send({}, { base }));
    });
  }
}
