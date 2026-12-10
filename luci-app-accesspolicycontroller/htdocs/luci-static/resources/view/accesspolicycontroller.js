'use strict';
'require view';
'require form';
'require network';
'require rpc';
'require ui';
'require uci';
'require tools.widgets as widgets';

function validateName(sectionId, value) {
	if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value))
		return _('Use English letters, numbers, and hyphens only.');

	return true;
}

function validatePolicyName(sectionId, value) {
	const validation = validateName(sectionId, value);

	if (validation !== true)
		return validation;

	const duplicate = uci.sections('accesspolicycontroller', 'policy').some(function(policy) {
		return policy['.name'] !== sectionId && policy.name === value;
	});

	return duplicate ? _('A rate limit policy with this name already exists.') : true;
}

function validateRate(sectionId, value) {
	if (!/^\d+(?:\.\d+)?$/.test(value) || Number(value) <= 0)
		return _('Enter a positive number.');

	return true;
}

function addNameOption(section, validator) {
	const option = section.option(form.Value, 'name', _('Name'));

	option.rmempty = false;
	option.validate = validator || validateName;
}

function addMacOption(section) {
	const option = section.option(form.Value, 'mac', _('MAC address'));

	option.datatype = 'macaddr';
	option.rmempty = true;
	option.cfgvalue = function(sectionId) {
		const value = uci.get('accesspolicycontroller', sectionId, 'mac');
		return value ? value.toLowerCase() : value;
	};
	option.write = function(sectionId, value) {
		if (value)
			uci.set('accesspolicycontroller', sectionId, 'mac', value.toLowerCase());
		else
			uci.unset('accesspolicycontroller', sectionId, 'mac');
	};
}

function validateUniqueWhitelistIPv4(sectionId, value) {
	if (!value)
		return true;

	const duplicate = uci.sections('accesspolicycontroller', 'whitelist').find(function(entry) {
		return entry['.name'] !== sectionId && entry.ipv4 === value;
	});

	return duplicate
		? _('This IPv4 address is already used by whitelist entry "%s".').format(duplicate.name || duplicate['.name'])
		: true;
}

function addAddressOptions(section, ipv4Validator) {
	const ipv4Option = section.option(form.Value, 'ipv4', _('IPv4 address'));
	ipv4Option.datatype = 'ip4addr("nomask")';
	ipv4Option.rmempty = true;

	if (ipv4Validator)
		ipv4Option.validate = ipv4Validator;

	const option = section.option(form.Value, 'ipv6', _('IPv6 address'));
	option.datatype = 'ip6addr("nomask")';
	option.rmempty = true;

	return ipv4Option;
}

let networkObjects = [];

function ipToInt(ip) {
	const p = ip.split('.').map(Number);
	return ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3];
}

function intToIp(n) {
	return [ Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256 ].join('.');
}

function getDeviceNames(net) {
	return [ net.getL3Device(), net.getDevice() ].reduce(function(names, device) {
		const name = device && device.getName();

		if (name && names.indexOf(name) === -1)
			names.push(name);

		return names;
	}, []);
}

function getSubnets() {
	const names = getNetworks();
	const subnets = [];

	networkObjects.forEach(function(net) {
		if (names.indexOf(net.getName()) === -1)
			return;

		net.getIPAddrs().forEach(function(cidr) {
			const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(cidr);
			if (!m)
				return;

			// Very large subnets are limited to the /24 containing the router address
			const prefix = Math.max(Number(m[2]), 24);
			if (prefix > 30)
				return;

			const size = Math.pow(2, 32 - prefix);
			subnets.push({ name: net.getName(), devices: getDeviceNames(net), router: m[1], base: Math.floor(ipToInt(m[1]) / size) * size, size: size, prefix: prefix });
		});
	});

	return subnets;
}

function getAddressUsage() {
	const used = {};
	const duplicates = [];

	uci.sections('accesspolicycontroller', 'whitelist').forEach(function(entry) {
		if (!entry.ipv4)
			return;

		if (used[entry.ipv4] && duplicates.indexOf(entry.ipv4) === -1)
			duplicates.push(entry.ipv4);

		used[entry.ipv4] = true;
	});

	uci.sections('dhcp', 'host').forEach(function(host) {
		if (host.ip)
			used[host.ip] = true;
	});

	return { used: used, duplicates: duplicates };
}

