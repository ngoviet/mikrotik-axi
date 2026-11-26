import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { canonicalAddress } from "../src/commands/writes.js";
import { TransportError } from "../src/ros/transport.js";
import { portSpecIncludes } from "../src/write/protected.js";
import { sameValue } from "../src/write/ops.js";
import type { Dataset, FakeRouter } from "./helpers/fake-router.js";
import { fakeRouter, loadDataset } from "./helpers/fake-router.js";
import { CREDS, runCli, TEST_PROFILE } from "./helpers/run.js";

type Rows = Array<Record<string, string>>;

const PROFILE = structuredClone(TEST_PROFILE) as typeof TEST_PROFILE & { devices: { ccr2004: Record<string, unknown> } };
PROFILE.devices.ccr2004["protected"] = { nat_dst_ports: [80, 443], comment_prefixes: ["HA_", "MSS_"] };

let snapDir: string;
let router: FakeRouter;
let ds: Dataset;

beforeEach(() => {
  snapDir = mkdtempSync(join(tmpdir(), "mikrotik-axi-snap-"));
  ds = loadDataset("ccr2004");
  router = fakeRouter(ds, CREDS);
});

const cli = (argv: string[], opts: { env?: Record<string, string>; transport?: FakeRouter["transport"] } = {}) =>
  runCli(argv, {
    transport: opts.transport ?? router.transport,
    profile: PROFILE,
    env: { MIKROTIK_AXI_SNAPSHOT_DIR: snapDir, ...opts.env },
    runtime: { restartWaitMs: 0 },
  });

const writes = () => router.requests.filter((r) => r.method !== "GET");
const filterRule = (id: string) => (ds["/ip/firewall/filter"] as Rows).find((r) => r[".id"] === id)!;
const snapshotPath = (out: string): string => JSON.parse(/^snapshot: (".*")$/m.exec(out)![1]!) as string;
const ISOLATE = () => (ds["/ip/firewall/filter"] as Rows).find((r) => r["comment"] === "drop invalid")![".id"]!;

