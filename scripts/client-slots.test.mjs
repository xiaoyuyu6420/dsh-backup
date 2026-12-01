import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
const bundle = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// A host declares only the slots it actually renders. Registering a waiter on
// the removed legacy slot must not count as a visible panel (#145).
for (const seats of [
  ['settings.plugins.tab'],
  ['plugins.bundle.config'],
  ['settings.plugins.tab', 'plugins.bundle.config'],
]) {
  for (const failMount of [false, true]) {
    test(`${seats.join(' + ')}: ${failMount ? 'mount failure stays visible' : 'panel is reachable'}`, async () => {
      let entry;
      const sandbox = {
        window: { __ModuleLoader__: { load: value => { entry = value; } } },
        document: {
          createElement: () => ({ dataset: {}, remove() {} }),
          querySelector: () => null,
          head: { append() {} },
        },
        console: { error() {} },
      };
      vm.runInNewContext(bundle, sandbox);
      const plugin = entry.factory(require);
      const registrations = [];
      const scope = {
        locale: { register: () => () => {}, bind: () => key => key },
        slots: {
          inject: (seat, register) => { if (seats.includes(seat)) register(); },
          register: (options, component) => { registrations.push({ options, component }); return () => {}; },
        },
        remote: {
          $mount: async () => { if (failMount) throw new Error('synthetic mount failure'); return () => {}; },
          backupPanel: { status: async () => ({ ok: true, value: { backups: [] } }) },
        },
        effect: fn => fn(),
        inject: (names, callback) => {
          if (!(failMount && names.includes('remote.backupPanel'))) callback(scope);
        },
      };
      plugin.apply(scope);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(registrations.length, seats.length, 'one rendered panel per available surface');
      for (const seat of seats) {
        const registration = registrations.find(r => r.options.name === seat);
        assert.ok(registration, `${seat} has a panel`);
        assert.equal(registration.options.locale, 'settings.backupPanel');
        if (seat === 'plugins.bundle.config') assert.equal(registration.options.key, pkg.name);
        else assert.equal(registration.options.id, 'backup');
        assert.equal(typeof registration.component, 'function');
        const { panel } = registration.options.inject();
        if (failMount) assert.match(panel.mountError.message, /synthetic/);
        else assert.deepEqual(await panel.status(), { backups: [] });
      }
    });
  }
}