function getFreeRanges(subnet, used) {
	const ranges = [];
	let start = null;

	for (let n = subnet.base + 1; n <= subnet.base + subnet.size - 1; n++) {
		const free = n < subnet.base + subnet.size - 1 && !used[intToIp(n)] && intToIp(n) !== subnet.router;

		if (free && start == null)
			start = n;

		if (!free && start != null) {
			ranges.push([ start, n - 1 ]);
			start = null;
		}
	}

	return ranges;
}

function formatRange(range) {
	if (range[0] === range[1])
		return intToIp(range[0]);

	const from = intToIp(range[0]);
	const to = intToIp(range[1]);

	return from.replace(/\.\d+$/, '') === to.replace(/\.\d+$/, '')
		? '%s-%s'.format(from, to.split('.')[3])
		: '%s-%s'.format(from, to);
}

function countEntries(type) {
	return _('Total entries: %d').format(uci.sections('accesspolicycontroller', type).length);
}

function setDynamicDescription(section, describe) {
	Object.defineProperty(section, 'description', {
		get: describe,
		set: function() {},
		configurable: true
	});
}

function describeFreeAddresses() {
	const usage = getAddressUsage();
	const lines = [ countEntries('whitelist') ].concat(getSubnets().map(function(subnet) {
		const ranges = getFreeRanges(subnet, usage.used);

		return _('Available IPv4 addresses in %s/%d: %s').format(
			intToIp(subnet.base), subnet.prefix,
			ranges.length ? ranges.map(formatRange).join(', ') : _('none'));
	}));

	if (usage.duplicates.length)
		lines.push(_('Duplicate IPv4 addresses: %s').format(usage.duplicates.join(', ')));

	return lines.join(' | ');
}

function suggestFreeAddress() {
	const usage = getAddressUsage();
	const subnets = getSubnets();

	for (let i = 0; i < subnets.length; i++) {
		const ranges = getFreeRanges(subnets[i], usage.used);

		if (ranges.length)
			return intToIp(ranges[0][0]);
	}

	return null;
}

const DEFAULT_LEASE_TIME = '12h';
const MIN_LEASE_SECONDS = 120;
const BANDIX_PAGE_SIZE = 100;
const BANDIX_MAX_PAGES = 100;
const staticButtons = {};
let installedObjects = {};

const callBandixSetHostname = rpc.declare({
	object: 'luci.bandix',
	method: 'setHostname',
	params: [ 'mac', 'hostname' ],
	expect: {}
});

const callBandixPlusGetDevices = rpc.declare({
	object: 'luci.bandix_plus',
	method: 'getDevices',
	params: [ 'iface', 'period', 'offset', 'limit' ],
	expect: {}
});

const callBandixPlusSetHostname = rpc.declare({
	object: 'luci.bandix_plus',
	method: 'setDeviceHostname',
	params: [ 'iface', 'mac', 'hostname' ],
	expect: {}
});
let batchButton = null;

function getNetworks() {
	const networks = L.toArray(uci.get('accesspolicycontroller', 'main', 'network'));
	return networks.length ? networks : [ 'lan' ];
}

function getDhcpSections(networks) {
	return uci.sections('dhcp', 'dhcp').filter(function(dhcp) {
		return networks.indexOf(dhcp.interface) !== -1;
	});
}

function normalizeMacs(value) {
	return L.toArray(value).join(' ').toLowerCase().split(/\s+/).filter(Boolean);
}

function getStaticLeaseState(sectionId) {
	const name = uci.get('accesspolicycontroller', sectionId, 'name');
	const mac = uci.get('accesspolicycontroller', sectionId, 'mac');
	const ipv4 = uci.get('accesspolicycontroller', sectionId, 'ipv4');

	if (!name || !mac || !ipv4)
		return { disabled: true, title: _('Name, IPv4 address and MAC address are all required.') };

	const exists = uci.sections('dhcp', 'host').some(function(host) {
		return normalizeMacs(host.mac).indexOf(mac.toLowerCase()) !== -1 || host.ip === ipv4;
	});

	if (exists)
		return { disabled: true, title: _('A static lease with this MAC or IPv4 address already exists.') };

	return { disabled: false, title: _('Create a static DHCP lease from this entry.') };
}

