import { RULES, type CheckData } from "./checks/index.js";
import { readDhcp, type DhcpSummary } from "./commands/dhcp.js";
import { readRules, MANGLE_PROPLIST, RULE_PROPLIST } from "./commands/fw.js";
import { readResource, readTemperature } from "./commands/health.js";
import { readDefaultRoutes } from "./commands/routes.js";
import { readReverseProxyRules, readServices } from "./commands/services.js";
import { readAddresses, readWan } from "./commands/wan.js";
import type { DeviceProfile } from "./config/profile.js";
import type { RosClient } from "./ros/client.js";

export interface HomeData extends CheckData {
  temp: number | undefined;
  dhcp: DhcpSummary;
}

export interface Snapshot {
  data: Partial<HomeData>;
  /** Lỗi theo phần — để in "unavailable (…)" thay vì im lặng. */
  errors: Partial<Record<keyof HomeData, string>>;
}

/** Các dòng home view đọc thẳng — luôn tải, kể cả khi mọi luật đều tắt. */
const HOME_KEYS: ReadonlyArray<keyof HomeData> = ["resource", "temp", "wan", "addresses", "routes", "dhcp"];

/**
 * Dòng home view + `needs`/`optional` của các luật KHÔNG nằm trong alerts.disabled. Menu chỉ luật
 * đã tắt dùng tới thì không gửi request (tắt zero-hit ⇒ không đọc filter/nat/raw): lúc một client
 * khác (Home Assistant, WinBox) giữ router bận, mỗi request interface/firewall phải xếp hàng
 * ~300 ms, nên bớt request là cách hook giữ được hạn 2,7 s.
 */
export function neededKeys(device: DeviceProfile): Set<keyof HomeData> {
  const disabled = device.alerts?.disabled ?? [];
  const keys = new Set<keyof HomeData>(HOME_KEYS);
  for (const rule of RULES) {
    if (disabled.includes(rule.id)) continue;
    for (const k of [...rule.needs, ...(rule.optional ?? [])]) keys.add(k);
  }
  return keys;
}

/**
 * Những gì home view và các luật đang bật cần, đọc một lượt song song (client tự giới hạn đồng
 * thời). Luật kiểm chỉ dùng dữ liệu này — không gọi REST riêng (§7).
 */
export async function loadSnapshot(client: RosClient, device: DeviceProfile): Promise<Snapshot> {
  // Hàm đọc, chưa phải request: chỉ mục cần mới được gọi bên dưới. Thứ tự khoá = thứ tự gửi.
  const readers: { [K in keyof HomeData]: () => Promise<HomeData[K]> } = {
    resource: () => readResource(client),
    temp: () => readTemperature(client),
    update: () => client.single("/system/package/update", { proplist: ["channel", "installed-version", "latest-version"] }),
    wan: () => readWan(client, device.line_map),
    addresses: () => readAddresses(client),
    routes: () => readDefaultRoutes(client),
    dhcp: () => readDhcp(client),
    mangle: () => readRules(client, "mangle", MANGLE_PROPLIST),
    filter: () => readRules(client, "filter", RULE_PROPLIST),
    nat: () => readRules(client, "nat", RULE_PROPLIST),
    raw: () => readRules(client, "raw", RULE_PROPLIST),
    services: () => readServices(client),
    reverseProxyRules: () => readReverseProxyRules(client),
    macServer: () => client.single("/tool/mac-server", { proplist: ["allowed-interface-list"] }),
    macWinbox: () => client.single("/tool/mac-server/mac-winbox", { proplist: ["allowed-interface-list"] }),
    netwatch: () => client.list("/tool/netwatch", { proplist: ["host", "disabled"] }),
    bridgePorts: () => client.list("/interface/bridge/port", { proplist: ["interface", "bridge", "disabled", "dynamic", "bpdu-guard"] }),
    ethernet: () => client.list("/interface/ethernet", { proplist: ["name", "loop-protect"] }),
  };
  const needed = neededKeys(device);
  const keys = (Object.keys(readers) as Array<keyof HomeData>).filter((k) => needed.has(k));
  const settled = await Promise.allSettled(keys.map((k) => readers[k]()));
  const snap: Snapshot = { data: {}, errors: {} };
  settled.forEach((r, i) => {
    const k = keys[i] as keyof HomeData;
    if (r.status === "fulfilled") (snap.data as Record<string, unknown>)[k] = r.value;
    else snap.errors[k] = r.reason instanceof Error ? r.reason.message : String(r.reason);
  });
  return snap;
}
