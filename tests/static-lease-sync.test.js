'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname,
	'../luci-app-accesspolicycontroller/htdocs/luci-static/resources/view/accesspolicycontroller.js'), 'utf8')
	.replace('return view.extend({', 'return { addStaticLeaseSync }; view.extend({');

function fixture(hosts) {
	const entry = { name: 'old-name', mac: 'aa:bb:cc:dd:ee:ff', ipv4: '192.168.1.10' };
	const values = Object.assign({}, entry);
	const writes = [];
	const uci = {
		get: (config, section, key) => entry[key],
		sections: () => hosts,
		set: (config, section, key, value) => {
			writes.push([ config, section, key, value ]);
			hosts.find(host => host['.name'] === section)[key] = value;
		}
	};
	const L = { toArray: value => value == null ? [] : Array.isArray(value) ? value : [ value ] };
	const rpc = { declare: () => function() {} };
	const E = (tag, attrs, children) => ({
		tag, attrs, children,
		remove() { this.removed = true; }
	});
	const api = new Function('uci', 'L', 'rpc', 'view', 'form', 'ui', 'E', '_', source)(
		uci, L, rpc, {}, {}, {}, E, text => text);
	const errors = [];
	let saved = 0;
	let failParse = false;
	const map = {
		root: { insertBefore: error => errors.push(error) },
		save: callback => Promise.resolve().then(() => {
			Object.assign(entry, values);
			if (failParse) {
				failParse = false;
				throw new Error('Invalid form value');
			}
			return callback();
		}).then(() => { saved++; })
	};
	const modal = {
		map,
		children: Object.keys(values).map(option => ({ option, formvalue: () => values[option] }))
	};
	const section = { addModalOptions() {} };
	api.addStaticLeaseSync(section);
	section.addModalOptions(modal, 'entry');

	return { entry, values, writes, errors, map, saved: () => saved, failNextParse: () => { failParse = true; } };
}

function host(extra) {
	return Object.assign({
		'.name': 'lease1', name: 'old-name', mac: 'AA:BB:CC:DD:EE:FF',
		ip: '192.168.1.10', leasetime: '12h', dns: '1'
	}, extra);
}

test('saving edits updates the matching lease and preserves other fields and MACs', async () => {
	const lease = host({ mac: [ 'AA:BB:CC:DD:EE:FF', '11:22:33:44:55:66' ] });
	const f = fixture([ lease ]);
	Object.assign(f.values, { name: 'new-name', ipv4: '192.168.1.20', mac: 'aa:bb:cc:dd:ee:11' });
	await f.map.save(null, true);
	assert.equal(lease.name, 'new-name');
	assert.equal(lease.ip, '192.168.1.20');
	assert.deepEqual(lease.mac, [ 'AA:BB:CC:DD:EE:11', '11:22:33:44:55:66' ]);
	assert.equal(lease.leasetime, '12h');
	assert.equal(lease.dns, '1');
	assert.equal(f.saved(), 1);
});

test('does not alter unrelated leases if there is no original MAC and IP match', async () => {
	const lease = host({ ip: '192.168.1.99' });
	const f = fixture([ lease ]);
	f.values.ipv4 = '192.168.1.20';
	await f.map.save(null, true);
	assert.deepEqual(f.writes, []);
	assert.equal(f.saved(), 1);
});

test('rejects clearing required fields and allows a corrected retry', async () => {
	const f = fixture([ host() ]);
	f.values.ipv4 = '';
	await assert.rejects(f.map.save(null, true), /Cannot clear/);
	assert.equal(f.entry.ipv4, '192.168.1.10');
	assert.equal(f.saved(), 0);
	assert.equal(f.errors.length, 1);
	f.values.ipv4 = '192.168.1.20';
	await f.map.save(null, true);
	assert.equal(f.errors[0].removed, true);
	assert.equal(f.saved(), 1);
});

test('retains the original lease identity after a form validation failure', async () => {
	const lease = host();
	const f = fixture([ lease ]);
	f.values.ipv4 = '192.168.1.20';
	f.failNextParse();
	await assert.rejects(f.map.save(null, true), /Invalid form value/);
	assert.equal(lease.ip, '192.168.1.10');
	await f.map.save(null, true);
	assert.equal(lease.ip, '192.168.1.20');
});

test('rejects conflicts and ambiguous original matches without changing configuration', async () => {
	for (const change of [
		{ ipv4: '192.168.1.30' },
		{ mac: '11:22:33:44:55:66' }
	]) {
		const f = fixture([ host(), host({
			'.name': 'lease2', ip: '192.168.1.30', mac: '11:22:33:44:55:66'
		}) ]);
		Object.assign(f.values, change);
		await assert.rejects(f.map.save(null, true), /already used/);
		assert.deepEqual(f.writes, []);
		assert.equal(f.saved(), 0);
	}

	const f = fixture([ host(), host({ '.name': 'lease2' }) ]);
	f.values.name = 'new-name';
	await assert.rejects(f.map.save(null, true), /Multiple static DHCP leases/);
	assert.deepEqual(f.writes, []);
});