function getEligibleEntries() {
	const macs = {};
	const ips = {};
	const eligible = [];

	uci.sections('dhcp', 'host').forEach(function(host) {
		normalizeMacs(host.mac).forEach(function(mac) { macs[mac] = true; });

		if (host.ip)
			ips[host.ip] = true;
	});

	uci.sections('accesspolicycontroller', 'whitelist').forEach(function(entry) {
		if (!entry.name || !entry.mac || !entry.ipv4)
			return;

		const mac = entry.mac.toLowerCase();

		if (macs[mac] || ips[entry.ipv4])
			return;

		macs[mac] = true;
		ips[entry.ipv4] = true;
		eligible.push(entry['.name']);
	});

	return eligible;
}

function refreshStaticButtons() {
	Object.keys(staticButtons).forEach(function(sectionId) {
		const state = getStaticLeaseState(sectionId);
		const button = staticButtons[sectionId];

		button.disabled = state.disabled;
		button.title = state.title;
	});

	if (batchButton) {
		const count = getEligibleEntries().length;

		batchButton.disabled = count === 0;
		batchButton.textContent = '%s (%d)'.format(_('Set all as static'), count);
	}
}

function validateLeaseTime(value) {
	const match = /^(?:(\d+)([smhdw]?)|infinite)$/.exec(value);

	if (!match)
		return _('Enter a lease time such as 12h, 30m or infinite.');

	if (match[1] != null) {
		const units = { '': 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

		if (Number(match[1]) * units[match[2]] < MIN_LEASE_SECONDS)
			return _('The minimum lease time is 2 minutes (2m).');
	}

	return true;
}

function addStaticHost(sectionId, leaseTime) {
	const sid = uci.add('dhcp', 'host');

	uci.set('dhcp', sid, 'name', uci.get('accesspolicycontroller', sectionId, 'name'));
	uci.set('dhcp', sid, 'mac', uci.get('accesspolicycontroller', sectionId, 'mac').toUpperCase());
	uci.set('dhcp', sid, 'ip', uci.get('accesspolicycontroller', sectionId, 'ipv4'));
	uci.set('dhcp', sid, 'leasetime', leaseTime);
}

function saveStaticLeases(message) {
	return uci.save().then(function() {
		refreshStaticButtons();
		ui.changes.init();
		ui.addNotification(null, E('p', message), 'info');
	}).catch(function(e) {
		uci.unload('dhcp');
		return uci.load('dhcp').then(function() {
			refreshStaticButtons();
			ui.addNotification(null, E('p', _('Unable to add the static DHCP lease: %s').format(e.message)), 'danger');
		});
	});
}

function createStaticLease(sectionId, leaseTime) {
	if (getStaticLeaseState(sectionId).disabled)
		return Promise.resolve();

	addStaticHost(sectionId, leaseTime);

	return saveStaticLeases(_('Static DHCP lease added. Click "Save & Apply" to activate it.'));
}

function createStaticLeases(leaseTime) {
	const entries = getEligibleEntries();

	if (!entries.length)
		return Promise.resolve();

	entries.forEach(function(sectionId) {
		addStaticHost(sectionId, leaseTime);
	});

	return saveStaticLeases(_('%d static DHCP leases added. Click "Save & Apply" to activate them.').format(entries.length));
}

function promptLeaseTime(message, onSubmit) {
	const input = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': DEFAULT_LEASE_TIME });
	const error = E('div', { 'class': 'alert-message warning', 'style': 'display:none' });
	const submit = function() {
		const value = input.value.trim();
		const validation = validateLeaseTime(value);

		if (validation !== true) {
			error.textContent = validation;
			error.style.display = '';
			return;
		}

		ui.hideModal();
		return onSubmit(value);
	};

	input.addEventListener('keydown', function(ev) {
		if (ev.key === 'Enter') {
			ev.preventDefault();
			submit();
		}
	});

	ui.showModal(_('Set as static'), [
		E('p', message),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('Lease time')),
			E('div', { 'class': 'cbi-value-field' }, input)
		]),
		error,
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn cbi-button', 'click': ui.hideModal }, _('Cancel')),
			' ',
			E('button', { 'class': 'btn cbi-button cbi-button-positive', 'click': submit }, _('Create'))
		])
	]);

	input.focus();
	input.select();
}

function promptStaticLease(sectionId) {
	promptLeaseTime(_('Create a static DHCP lease for %s (%s, %s).').format(
		uci.get('accesspolicycontroller', sectionId, 'name'),
		uci.get('accesspolicycontroller', sectionId, 'ipv4'),
		uci.get('accesspolicycontroller', sectionId, 'mac')), function(leaseTime) {
		return createStaticLease(sectionId, leaseTime);
	});
}