describe("write flow (§6)", () => {
  it("dry-run by default: prints the plan, writes nothing, no snapshot", async () => {
    const id = ISOLATE();
    const { out, code } = await cli(["fw", "filter", "disable", id]);
    expect(code).toBe(0);
    expect(out).toMatch(/^result: dry-run \(nothing changed\)$/m);
    expect(out).toContain("disabled: false → true");
    expect(out).toContain(`PATCH,/ip/firewall/filter/${id},disabled=true`);
    expect(out).toMatch(/^revert: set disabled=false on \/ip\/firewall\/filter \*/m);
    expect(out).toContain("Run the same command with --confirm to apply");
    expect(writes()).toHaveLength(0);
    expect(readdirSync(snapDir)).toHaveLength(0);
  });

  it("--confirm: snapshot → write → read back → revert command; revert restores", async () => {
    const id = ISOLATE();
    const applied = await cli(["fw", "filter", "disable", id, "--confirm"]);
    expect(applied.code).toBe(0);
    expect(applied.out).toMatch(/^result: applied$/m);
    expect(applied.out).toMatch(/^verified: disabled=true$/m);
    expect(filterRule(id)["disabled"]).toBe("true");
    const snap = snapshotPath(applied.out);
    const saved = JSON.parse(readFileSync(snap, "utf8"));
    expect(saved).toMatchObject({ version: 1, device: "ccr2004", identity: "CCR2004", command: `fw filter disable ${id}` });
    expect(saved.before.disabled).toBe("false");
    expect(saved.revert).toEqual({ op: "set", menu: "/ip/firewall/filter", id, body: { disabled: "false" } });
    expect(applied.out).toContain(`mikrotik-axi revert`);

    const dry = await cli(["revert", snap]);
    expect(dry.out).toMatch(/^result: dry-run/m);
    expect(filterRule(id)["disabled"]).toBe("true");
    const undone = await cli(["revert", snap, "--confirm"]);
    expect(undone.code).toBe(0);
    expect(undone.out).toMatch(/^result: applied$/m);
    expect(undone.out).toMatch(/^reverting: /m);
    expect(filterRule(id)["disabled"]).toBe("false");
  });

  it("idempotent: already in the desired state ⇒ no-op, no write, no snapshot", async () => {
    const { out, code } = await cli(["fw", "filter", "enable", ISOLATE(), "--confirm"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^result: no-op$/m);
    expect(out).toMatch(/^reason: already disabled=false$/m);
    expect(writes()).toHaveLength(0);
    expect(readdirSync(snapDir)).toHaveLength(0);
  });

  it("read-back mismatch ⇒ `write did not take effect`, exit 1, snapshot kept", async () => {
    const silent = fakeRouter(ds, CREDS, { ignoreWrites: true });
    const { out, code } = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"], { transport: silent.transport });
    expect(code).toBe(1);
    expect(out).toMatch(/^error: "write did not take effect: disabled is false, wanted true"$/m);
    expect(out).toContain("revert");
    expect(readdirSync(join(snapDir, "ccr2004"))).toHaveLength(1);
  });

  it("MIKROTIK_AXI_READ_ONLY=1 refuses --confirm (dry-run still allowed)", async () => {
    const env = { MIKROTIK_AXI_READ_ONLY: "1" };
    const dry = await cli(["fw", "filter", "disable", ISOLATE()], { env });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("Writes are disabled here");
    const real = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"], { env });
    expect(real.code).toBe(1);
    expect(real.out).toMatch(/^code: WRITE_REFUSED$/m);
    expect(writes()).toHaveLength(0);
  });

  // Chỉ nhận đúng "1" là fail-open: đặt `=true` vẫn ghi được.
  it.each(["true", "yes", "ON", " 1 "])("MIKROTIK_AXI_READ_ONLY=%j also refuses --confirm", async (value) => {
    const real = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"], { env: { MIKROTIK_AXI_READ_ONLY: value } });
    expect(real.code).toBe(1);
    expect(real.out).toMatch(/^code: WRITE_REFUSED$/m);
    expect(writes()).toHaveLength(0);
  });

  it("MIKROTIK_AXI_READ_ONLY=0 leaves writes enabled", async () => {
    const real = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"], { env: { MIKROTIK_AXI_READ_ONLY: "0" } });
    expect(real.code).toBe(0);
    expect(real.out).toMatch(/^result: applied$/m);
  });

  it("--no-identity-check is rejected for writes", async () => {
    const { code, out } = await cli(["fw", "filter", "disable", ISOLATE(), "--no-identity-check"]);
    expect(code).toBe(2);
    expect(out).toContain("not allowed for write commands");
    expect(router.requests).toHaveLength(0);
  });

  it("identity mismatch stops a write before reading the target", async () => {
    ds["/system/identity"] = { name: "other-router" };
    const { code } = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"]);
    expect(code).toBe(1);
    expect(router.requests.map((r) => r.url.pathname)).toEqual(["/rest/system/identity", "/rest/system/identity"]);
  });

  it("protected NAT port and comment prefix are refused, even as dry-run", async () => {
    const nat = ds["/ip/firewall/nat"] as Rows;
    const ha = nat.find((r) => r["comment"] === "HA_HTTPS")!;
    ha["comment"] = "public https"; // chỉ còn dst-port 443 bảo vệ nó
    const byPort = await cli(["fw", "nat", "disable", ha[".id"]!]);
    expect(byPort.code).toBe(1);
    expect(byPort.out).toContain("dst-port 443 includes protected port 443");

    const mss = (ds["/ip/firewall/mangle"] as Rows)[0]!;
    const byComment = await cli(["fw", "mangle", "disable", mss[".id"]!]);
    expect(byComment.out).toContain('comment \\"MSS_ALL_LAN_OUT\\" has protected prefix MSS_');
    expect(byComment.out).toMatch(/^code: WRITE_REFUSED$/m);
  });

  it("dynamic rules are refused at plan time", async () => {
    const { code, out } = await cli(["fw", "filter", "disable", "*1"]);
    expect(code).toBe(1);
    expect(out).toContain("is dynamic and cannot be modified");
  });

  it("only .id is accepted (idx shifts), unknown .id names the listing command", async () => {
    expect((await cli(["fw", "filter", "disable", "3"])).code).toBe(2);
    const missing = await cli(["fw", "filter", "disable", "*ABCDEF"]);
    expect(missing.code).toBe(2);
    expect(missing.out).toContain("fw filter --fields idx,id,chain,action,comment");
  });
});

describe("addr-list", () => {
  it("add → idempotent → remove → revert re-adds", async () => {
    const add = await cli(["addr-list", "add", "AXI_TEST", "192.0.2.7", "--comment", "AXI_TEST_unit", "--confirm"]);
    expect(add.code).toBe(0);
    expect(add.out).toMatch(/^changes\[1\]: add list=AXI_TEST address=192.0.2.7 comment=AXI_TEST_unit$/m);
    const list = () => (ds["/ip/firewall/address-list"] as Rows).filter((r) => r["list"] === "AXI_TEST");
    expect(list()).toHaveLength(1);

    expect((await cli(["addr-list", "add", "AXI_TEST", "192.0.2.7", "--confirm"])).out).toMatch(/^result: no-op$/m);

    const rm = await cli(["addr-list", "remove", "AXI_TEST", "192.0.2.7", "--confirm"]);
    expect(rm.code).toBe(0);
    expect(list()).toHaveLength(0);
    const back = await cli(["revert", snapshotPath(rm.out), "--confirm"]);
    expect(back.code).toBe(0);
    expect(list()).toEqual([expect.objectContaining({ address: "192.0.2.7", comment: "AXI_TEST_unit" })]);
  });

  it("rejects comma lists (trap #3), dynamic entries and protected comments", async () => {
    expect((await cli(["addr-list", "add", "X", "10.0.0.1,10.0.0.2"])).code).toBe(2);
    expect((await cli(["addr-list", "remove", "blocked", "203.0.113.66"])).out).toContain("is dynamic");
    expect((await cli(["addr-list", "remove", "HA_ALLOW", "192.168.100.10"])).out).toContain("protected prefix HA_");
  });

  // RouterOS lưu `1.2.3.4/32` thành `1.2.3.4`: không chuẩn hoá thì remove báo no-op dù entry còn đó.
  it("writes IPv4 the way RouterOS stores it, so /32 adds and removes match", async () => {
    const add = await cli(["addr-list", "add", "AXI_TEST", "192.0.2.8/32", "--confirm"]);
    expect(add.code).toBe(0);
    expect(add.out).toMatch(/^changes\[1\]: add list=AXI_TEST address=192.0.2.8$/m);
    const rows = () => (ds["/ip/firewall/address-list"] as Rows).filter((r) => r["list"] === "AXI_TEST");
    expect(rows()).toEqual([expect.objectContaining({ address: "192.0.2.8" })]);
    expect((await cli(["addr-list", "add", "AXI_TEST", "192.0.2.8/32", "--confirm"])).out).toMatch(/^result: no-op$/m);
    const rm = await cli(["addr-list", "remove", "AXI_TEST", "192.0.2.8/32", "--confirm"]);
    expect(rm.out).toMatch(/^result: applied$/m);
    expect(rows()).toHaveLength(0);
  });

  it("sends the network address for a CIDR with host bits", async () => {
    await cli(["addr-list", "add", "AXI_TEST", "10.0.0.5/24", "--confirm"]);
    expect(writes().map((r) => r.body)).toEqual(['{"list":"AXI_TEST","address":"10.0.0.0/24"}']);
  });
});

describe("pppoe restart", () => {
  it("disables then enables, warns when it carries the main default", async () => {
    const dry = await cli(["pppoe", "restart", "pppoe-out1"]);
    expect(dry.out).toContain("pppoe-out1 carries the active main default route");
    const { out, code } = await cli(["pppoe", "restart", "pppoe-out1", "--confirm"]);
    expect(code).toBe(0);
    expect(writes().map((r) => r.body)).toEqual(['{"disabled":"true"}', '{"disabled":"false"}']);
    expect(out).toMatch(/^verified: disabled=false; running=true$/m);
  });

  it("warns when the main default is recursive (gateway is a remote IP) but egresses via this session", async () => {
    const routes = ds["/ip/route"] as Rows;
    routes.find((r) => r["gateway"] === "pppoe-out1" && r["routing-table"] === "main")!["active"] = "false";
    routes.push({ ".id": "*90001", "dst-address": "0.0.0.0/0", gateway: "9.9.9.9", "immediate-gw": "9.9.9.9%pppoe-out1", distance: "1", "routing-table": "main", active: "true", dynamic: "false", disabled: "false" });
    expect((await cli(["pppoe", "restart", "pppoe-out1"])).out).toContain("pppoe-out1 carries the active main default route");
    expect((await cli(["pppoe", "restart", "pppoe-out2"])).out).not.toContain("carries the active main default");
  });

  it("refuses disabled and unknown sessions", async () => {
    expect((await cli(["pppoe", "restart", "pppoe-out241"])).out).toContain("is disabled");
    expect((await cli(["pppoe", "restart", "pppoe-out99"])).code).toBe(2);
  });
});

describe("dhcp move", () => {
  const LEASES = "/ip/dhcp-server/lease";
  const lease = (address: string) => (ds[LEASES] as Rows).find((r) => r["address"] === address);
  beforeEach(() => {
    // Fixture tổng hợp không có /ip/dhcp-server/network: thêm mạng của 2 server dùng trong test.
    ds["/ip/dhcp-server/network"] = [
      { ".id": "*N1", address: "10.113.0.0/24", gateway: "10.113.0.1" },
      { ".id": "*N2", address: "10.100.0.0/24", gateway: "10.100.0.1" },
    ];
  });

  it("dry-run plans the address change with renew warnings; nothing written", async () => {
    const { out, code } = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", "10.113.0.51"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^result: dry-run \(nothing changed\)$/m);
    expect(out).toContain("address: 10.113.0.10 → 10.113.0.51");
    expect(out).toContain("keeps 10.113.0.10 until it renews");
    expect(writes()).toHaveLength(0);
  });

  it("--confirm moves the static lease, reads back, and revert moves it back", async () => {
    const applied = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", "10.113.0.51", "--confirm"]);
    expect(applied.code).toBe(0);
    expect(applied.out).toMatch(/^verified: address=10\.113\.0\.51$/m);
    expect(lease("10.113.0.51")?.[".id"]).toBe("*144");
    const undone = await cli(["revert", snapshotPath(applied.out), "--confirm"]);
    expect(undone.code).toBe(0);
    expect(lease("10.113.0.10")?.[".id"]).toBe("*144");
  });

  it("refuses dynamic leases", async () => {
    const { out, code } = await cli(["dhcp", "move", "dhcp-vlan100", "10.100.0.240", "10.100.0.60", "--confirm"]);
    expect(code).toBe(1);
    expect(out).toMatch(/^code: WRITE_REFUSED$/m);
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ["outside the network", "10.114.0.5"],
    ["the gateway", "10.113.0.1"],
    ["the broadcast address", "10.113.0.255"],
  ])("refuses a new address that is %s", async (_why, target) => {
    const { out, code } = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", target, "--confirm"]);
    expect(code).toBe(2);
    expect(out).toContain("is not a usable host address");
    expect(writes()).toHaveLength(0);
  });

  it("refuses a new address already reserved or seen in ARP with another MAC", async () => {
    (ds[LEASES] as Rows).push({ ".id": "*L9", address: "10.113.0.52", "mac-address": "02:00:00:00:BB:01", server: "dhcp-vlan113", dynamic: "false" });
    (ds["/ip/arp"] as Rows).push({ ".id": "*A9", address: "10.113.0.53", "mac-address": "02:00:00:00:BB:02", interface: "vlan113", dynamic: "true" });
    const reserved = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", "10.113.0.52", "--confirm"]);
    expect(reserved.out).toContain("already reserved");
    const inUse = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", "10.113.0.53", "--confirm"]);
    expect(inUse.out).toContain("in use on the network");
    expect(writes()).toHaveLength(0);
  });

  it.each([["a list", "10.113.0.51,10.113.0.52"], ["leading zeros", "10.113.0.051"], ["a leading-zero gateway", "10.113.0.01"]])(
    "rejects malformed input (%s) before connecting",
    async (_why, target) => {
      const { out, code } = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", target, "--confirm"]);
      expect(code).toBe(2);
      expect(out).toMatch(/^code: VALIDATION_ERROR$/m);
      expect(router.requests).toHaveLength(0);
    },
  );

  it("refuses any address of a multi-gateway network", async () => {
    ds["/ip/dhcp-server/network"] = [{ ".id": "*N1", address: "10.113.0.0/24", gateway: "10.113.0.1, 10.113.0.2" }];
    const { out, code } = await cli(["dhcp", "move", "dhcp-vlan113", "10.113.0.10", "10.113.0.2", "--confirm"]);
    expect(code).toBe(2);
    expect(out).toContain("is not a usable host address");
    expect(writes()).toHaveLength(0);
  });
});

describe("arp flush", () => {
  it("removes a dynamic entry; revert has nothing to do", async () => {
    const { out, code } = await cli(["arp", "flush", "10.100.0.240", "--confirm"]);
    expect(code).toBe(0);
    expect((ds["/ip/arp"] as Rows).some((r) => r["address"] === "10.100.0.240")).toBe(false);
    const rev = await cli(["revert", snapshotPath(out)]);
    expect(rev.out).toMatch(/^result: nothing to revert$/m);
  });

  it("refuses static entries; unknown address is a no-op", async () => {
    expect((await cli(["arp", "flush", "10.100.0.10", "--confirm"])).out).toMatch(/^code: WRITE_REFUSED$/m);
    expect((await cli(["arp", "flush", "10.9.9.9", "--confirm"])).out).toMatch(/^result: no-op$/m);
  });
});

describe("revert safety", () => {
  it("refuses when the device identity changed since the snapshot", async () => {
    const applied = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"]);
    const snap = snapshotPath(applied.out);
    const saved = JSON.parse(readFileSync(snap, "utf8"));
    saved.identity = "OTHER";
    writeFileSync(snap, JSON.stringify(saved));
    const { code, out } = await cli(["revert", snap, "--confirm"]);
    expect(code).toBe(1);
    expect(out).toMatch(/^code: IDENTITY_MISMATCH$/m);
  });

  it("rejects files that are not snapshots", async () => {
    const bogus = join(snapDir, "x.json");
    writeFileSync(bogus, "{}");
    expect((await cli(["revert", bogus])).out).toContain("not a mikrotik-axi snapshot");
    expect(existsSync(bogus)).toBe(true);
  });

  it("snapshots never contain secrets", async () => {
    (ds["/ip/firewall/filter"] as Rows).find((r) => r["comment"] === "drop invalid")!["password"] = "hunter2";
    const applied = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"]);
    expect(readFileSync(snapshotPath(applied.out), "utf8")).not.toContain("hunter2");
  });

  it("refuses hand-edited snapshots whose revert the tool never produces", async () => {
    const applied = await cli(["fw", "filter", "disable", ISOLATE(), "--confirm"]);
    const snap = snapshotPath(applied.out);
    const saved = JSON.parse(readFileSync(snap, "utf8"));
    const forged: unknown[] = [
      { op: "set", menu: "/ip/service", id: "*386", body: { disabled: "false" } },
      { op: "set", menu: "/ip/firewall/filter", id: saved.revert.id, body: { action: "accept" } },
      { op: "set", menu: "/ip/firewall/filter", id: "..", body: { disabled: "false" } },
      { op: "add", menu: "/ip/firewall/filter", body: { chain: "input", action: "accept" }, match: { list: "x", address: "1.2.3.4" } },
      { op: "remove", menu: "/ip/firewall/nat", match: { list: "x" } },
      { op: "remove", menu: "/ip/firewall/address-list", match: { list: "MGMT" } },
    ];
    for (const revert of forged) {
      writeFileSync(snap, JSON.stringify({ ...saved, revert }));
      const { code, out } = await cli(["revert", snap, "--confirm"]);
      expect(code).toBe(2);
      expect(out).toContain("holds a revert this tool never produces");
    }
    expect(writes()).toHaveLength(1); // chỉ lần disable ban đầu
  });
});

describe("failures after the write was sent", () => {
  it("a read-back timeout still prints the snapshot and the revert command", async () => {
    const id = ISOLATE();
    let wrote = false;
    const transport: FakeRouter["transport"] = async (req) => {
      if (wrote && req.method === "GET" && req.url.pathname.startsWith("/rest/ip/firewall/filter/")) {
        throw new TransportError("timeout", "timeout");
      }
      const res = await router.transport(req);
      if (req.method === "PATCH") wrote = true;
      return res;
    };
    const { code, out } = await cli(["fw", "filter", "disable", id, "--confirm"], { transport });
    expect(code).toBe(1);
    expect(out).toContain("write sent but not verified");
    expect(out).toContain("mikrotik-axi revert");
    expect(filterRule(id)["disabled"]).toBe("true");
  });

  it("pppoe restart re-enables the session when the disable step times out after applying", async () => {
    const transport: FakeRouter["transport"] = async (req) => {
      const res = await router.transport(req);
      if (req.method === "PATCH" && req.body?.includes('"disabled":"true"')) throw new TransportError("timeout", "timeout");
      return res;
    };
    const { code } = await cli(["pppoe", "restart", "pppoe-out17", "--confirm"], { transport });
    expect(code).toBe(1);
    const s = (ds["/interface/pppoe-client"] as Rows).find((r) => r["name"] === "pppoe-out17")!;
    expect(s["disabled"]).toBe("false");
  });

  it("addr-list refuses leading-zero IPv4 before any request", async () => {
    const { code, out } = await cli(["addr-list", "add", "AXI_TEST", "192.168.001.010", "--confirm"]);
    expect(code).toBe(2);
    expect(out).toContain("no leading zeros");
    expect(writes()).toHaveLength(0);
  });

  it("addr-list normalises a /32 host so verify and revert find the entry", async () => {
    const add = await cli(["addr-list", "add", "AXI_TEST", "192.0.2.9/32", "--confirm"]);
    expect(add.code).toBe(0);
    const rows = (ds["/ip/firewall/address-list"] as Rows).filter((r) => r["list"] === "AXI_TEST");
    expect(rows).toEqual([expect.objectContaining({ address: "192.0.2.9" })]);
    expect((await cli(["revert", snapshotPath(add.out), "--confirm"])).code).toBe(0);
    expect((ds["/ip/firewall/address-list"] as Rows).filter((r) => r["list"] === "AXI_TEST")).toHaveLength(0);
    });
  });

describe("revert safety: crafted snapshots", () => {
  // Snapshot là file thường: một file tự soạn không được biến revert thành lệnh ghi tuỳ ý.
  it.each([
    ["a scheduler running a script", { op: "add", menu: "/system/scheduler", body: { name: "x", "on-event": ":log info x" }, match: { name: "x" } }],
    ["a field other than disabled", { op: "set", menu: "/ip/firewall/filter", id: "*1", body: { action: "accept" } }],
    ["a menu no write command sets", { op: "set", menu: "/ip/service", id: "*1", body: { disabled: "false" } }],
    ["a malformed .id", { op: "set", menu: "/ip/firewall/filter", id: "*1/../x", body: { disabled: "true" } }],
    ["an address-list add with extra fields", { op: "add", menu: "/ip/firewall/address-list", body: { list: "L", address: "192.0.2.1", "on-event": "x" }, match: { list: "L", address: "192.0.2.1" } }],
    ["an add that re-creates another entry", { op: "add", menu: "/ip/firewall/address-list", body: { list: "L", address: "192.0.2.2" }, match: { list: "L", address: "192.0.2.1" } }],
    ["a remove matched on other fields", { op: "remove", menu: "/ip/firewall/address-list", match: { comment: "x" } }],
  ])("refuses a crafted snapshot asking for %s, before any request", async (_why, revert) => {
    const crafted = join(snapDir, "crafted.json");
    writeFileSync(
      crafted,
      JSON.stringify({ version: 1, created: "2026-10-26T00:00:00.000Z", device: "ccr2004", identity: "CCR2004", url: "https://192.168.100.1", command: "x", before: null, revert }),
    );
    const { code, out } = await cli(["revert", crafted, "--confirm"]);
    expect(code).toBe(2);
    expect(out).toContain("holds a revert this tool never produces");
    expect(router.requests).toHaveLength(0);
  });

  it("an address-list remove snapshot keeps only fields revert may re-create", async () => {
    (ds["/ip/firewall/address-list"] as Rows).push({ ".id": "*3C0", list: "AXI_TEST", address: "192.0.2.50", disabled: "false", dynamic: "false", comment: "c", "future-field": "x" });
    const rm = await cli(["addr-list", "remove", "AXI_TEST", "192.0.2.50", "--confirm"]);
    expect(rm.code).toBe(0);
    const saved = JSON.parse(readFileSync(snapshotPath(rm.out), "utf8"));
    expect(saved.revert.body).toEqual({ list: "AXI_TEST", address: "192.0.2.50", disabled: "false", comment: "c" });
    expect((await cli(["revert", snapshotPath(rm.out), "--confirm"])).code).toBe(0);
  });
});

describe("helpers", () => {
  it("portSpecIncludes", () => {
    expect(portSpecIncludes("80", 80)).toBe(true);
    expect(portSpecIncludes("8000-8100,443", 443)).toBe(true);
    expect(portSpecIncludes("8000-8100", 80)).toBe(false);
    expect(portSpecIncludes(undefined, 80)).toBe(false);
  });

  it.each([
    ["192.0.2.7", "192.0.2.7"],
    ["192.0.2.7/32", "192.0.2.7"],
    ["192.000.002.007", "192.0.2.7"],
    ["10.0.0.5/24", "10.0.0.0/24"],
    ["172.16.200.1/12", "172.16.0.0/12"],
    ["0.0.0.0/0", "0.0.0.0/0"],
    ["255.255.255.255/31", "255.255.255.254/31"],
    ["10.0.0.1-10.0.0.9", "10.0.0.1-10.0.0.9"],
    ["example.com", "example.com"],
    ["300.1.1.1", "300.1.1.1"],
    ["10.0.0.1/33", "10.0.0.1/33"],
  ])("canonicalAddress(%s) = %s", (input, want) => {
    expect(canonicalAddress(input)).toBe(want);
  });

  it("sameValue treats yes/true and missing/false as equal", () => {
    expect(sameValue("yes", "true")).toBe(true);
    expect(sameValue(undefined, "false")).toBe(true);
    expect(sameValue("1452", "1452")).toBe(true);
    expect(sameValue("a", "b")).toBe(false);
  });
});

describe("credential_env_write (least privilege)", () => {
  const RO = { user: "axi-ro", pass: "test-pass", readOnly: true };
  const RW = { user: "axi-rw", pass: "rw-pass" };
  const auth = (c: { user: string; pass: string }) => `Basic ${Buffer.from(`${c.user}:${c.pass}`).toString("base64")}`;
  const withWrite = (() => {
    const p = structuredClone(PROFILE) as typeof PROFILE & { devices: { ccr2004: Record<string, unknown> } };
    p.devices.ccr2004["credential_env_write"] = { user: "AXI_RW_USER", pass: "AXI_RW_PASS" };
    return p;
  })();
  const run = (argv: string[], profile: unknown, env: Record<string, string>, r: FakeRouter) =>
    runCli(argv, { transport: r.transport, profile, env: { MIKROTIK_AXI_SNAPSHOT_DIR: snapDir, ...env }, runtime: { restartWaitMs: 0 } });

  it("write commands authenticate as the write user; read commands never do", async () => {
    const r = fakeRouter(ds, [RO, RW]);
    const env = { AXI_RW_USER: RW.user, AXI_RW_PASS: RW.pass };
    const w = await run(["fw", "filter", "disable", ISOLATE(), "--confirm"], withWrite, env, r);
    expect(w.code).toBe(0);
    expect(new Set(r.requests.filter((q) => q.headers["Authorization"]).map((q) => q.headers["Authorization"]))).toEqual(new Set([auth(RW)]));
    r.requests.length = 0;
    const rd = await run(["health"], withWrite, env, r);
    expect(rd.code).toBe(0);
    expect(r.requests.filter((q) => q.headers["Authorization"]).every((q) => q.headers["Authorization"] === auth(RO))).toBe(true);
  });

  it("without credential_env_write a write runs as the read user, the router says 403, and the error points at the fix", async () => {
    const r = fakeRouter(ds, [RO, RW]);
    const { code, out } = await run(["fw", "filter", "disable", ISOLATE(), "--confirm"], PROFILE, {}, r);
    expect(code).toBe(1);
    expect(out).toMatch(/^code: AUTH_ERROR$/m);
    expect(out).toContain("set credential_env_write for this device in the profile");
  });

  it("credential_env_write configured but env missing: config error naming the variables, no request sent", async () => {
    const r = fakeRouter(ds, [RO, RW]);
    const { code, out } = await run(["fw", "filter", "disable", ISOLATE()], withWrite, {}, r);
    expect(code).toBe(1);
    expect(out).toContain("credentials for ccr2004 missing: AXI_RW_USER, AXI_RW_PASS not set");
    expect(r.requests).toHaveLength(0);
  });
});
