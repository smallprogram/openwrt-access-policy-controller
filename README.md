# openwrt-access-policy-controller

`luci-app-accesspolicycontroller` is a LuCI JavaScript application for OpenWrt
25.12 and firewall4. It controls forwarding traffic from a selected LAN
network with an nftables whitelist or blacklist and can shape whitelisted
devices with `tc` and IFB.

## Build

Copy `luci-app-accesspolicycontroller` into an OpenWrt 25.12 build tree, then
compile the package:

```sh
make package/luci-app-accesspolicycontroller/compile V=s
```

Or add to `feeds.conf.default`

```
src-git accesspolicycontroller https://github.com/smallprogram/openwrt-access-policy-controller.git;main
```


The package depends on firewall4's `nftables`, `tc-full`, `ip-full`, IFB, HTB,
mirred, flower, and scheduler kernel modules. Its init script is enabled during
package installation.

## Configuration

Open **Services -> Access Policy Controller** in LuCI.

- **Overview** selects the LAN logical network, enables the controller, and
	selects whitelist or blacklist mode. It can also block router local access:
	in whitelist mode, only whitelisted devices can access the router; in
	blacklist mode, blacklisted devices cannot access the router. To prevent
	lockout, router access remains available in whitelist mode until at least one
	valid whitelist entry exists.
	The **Dynamic DHCP** checkbox toggles the `dynamicdhcp` option of the DHCP
	server on every selected application interface, like the same switch in the
	interface's DHCP settings.
- **Rate limit policies** define decimal upload and download limits with B/s,
	KB/s, MB/s, or GB/s units.
- **Whitelist** permits matching devices in whitelist mode and optionally
	assigns a rate limit policy. All other forwarded traffic from the selected
	LAN network is dropped. **Set as static** asks for a lease time
	(default `12h`, minimum `2m`, or `infinite`) and creates a static DHCP lease
	(name, IPv4, MAC, lease time) from the entry; it is disabled when the
	name, IPv4 or MAC is missing, or when a static lease with that MAC or IPv4
	already exists. The lease is staged and takes effect on **Save & Apply**.
	**Set all as static** (above the table) does the same for every eligible
	entry at once with a single lease time.
	**Add remarks to bandix** and **Add remarks to bandix-plus** send each
	entry's comment and MAC address to
	[luci-app-bandix](https://github.com/timsaya/luci-app-bandix) (`luci.bandix`
	`setHostname`) or
	[luci-app-bandix-plus](https://github.com/timsaya/luci-app-bandix-plus)
	(`luci.bandix_plus` `setDeviceHostname`) so those apps show the comment as
	the device name. Entries without a comment or MAC address, or whose comment
	contains `"`, `\` or control characters, are skipped. bandix-plus only accepts
	remarks for devices it has already seen, so unseen devices are skipped and
	reported; run the action again after they connect. For bandix-plus, the
	monitored interface is taken from the device list; for devices it has not
	seen yet, it is the monitored interface (`bandix_plus.general.iface`) that
	belongs to the application interface containing the entry's IPv4 address, or
	the only monitored interface if there is just one. The buttons are
	disabled when the corresponding app is not installed.
	Deleting a whitelist entry also removes the static lease with the same MAC
	and IPv4 address, if one exists.
	Editing an entry synchronizes its name, MAC and IPv4 address to the unique
	static lease matching its previous MAC and IPv4 address, regardless of how
	that lease was created; other lease settings are preserved. Clearing the MAC
	or IPv4 address, conflicting with another static lease, or matching multiple
	leases prevents saving until the conflict is resolved. Changes take effect
	on **Save & Apply**.
	The Whitelist header lists the IPv4 addresses still free in the subnet of
	each application interface (excluding the router address and addresses used
	by whitelist entries or static leases), flags duplicate whitelist addresses,
	and the IPv4 field suggests the first free address for new entries. An IPv4
	address already used by another whitelist entry is rejected.
	Both the Whitelist and Blacklist headers show the total number of entries
	and a **Sort by IPv4** button that reorders the entries by IPv4 address in
	ascending order (entries without an IPv4 address go last). The **Add**
	button of each table sits above the table so it stays reachable with long
	lists.
- **Blacklist** drops matching devices in blacklist mode while other traffic
	continues through firewall4 normally.

When an entry has both an address and a MAC address, both values must match.
An IPv4 address, IPv6 address, or MAC address can be used independently.

## Traffic Control

The controller creates an HTB root qdisc on the selected LAN device and an IFB
device named `apcifb0`. It will not replace an existing root qdisc, so disable
or remove an existing SQM/qdisc configuration before applying rate limits.