function promptStaticLeases() {
	promptLeaseTime(_('Create static DHCP leases for %d whitelist entries that have a name, IPv4 address and MAC address but no static lease yet.').format(getEligibleEntries().length), createStaticLeases);
}

function getToolbar(sectionEl) {
	let toolbar = sectionEl.querySelector('.apc-toolbar');

	if (!toolbar) {
		const anchor = sectionEl.querySelector('.cbi-section-descr') || sectionEl.querySelector('h3');

		toolbar = E('div', { 'class': 'cbi-section-create apc-toolbar' });

		if (anchor)
			anchor.insertAdjacentElement('afterend', toolbar);
		else
			sectionEl.insertBefore(toolbar, sectionEl.firstChild);
	}

	return toolbar;
}

function sortSectionsByIPv4(section, type) {
	const entries = uci.sections('accesspolicycontroller', type).map(function(entry) {
		const valid = /^\d+\.\d+\.\d+\.\d+$/.test(entry.ipv4 || '');

		return { sid: entry['.name'], key: valid ? ipToInt(entry.ipv4) : Infinity };
	});

	entries.sort(function(a, b) {
		return a.key === b.key ? 0 : (a.key < b.key ? -1 : 1);
	});

	entries.forEach(function(entry) {
		uci.move('accesspolicycontroller', entry.sid, null);
	});

	return section.map.save(null, true);
}

function addSortButton(section, type) {
	const render = section.render;

	section.render = function() {
		return render.apply(this, arguments).then(L.bind(function(sectionEl) {
			const toolbar = getToolbar(sectionEl);
			const button = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'title': _('Sort entries by IPv4 address in ascending order. Entries without an IPv4 address go last.'),
				'click': ui.createHandlerFn(this, function() {
					return sortSectionsByIPv4(this, type);
				})
			}, [ _('Sort by IPv4') ]);

			if (toolbar.hasChildNodes())
				toolbar.appendChild(document.createTextNode(' '));

			toolbar.appendChild(button);

			return sectionEl;
		}, this));
	};
}

function parseBandixPlusResponse(response) {
	let parsed = response;

	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		}
		catch (e) {
			parsed = null;
		}
	}

	if (parsed == null)
		throw new Error(_('Unexpected response'));

	if (parsed.ok === false)
		throw new Error(parsed.error || _('Unexpected response'));

	return parsed.data;
}

function loadBandixPlusInterfaces() {
	const byMac = {};
	let listed = false;
	const monitored = [];
	const addMonitored = function(iface) {
		if (iface && monitored.indexOf(iface) === -1)
			monitored.push(iface);
	};
	const fetchPage = function(page) {
		return callBandixPlusGetDevices('', '', String(page * BANDIX_PAGE_SIZE), String(BANDIX_PAGE_SIZE)).then(function(response) {
			const devices = parseBandixPlusResponse(response);

			if (!Array.isArray(devices))
				return;

			devices.forEach(function(device) {
				const iface = device.logical_iface || device.iface || device.ifname;

				if (device.mac && iface)
					byMac[String(device.mac).toLowerCase()] = String(iface);

				addMonitored(iface && String(iface));
			});

			if (devices.length === BANDIX_PAGE_SIZE && page + 1 < BANDIX_MAX_PAGES)
				return fetchPage(page + 1);
		});
	};

	return fetchPage(0).then(function() {
		listed = true;
	}, function() {}).then(function() {
		return uci.load('bandix_plus').catch(function() {});
	}).then(function() {
		L.toArray(uci.get('bandix_plus', 'general', 'iface')).forEach(addMonitored);

		return { byMac: byMac, monitored: monitored, listed: listed };
	});
}

function getNetworkDeviceNames(ipv4) {
	const address = ipv4 ? ipToInt(ipv4) : null;
	const subnets = getSubnets();
	const matching = subnets.filter(function(item) {
		return address != null && address >= item.base && address < item.base + item.size;
	});

	return (matching.length ? matching : subnets).reduce(function(names, item) {
		return names.concat(item.devices);
	}, []);
}

