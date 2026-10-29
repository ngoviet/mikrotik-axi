import { describe, expect, it } from "vitest";
import { commentGroup, duplicateMarks, mssAfterAccept, mssRaise, zeroHitGroups } from "../src/checks/firewall.js";
import { RULE_IDS, RULES, type CheckData } from "../src/checks/index.js";
import type { Dataset } from "./helpers/fake-router.js";
import { fakeRouter, loadDataset } from "./helpers/fake-router.js";
import { CREDS, runCli, TEST_PROFILE } from "./helpers/run.js";

type Rows = Array<Record<string, string>>;

async function alertIds(
  mutate?: (ds: Dataset) => void,
  profile: unknown = TEST_PROFILE,
): Promise<{ ids: string[]; out: string; paths: string[] }> {
  const ds = loadDataset("ccr2004");
  mutate?.(ds);
  const router = fakeRouter(ds, CREDS);
  const { out } = await runCli([], { transport: router.transport, profile });
  const block = /^alerts\[\d+\]\{id,message\}:\n((?: {2}.*\n)+)/m.exec(out)?.[1] ?? "";
  const paths = router.requests.map((r) => r.url.pathname.replace(/^\/rest/, ""));
  return { ids: block.split("\n").filter(Boolean).map((l) => l.trim().split(",")[0]!), out, paths };
}

const withDisabled = (disabled: string[]) => {
  const profile = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: { alerts?: object } } };
  profile.devices.ccr2004.alerts = { disabled };
  return profile;
};

const BASELINE = ["no-netwatch", "mac-server", "loop-protect", "zero-hit", "dup-mark", "version"];

