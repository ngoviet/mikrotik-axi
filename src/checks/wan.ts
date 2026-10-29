import type { WanSummary } from "../commands/wan.js";
import { toBool, type RosRecord } from "../ros/normalize.js";

/** IP theo interface từ /ip/address: bỏ địa chỉ tắt, bỏ hậu tố /32 của phiên PPPoE. */
export function ipByInterface(addrs: RosRecord[]): Map<string, string> {
  const ipOf = new Map<string, string>();
  for (const a of addrs) {
    if (toBool(a["disabled"], "disabled") || !a["interface"] || !a["address"]) continue;
    ipOf.set(a["interface"], a["address"].replace(/\/32$/, ""));
  }
  return ipOf;
}

/**
 * pppoe-no-ip: phiên `running` mà interface không có IPv4 trong /ip/address ⇒ không đi được gói nào.
 * Đã gặp thật: WAN chập chờn, phiên nối lại, monitor báo connected kèm local-address nhưng địa chỉ
 * động không về /ip/address — mất Internet hàng giờ trong khi `running` vẫn true.
 */
export function runningWithoutIp(wan: WanSummary, ipOf: Map<string, string>): string[] {
  return wan.sessions.filter((s) => s.running && !s.disabled && !ipOf.has(s.name)).map((s) => s.name);
}