function resolveBandixPlusInterface(entry, info) {
	if (info.byMac[entry.mac])
		return info.byMac[entry.mac];

	// bandix-plus only accepts remarks for devices it has already seen
	if (info.listed) {
		const error = new Error(_('Not seen by bandix-plus yet.'));
		error.skip = true;
		throw error;
	}

	const preferred = getNetworkDeviceNames(entry.ipv4);
	const match = info.monitored.find(function(iface) {
		return preferred.indexOf(iface) !== -1;
	});

	if (match)
		return match;

	if (info.monitored.length === 1)
		return info.monitored[0];

	throw new Error(_('Unable to determine the monitored interface.'));
}

function getRemarkEntries() {
	const entries = [];
	let skipped = 0;

	uci.sections('accesspolicycontroller', 'whitelist').forEach(function(entry) {
		const remark = (entry.comment || '').trim();

		if (!remark || !entry.mac || /["\\\u0000-\u001f]/.test(remark))
			skipped++;
		else
			entries.push({ mac: entry.mac.toLowerCase(), remark: remark, ipv4: entry.ipv4 });
	});

	return { entries: entries, skipped: skipped };
}

function sendRemarks(entries, send, onProgress) {
	const result = { failures: [], skipped: 0 };
	let done = 0;

	return entries.reduce(function(chain, entry) {
		return chain.then(function() {
			return send(entry).catch(function(e) {
				if (e && e.skip)
					result.skipped++;
				else
					result.failures.push('%s: %s'.format(entry.mac, e.message || e));
			}).then(function() {
				onProgress(++done);
			});
		});
	}, Promise.resolve()).then(function() {
		return result;
	});
}

function showRemarkResult(title, total, result) {
	const failures = result.failures;
	const body = [ E('p', _('%d of %d device remarks were added.').format(total - failures.length - result.skipped, total)) ];

	if (result.skipped)
		body.push(E('p', _('%d devices were skipped because %s has not seen them yet. It only accepts remarks for known devices, so run this again after they connect.').format(result.skipped, title)));

	if (failures.length)
		body.push(E('p', { 'style': 'white-space:pre-wrap' }, failures.slice(0, 10).join('\n') + (failures.length > 10 ? '\n…' : '')));

	body.push(E('div', { 'class': 'right' }, E('button', { 'class': 'btn cbi-button', 'click': ui.hideModal }, _('Close'))));
	ui.showModal(title, body);
}

function runRemarkSync(title, prepare) {
	const data = getRemarkEntries();

	if (!data.entries.length) {
		ui.addNotification(null, E('p', _('No whitelist entry has both a remark and a MAC address.')), 'warning');
		return;
	}

	const message = [ _('Send the remark and MAC address of %d whitelist entries to %s?').format(data.entries.length, title) ];

	if (data.skipped)
		message.push(' ', _('%d entries are skipped because they have no remark or MAC address, or the remark contains unsupported characters.').format(data.skipped));

	ui.showModal(title, [
		E('p', message),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn cbi-button', 'click': ui.hideModal }, _('Cancel')),
			' ',
			E('button', {
				'class': 'btn cbi-button cbi-button-positive',
				'click': function() {
					const progress = E('p', '');

					ui.showModal(title, [ progress ]);
					progress.textContent = '0 / %d'.format(data.entries.length);

					prepare().then(function(send) {
						return sendRemarks(data.entries, send, function(done) {
							progress.textContent = '%d / %d'.format(done, data.entries.length);
						});
					}).then(function(result) {
						showRemarkResult(title, data.entries.length, result);
					}).catch(function(e) {
						ui.hideModal();
						ui.addNotification(null, E('p', _('Unable to reach %s: %s').format(title, e.message || e)), 'danger');
					});
				}
			}, _('Send'))
		])
	]);
}

function syncBandixRemarks() {
	runRemarkSync('bandix', function() {
		return Promise.resolve(function(entry) {
			return callBandixSetHostname(entry.mac, entry.remark).then(function(response) {
				if (!response || response.success !== true && response.success !== 1)
					throw new Error((response && response.error) || _('Unexpected response'));
			});
		});
	});
}

function syncBandixPlusRemarks() {
	runRemarkSync('bandix-plus', function() {
		return loadBandixPlusInterfaces().then(function(info) {
			return function(entry) {
				return Promise.resolve().then(function() {
					return callBandixPlusSetHostname(resolveBandixPlusInterface(entry, info), entry.mac, entry.remark);
				}).then(function(response) {
					parseBandixPlusResponse(response);
				});
			};
		});
	});
}