describe("alerts on the CCR2004 fixture (mirrors the documented real state)", () => {
  it("baseline", async () => {
    expect((await alertIds()).ids).toEqual(BASELINE);
  });

  it("pppoe-down uses expect.pppoe_running when set", async () => {
    const profile = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: { expect?: object } } };
    profile.devices.ccr2004.expect = { pppoe_running: 41 };
    const { ids, out } = await alertIds(undefined, profile);
    expect(ids[0]).toBe("pppoe-down");
    expect(out).toContain("pppoe-down,40/41 pppoe running");
  });

  // Router một phiên: pppoe1 thẳng trên ether1. Không truyền address ⇒ /ip/address không có dòng cho pppoe1.
  const onePppoe = (address?: string) => (ds: Dataset) => {
    ds["/interface/pppoe-client"] = [{ ".id": "*1", name: "pppoe1", interface: "ether1", running: "true", disabled: "false" }];
    if (address) (ds["/ip/address"] as Rows).push({ ".id": "*2", address, network: "100.64.0.1", interface: "pppoe1", dynamic: "true", disabled: "false" });
  };

  it("pppoe-no-ip: the session runs but /ip/address has nothing for its interface", async () => {
    const { ids, out } = await alertIds(onePppoe());
    expect(ids[0]).toBe("pppoe-no-ip");
    expect(out).toContain('pppoe-no-ip,"1 running pppoe session(s) without an IPv4 address carry no traffic: pppoe1"');
    expect(out).toMatch(/^wan: 1\/1 pppoe running · 0 with IP$/m);
    expect(out).toMatch(/^help\[2\]: Run `mikrotik-axi wan ips` for public IPs per session,/m);
  });

  it("pppoe-no-ip stays quiet when the session has its address", async () => {
    const { ids, out } = await alertIds(onePppoe("198.51.100.17/32"));
    expect(ids).toEqual(BASELINE);
    expect(out).toMatch(/^wan: 1\/1 pppoe running · 1 with IP$/m);
  });

  it("pppoe-no-ip names only running sessions; a disabled address counts as none", async () => {
    const { ids, out } = await alertIds((ds) => {
      const p = ds["/interface/pppoe-client"] as Rows;
      p.find((r) => r["name"] === "pppoe-out20")!["running"] = "false";
      const a = ds["/ip/address"] as Rows;
      a.find((x) => x["interface"] === "pppoe-out5")!["disabled"] = "true";
      ds["/ip/address"] = a.filter((x) => !["pppoe-out17", "pppoe-out20"].includes(x["interface"]!));
    });
    // pppoe-out20 không chạy ⇒ việc của pppoe-down; pppoe-out241 đã tắt ⇒ không tính.
    expect(ids.slice(0, 2)).toEqual(["pppoe-down", "pppoe-no-ip"]);
    expect(out).toContain('pppoe-no-ip,"2 running pppoe session(s) without an IPv4 address carry no traffic: pppoe-out5, pppoe-out17"');
    expect(out).toContain('wan: "39/40 pppoe running (1 disabled) · 37 with IP · lines 8/8/7/8/8 (short: Line 3 7/8)"');
  });

  it("unreadable /ip/address skips pppoe-no-ip and drops only the IP count", async () => {
    const ds = loadDataset("ccr2004");
    const router = fakeRouter(ds, CREDS, {
      fail: { "/ip/address": { status: 403, headers: { "content-type": "application/json" }, body: "{}" } },
    });
    const { out, code } = await runCli([], { transport: router.transport });
    expect(code).toBe(0);
    expect(out).toMatch(/^wan: 40\/40 pppoe running \(1 disabled\) · lines 8\/8\/8\/8\/8$/m);
    expect(out).toMatch(/^checks_skipped: pppoe-no-ip \(data unavailable\)$/m);
  });

  it("main-default fires on two active defaults and on an unexpected gateway", async () => {
    const two = await alertIds((ds) => {
      (ds["/ip/route"] as Rows).find((r) => r["gateway"] === "pppoe-out2" && r["routing-table"] === "main")!["active"] = "true";
    });
    expect(two.out).toContain("main-default,table main has 2 active default routes via 2 interfaces (expected 1)");

    const profile = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: { expect?: object } } };
    profile.devices.ccr2004.expect = { main_default_gateway: "pppoe-out9" };
    expect((await alertIds(undefined, profile)).out).toContain("main-default,\"main default via pppoe-out1, expected pppoe-out9\"");
  });

  it("main-default counts egress interfaces: two recursive defaults via one session are one path", async () => {
    const recursive = (ds: Dataset, secondVia = "pppoe-out1") => {
      const routes = ds["/ip/route"] as Rows;
      routes.find((r) => r["gateway"] === "pppoe-out1" && r["routing-table"] === "main")!["active"] = "false";
      routes.push(
        { ".id": "*90001", "dst-address": "0.0.0.0/0", gateway: "9.9.9.9", "immediate-gw": "9.9.9.9%pppoe-out1", distance: "1", "routing-table": "main", active: "true", dynamic: "false", disabled: "false", "check-gateway": "ping" },
        { ".id": "*90002", "dst-address": "0.0.0.0/0", gateway: "208.67.222.222", "immediate-gw": `208.67.222.222%${secondVia}`, distance: "1", "routing-table": "main", active: "true", dynamic: "false", disabled: "false", "check-gateway": "ping" },
      );
    };
    const one = await alertIds((ds) => recursive(ds));
    expect(one.ids).not.toContain("main-default");
    expect(one.out).toContain('main_default: "pppoe-out1 via 9.9.9.9, 208.67.222.222 (2 active of 42)"');

    const split = await alertIds((ds) => recursive(ds, "pppoe-out2"));
    expect(split.out).toContain("main-default,table main has 2 active default routes via 2 interfaces (expected 1)");

    const profile = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: { expect?: object } } };
    profile.devices.ccr2004.expect = { main_default_gateway: "pppoe-out1" };
    expect((await alertIds((ds) => recursive(ds), profile)).ids).not.toContain("main-default");
  });

  it("no-netwatch clears once an enabled netwatch exists", async () => {
    const { ids } = await alertIds((ds) => (ds["/tool/netwatch"] = [{ ".id": "*1", host: "1.1.1.1", disabled: "false" }]));
    expect(ids).not.toContain("no-netwatch");
  });

  it("mss-order: a change-mss moved after the first forward accept", async () => {
    const { ids, out } = await alertIds((ds) => {
      const m = ds["/ip/firewall/mangle"] as Rows;
      const [mss] = m.splice(3, 1); // GIA_DINH_FIX_MSS_1
      m.push(mss!);
    });
    expect(ids).toContain("mss-order");
    expect(out).toContain("GIA_DINH_FIX_MSS_1");
  });

  it("mss-raise: numeric new-mss without tcp-mss", async () => {
    const { ids } = await alertIds((ds) => delete (ds["/ip/firewall/mangle"] as Rows)[0]!["tcp-mss"]);
    expect(ids).toContain("mss-raise");
  });

  it("service-open reads available-from, never address", async () => {
    const open = await alertIds((ds) => ((ds["/ip/service"] as Rows).find((s) => s["name"] === "ssh")!["available-from"] = ""));
    expect(open.out).toContain('service-open,"management service(s) open to any source: ssh"');
    // address có giá trị nhưng available-from rỗng ⇒ vẫn mở (bẫy #5)
    const trap = await alertIds((ds) => {
      const www = (ds["/ip/service"] as Rows).find((s) => s["name"] === "www")!;
      www["address"] = "192.168.100.0/24";
      www["available-from"] = "";
    });
    expect(trap.out).toContain("open to any source: www");
  });

  it("zero-hit is skipped right after a reboot", async () => {
    const { ids } = await alertIds((ds) => ((ds["/system/resource"] as Record<string, string>)["uptime"] = "3h"));
    expect(ids).not.toContain("zero-hit");
  });

  it("alerts.disabled in the profile silences rules", async () => {
    const profile = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: { alerts?: object } } };
    profile.devices.ccr2004.alerts = { disabled: ["zero-hit", "version"] };
    expect((await alertIds(undefined, profile)).ids).toEqual(["no-netwatch", "mac-server", "loop-protect", "dup-mark"]);
  });

  it("a disabled check costs no request: filter/nat/raw feed only zero-hit, netwatch only no-netwatch", async () => {
    const ONLY_FOR_DISABLED = ["/ip/firewall/filter", "/ip/firewall/nat", "/ip/firewall/raw", "/tool/netwatch"];
    const all = await alertIds();
    expect(all.paths).toEqual(expect.arrayContaining(ONLY_FOR_DISABLED));
    const off = await alertIds(undefined, withDisabled(["zero-hit", "no-netwatch"]));
    for (const p of ONLY_FOR_DISABLED) expect(off.paths).not.toContain(p);
    // mangle vẫn cần cho mss-order/mss-raise/dup-mark; reverse-proxy là dữ liệu tùy chọn của service-open.
    expect(off.paths).toEqual(expect.arrayContaining(["/ip/firewall/mangle", "/ip/reverse-proxy", "/ip/address"]));
    expect(off.paths).toHaveLength(all.paths.length - ONLY_FOR_DISABLED.length);
    expect(off.ids).toEqual(["mac-server", "loop-protect", "dup-mark", "version"]);
    expect(off.out).not.toContain("checks_skipped");
  });

  it("disabling service-open also drops the /ip/service and /ip/reverse-proxy reads", async () => {
    const { paths } = await alertIds(undefined, withDisabled(["service-open"]));
    expect(paths).not.toContain("/ip/service");
    expect(paths).not.toContain("/ip/reverse-proxy");
  });

  it("missing data is reported as checks_skipped, not silently ignored", async () => {
    const ds = loadDataset("ccr2004");
    const router = fakeRouter(ds, CREDS, {
      fail: { "/ip/firewall/mangle": { status: 403, headers: { "content-type": "application/json" }, body: "{}" } },
    });
    const { out, code } = await runCli([], { transport: router.transport });
    expect(code).toBe(0);
    expect(out).toMatch(/^checks_skipped: "dup-mark, mss-order, mss-raise, zero-hit \(data unavailable\)"$/m);
  });

  it("caps the home view at 20 lines even when every rule fires", async () => {
    const ds = loadDataset("ccr2004");
    (ds["/ip/route"] as Rows).forEach((r) => (r["active"] = "true"));
    (ds["/ip/service"] as Rows).forEach((s) => (s["available-from"] = ""));
    const m = ds["/ip/firewall/mangle"] as Rows;
    delete m[0]!["tcp-mss"];
    m.push(m.splice(3, 1)[0]!);
    (ds["/interface/pppoe-client"] as Rows).slice(0, 3).forEach((p) => (p["running"] = "false"));
    ds["/ip/address"] = (ds["/ip/address"] as Rows).filter((a) => a["interface"] !== "pppoe-out10");
    const { out } = await runCli([], { transport: fakeRouter(ds, CREDS).transport });
    expect(out.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
    expect(out).toMatch(/^ {2}more,"?\d+ more/m);
  });

  it("profile validation knows every rule id", () => {
    expect(RULE_IDS).toHaveLength(12);
  });
});