function addBandixButtons(section) {
	const render = section.render;

	section.render = function() {
		return render.apply(this, arguments).then(function(sectionEl) {
			const toolbar = getToolbar(sectionEl);

			[
				[ _('Add remarks to bandix'), syncBandixRemarks, 'luci.bandix', 'bandix' ],
				[ _('Add remarks to bandix-plus'), syncBandixPlusRemarks, 'luci.bandix_plus', 'bandix-plus' ]
			].forEach(function(item) {
				const installed = !!installedObjects[item[2]];

				if (toolbar.hasChildNodes())
					toolbar.appendChild(document.createTextNode(' '));

				toolbar.appendChild(E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'title': installed
						? _('Send the remark and MAC address of every whitelist entry so the plugin shows device remarks.')
						: _('%s is not installed on this router.').format(item[3]),
					'disabled': installed ? null : '',
					'click': item[1]
				}, [ item[0] ]));
			});

			return sectionEl;
		});
	};
}

function moveAddButtonToTop(section) {
	const render = section.render;

	section.render = function() {
		return render.apply(this, arguments).then(function(sectionEl) {
			const createEl = sectionEl.querySelector('.cbi-tblsection-create');

			if (!createEl)
				return sectionEl;

			const toolbar = getToolbar(sectionEl);
			const first = toolbar.firstChild;

			Array.prototype.slice.call(createEl.childNodes).forEach(function(node) {
				toolbar.insertBefore(node, first);
				toolbar.insertBefore(document.createTextNode(' '), first);
			});

			createEl.remove();

			return sectionEl;
		});
	};
}

function removeStaticLeases(sectionId) {
	const mac = uci.get('accesspolicycontroller', sectionId, 'mac');
	const ipv4 = uci.get('accesspolicycontroller', sectionId, 'ipv4');

	if (!mac || !ipv4)
		return;

	uci.sections('dhcp', 'host').forEach(function(host) {
		if (host.ip === ipv4 && normalizeMacs(host.mac).indexOf(mac.toLowerCase()) !== -1)
			uci.remove('dhcp', host['.name']);
	});
}

function prepareStaticLeaseUpdate(original, values) {
	const oldMac = original.mac;
	const oldIp = original.ipv4;
	const oldName = original.name;

	if (!oldMac || !oldIp ||
	    (oldMac.toLowerCase() === (values.mac || '').toLowerCase() &&
	     oldIp === values.ipv4 && oldName === values.name))
		return null;

	const hosts = uci.sections('dhcp', 'host');
	const matches = hosts.filter(function(host) {
		return host.ip === oldIp && normalizeMacs(host.mac).indexOf(oldMac.toLowerCase()) !== -1;
	});

	if (!matches.length)
		return null;
	if (matches.length > 1)
		throw new Error(_('Multiple static DHCP leases match the original MAC and IPv4 address. Resolve the duplicates before saving.'));
	if (!values.mac || !values.ipv4)
		throw new Error(_('Cannot clear the MAC or IPv4 address while a matching static DHCP lease exists.'));

	const host = matches[0];
	const conflict = hosts.some(function(other) {
		if (other['.name'] === host['.name'])
			return false;

		return (values.ipv4 !== oldIp && other.ip === values.ipv4) ||
			(values.mac.toLowerCase() !== oldMac.toLowerCase() &&
			 normalizeMacs(other.mac).indexOf(values.mac.toLowerCase()) !== -1);
	});

	if (conflict)
		throw new Error(_('The new MAC or IPv4 address is already used by another static DHCP lease.'));

	return { host: host, oldMac: oldMac, values: values };
}

function updateStaticLease(update) {
	if (!update)
		return;

	const host = update.host;
	const values = update.values;
	const replaceMac = function(value) {
		return value.replace(/\S+/g, function(mac) {
			return mac.toLowerCase() === update.oldMac.toLowerCase() ? values.mac.toUpperCase() : mac;
		});
	};

	uci.set('dhcp', host['.name'], 'name', values.name);
	uci.set('dhcp', host['.name'], 'ip', values.ipv4);
	if (update.oldMac.toLowerCase() !== values.mac.toLowerCase())
		uci.set('dhcp', host['.name'], 'mac',
			Array.isArray(host.mac) ? host.mac.map(replaceMac) : replaceMac(host.mac));
}

function addStaticLeaseSync(section) {
	const addModalOptions = section.addModalOptions;

	section.addModalOptions = function(modalSection, sectionId) {
		const result = addModalOptions.apply(this, arguments);
		const map = modalSection.map;
		const save = map.save;
		const original = {
			name: uci.get('accesspolicycontroller', sectionId, 'name'),
			ipv4: uci.get('accesspolicycontroller', sectionId, 'ipv4'),
			mac: uci.get('accesspolicycontroller', sectionId, 'mac')
		};
		let syncError;

		map.save = function(callback, silent) {
			if (syncError) {
				syncError.remove();
				syncError = null;
			}
			const values = {};
			[ 'name', 'ipv4', 'mac' ].forEach(function(key) {
				const option = modalSection.children.find(function(child) { return child.option === key; });
				const value = option ? option.formvalue(sectionId) : null;
				values[key] = value == null ? uci.get('accesspolicycontroller', sectionId, key) : value;
			});

			let update;
			try {
				update = prepareStaticLeaseUpdate(original, values);
			}
			catch (e) {
				syncError = E('div', { 'class': 'alert-message danger' }, [ E('p', e.message) ]);
				map.root.insertBefore(syncError, map.root.firstChild);
				return Promise.reject(e);
			}

			return save.call(this, function() {
				updateStaticLease(update);
				if (callback)
					return callback();
			}, silent);
		};

		return result;
	};
}

function addStaticLeaseCleanup(section) {
	const handleRemove = section.handleRemove;

	section.handleRemove = function(sectionId) {
		removeStaticLeases(sectionId);
		delete staticButtons[sectionId];

		return handleRemove.apply(this, arguments);
	};
}

function addStaticLeaseButton(section) {
	addStaticLeaseCleanup(section);
	addStaticLeaseSync(section);

	section.render = function() {
		return form.GridSection.prototype.render.apply(this, arguments).then(function(sectionEl) {
			batchButton = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'title': _('Create static DHCP leases for all eligible whitelist entries.'),
				'click': promptStaticLeases
			});

			getToolbar(sectionEl).appendChild(batchButton);
			refreshStaticButtons();

			return sectionEl;
		});
	};

	section.renderRowActions = function(sectionId) {
		const tdEl = form.GridSection.prototype.renderRowActions.apply(this, arguments);
		const state = getStaticLeaseState(sectionId);
		const button = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'title': state.title,
			'disabled': state.disabled ? '' : null,
			'click': function() {
				promptStaticLease(sectionId);
			}
		}, [ _('Set as static') ]);

		staticButtons[sectionId] = button;

		if (tdEl.lastElementChild)
			tdEl.lastElementChild.appendChild(button);

		return tdEl;
	};
}

function addPolicyOption(section) {
	const option = section.option(form.ListValue, 'policy', _('Rate limit policy'));

	option.value('', _('None'));
	uci.sections('accesspolicycontroller', 'policy', function(policy) {
		if (policy.name)
			option.value(policy.name);
	});
	option.rmempty = true;
}

function addCommentOption(section) {
	const option = section.option(form.Value, 'comment', _('Comment'));
	option.rmempty = true;
}