describe("rule data declarations (the snapshot loads only these)", () => {
  it("each rule reads only what it declares in needs or optional", () => {
    const sample: CheckData = {
      resource: {},
      update: {},
      wan: { total: 0, running: 0, disabled: 0, down: [], lines: [], sessions: [] },
      addresses: [],
      routes: new Map(),
      mangle: [],
      filter: [],
      nat: [],
      raw: [],
      services: [],
      reverseProxyRules: 0,
      macServer: {},
      macWinbox: {},
      netwatch: [],
      bridgePorts: [],
      ethernet: [],
    };
    for (const rule of RULES) {
      const read = new Set<string>();
      const data = new Proxy(sample, {
        get: (target, key, receiver) => {
          read.add(String(key));
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      rule.run(data, { url: "https://192.0.2.1" });
      const declared: string[] = [...rule.needs, ...(rule.optional ?? [])];
      expect([...read].filter((k) => !declared.includes(k)), rule.id).toEqual([]);
    }
  });
});

describe("firewall analysis (pure)", () => {
  const r = (o: Record<string, string>) => ({ disabled: "false", ...o });

  it("mssAfterAccept is per chain", () => {
    const rules = [
      r({ chain: "prerouting", action: "accept" }),
      r({ chain: "forward", action: "change-mss", "new-mss": "1452" }),
      r({ chain: "forward", action: "accept" }),
      r({ chain: "forward", action: "change-mss", "new-mss": "1452", comment: "late" }),
      r({ chain: "forward", action: "change-mss", disabled: "true" }),
    ];
    expect(mssAfterAccept(rules)).toEqual([{ idx: 3, chain: "forward", comment: "late", firstAccept: 2 }]);
  });

  it("mssRaise ignores clamp-to-pmtu and filtered rules", () => {
    const rules = [
      r({ action: "change-mss", "new-mss": "clamp-to-pmtu" }),
      r({ action: "change-mss", "new-mss": "1452", "tcp-mss": "1453-65535" }),
      r({ action: "change-mss", "new-mss": "1400", chain: "forward" }),
    ];
    expect(mssRaise(rules).map((x) => x.idx)).toEqual([2]);
  });

  it("duplicateMarks groups by chain + source + mark", () => {
    const m = { chain: "prerouting", action: "mark-routing", "src-address": "10.0.0.0/24", "new-routing-mark": "t1", comment: "Mark-V1" };
    expect(duplicateMarks([r(m), r({ ...m, "new-routing-mark": "t2" }), r(m)])).toEqual([
      { key: "prerouting|10.0.0.0/24|t1", label: "Mark-V1", idx: [0, 2] },
    ]);
  });

  it("zero-hit groups by comment stem; partially used groups are fine", () => {
    expect(commentGroup("TRF-grass-po12")).toBe("TRF-grass-po*");
    expect(commentGroup("drop invalid")).toBe("drop invalid");
    const rules = [
      r({ comment: "A-1", packets: "0" }),
      r({ comment: "A-2", packets: "0" }),
      r({ comment: "B-1", packets: "0" }),
      r({ comment: "B-2", packets: "5" }),
      r({ comment: "Camera 192.168.10.0", packets: "0" }),
      r({ packets: "0" }),
      r({ packets: "0", dynamic: "true" }),
    ];
    expect(zeroHitGroups({ mangle: rules })).toEqual([
      { group: "A-*", table: "mangle", count: 2 },
      { group: "(no comment)", table: "mangle", count: 1 },
      { group: "Camera 192.168.10.0", table: "mangle", count: 1 },
    ]);
  });
});