function addRateOption(section, key, title) {
	let option = section.option(form.Value, key, title);
	option.rmempty = false;
	option.placeholder = '1.5';
	option.validate = validateRate;

	option = section.option(form.ListValue, '%s_unit'.format(key), '%s %s'.format(title, _('unit')));
	option.value('B/s');
	option.value('KB/s');
	option.value('MB/s');
	option.value('GB/s');
	option.default = 'MB/s';
	option.rmempty = false;
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load([ 'accesspolicycontroller', 'dhcp' ]),
			network.getNetworks(),
			rpc.list('luci.bandix', 'luci.bandix_plus').catch(function() {
				return {};
			})
		]).then(function(data) {
			networkObjects = data[1];
			installedObjects = data[2] || {};
		});
	},

	render: function() {
		let map;
		let section;
		let option;

		map = new form.Map('accesspolicycontroller', _('Access Policy Controller'),
			_('Control internet access on selected internal interfaces with whitelist or blacklist rules. Whitelisted devices can optionally receive bandwidth limits.'));
		map.tabbed = true;
		map.chain('dhcp');

		section = map.section(form.NamedSection, 'main', 'accesspolicycontroller', _('Overview'));
		section.anonymous = true;
		section.addremove = false;

		option = section.option(form.Flag, 'enabled', _('Enable'));
		option.rmempty = false;
		option.default = '0';

		option = section.option(form.ListValue, 'mode', _('Mode'));
		option.description = _('Whitelist mode blocks devices not on the whitelist. Blacklist mode blocks only devices on the blacklist.');
		option.value('whitelist', _('Whitelist mode'));
		option.value('blacklist', _('Blacklist mode'));
		option.default = 'whitelist';
		option.rmempty = false;

		option = section.option(form.Flag, 'block_router_access', _('Block router local access'));
		option.description = _('When enabled, whitelist mode permits only whitelisted devices to access the router when at least one valid whitelist entry exists; otherwise router access remains available to prevent lockout. Blacklist mode also blocks blacklisted devices from accessing it.');
		option.default = '0';
		option.rmempty = false;

		option = section.option(form.ListValue, 'chain_priority', _('Chain priority'));
		option.description = _('Controls when this access policy chain runs relative to other firewall chains. Lower values run first.');
		option.value('-300', _('Highest priority'));
		option.value('-150', _('High priority'));
		option.value('0', _('Normal priority'));
		option.value('50', _('Low priority'));
		option.default = '-300';
		option.rmempty = false;

		option = section.option(widgets.NetworkSelect, 'network', _('Application interfaces'));
		option.description = _('Select the internal interfaces where access policies apply. You can select more than one interface. Do not select WAN interfaces.');
		option.default = 'lan';
		option.multiple = true;
		option.nocreate = true;
		option.rmempty = false;

		option = section.option(form.Flag, 'dynamic_dhcp', _('Dynamic DHCP'));
		option.description = _('Dynamically allocate DHCP addresses on the selected application interfaces. If disabled, only clients having static leases will be served.');
		option.rmempty = false;
		option.cfgvalue = function() {
			const sections = getDhcpSections(getNetworks());

			return sections.length && sections.every(function(dhcp) {
				return dhcp.dynamicdhcp !== '0';
			}) ? '1' : '0';
		};
		option.write = function(sectionId, value) {
			const networkOption = this.map.lookupOption('network', sectionId);
			const networks = L.toArray(networkOption ? networkOption[0].formvalue(sectionId) : getNetworks());

			getDhcpSections(networks).forEach(function(dhcp) {
				if (value === '1')
					uci.unset('dhcp', dhcp['.name'], 'dynamicdhcp');
				else
					uci.set('dhcp', dhcp['.name'], 'dynamicdhcp', '0');
			});
		};
		option.remove = function() {};

		section = map.section(form.GridSection, 'policy', _('Rate limit policies'));
		section.anonymous = true;
		section.addremove = true;
		section.nodescriptions = true;
		section.filterrow = true;
		section.sortable = true;
		addNameOption(section, validatePolicyName);
		addCommentOption(section);
		addRateOption(section, 'upload', _('Upload limit'));
		addRateOption(section, 'download', _('Download limit'));
		moveAddButtonToTop(section);

		section = map.section(form.GridSection, 'whitelist', _('Whitelist'));
		section.anonymous = true;
		section.addremove = true;
		section.nodescriptions = true;
		section.filterrow = true;
		section.sortable = true;
		setDynamicDescription(section, describeFreeAddresses);
		addCommentOption(section);
		addNameOption(section);
		option = addAddressOptions(section, validateUniqueWhitelistIPv4);
		Object.defineProperty(option, 'placeholder', {
			get: function() {
				const suggestion = suggestFreeAddress();
				return suggestion ? _('e.g. %s').format(suggestion) : null;
			},
			set: function() {},
			configurable: true
		});
		addMacOption(section);
		addPolicyOption(section);
		addStaticLeaseButton(section);
		addBandixButtons(section);
		addSortButton(section, 'whitelist');
		moveAddButtonToTop(section);

		section = map.section(form.GridSection, 'blacklist', _('Blacklist'));
		setDynamicDescription(section, function() {
			return countEntries('blacklist');
		});
		section.anonymous = true;
		section.addremove = true;
		section.nodescriptions = true;
		section.filterrow = true;
		section.sortable = true;
		addCommentOption(section);
		addNameOption(section);
		addAddressOptions(section);
		addMacOption(section);
		addSortButton(section, 'blacklist');
		moveAddButtonToTop(section);

		return map.render();
	}
});