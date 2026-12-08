import { describe, it, expect } from "vitest";
import { parseNetworkMounts, listNetworkMounts } from "../server/src/lib/mounts.js";

// Representative /proc/self/mountinfo: a mix of local and network filesystems.
const MOUNTINFO = [
  "23 28 0:21 / /proc rw,nosuid,nodev,noexec - proc proc rw",
  "24 28 0:22 / /sys rw,nosuid - sysfs sysfs rw",
  "28 1 0:24 / / rw,relatime - ext4 /dev/sda1 rw",
  "99 28 0:55 / /mnt/media rw,relatime - nfs4 192.168.1.10:/volume1/media rw,vers=4.1",
  "100 28 0:56 / /mnt/backups rw,relatime shared:1 - cifs //192.168.1.10/backups rw,vers=3.0",
  "101 28 0:57 / /mnt/with\\040space rw - nfs 192.168.1.11:/exp rw",
  "102 28 0:58 / /var/lib/docker rw - overlay overlay rw",
].join("\n");

describe("parseNetworkMounts", () => {
  const mounts = parseNetworkMounts(MOUNTINFO);

  it("returns only NFS/SMB mounts, ignoring local filesystems", () => {
    expect(mounts.map((m) => m.fstype).sort()).toEqual(["cifs", "nfs", "nfs4"]);
    expect(mounts.some((m) => m.target === "/")).toBe(false);
    expect(mounts.some((m) => m.fstype === "overlay")).toBe(false);
  });

  it("captures target, source and fstype", () => {
    const nfs = mounts.find((m) => m.target === "/mnt/media")!;
    expect(nfs.fstype).toBe("nfs4");
    expect(nfs.source).toBe("192.168.1.10:/volume1/media");
    const cifs = mounts.find((m) => m.target === "/mnt/backups")!;
    expect(cifs.fstype).toBe("cifs");
    expect(cifs.source).toBe("//192.168.1.10/backups");
  });

  it("decodes mountinfo octal escapes in paths", () => {
    expect(mounts.some((m) => m.target === "/mnt/with space")).toBe(true);
  });

  it("ignores malformed lines without a separator", () => {
    expect(parseNetworkMounts("garbage line with no dash sep\n")).toEqual([]);
  });
});

describe("parseNetworkMounts edge cases", () => {
  it("de-duplicates repeated mountpoints, keeping the first", () => {
    const m = parseNetworkMounts([
      "1 0 0:1 / /mnt/a rw - nfs4 host:/one rw",
      "2 0 0:2 / /mnt/a rw - cifs //host/two rw",
    ].join("\n"));
    expect(m).toEqual([{ target: "/mnt/a", source: "host:/one", fstype: "nfs4" }]);
  });

  it("recognises every network fstype and decodes tab/newline/backslash escapes", () => {
    const m = parseNetworkMounts([
      "1 0 0:1 / /a rw - smb3 //h/s rw",
      "2 0 0:2 / /b rw - smbfs //h/t rw",
      "3 0 0:3 / /c\\011d\\134e rw - nfs h:/x rw",
    ].join("\n"));
    expect(m.map((x) => x.fstype)).toEqual(["smb3", "smbfs", "nfs"]);
    expect(m[2]!.target).toBe("/c\td\\e");
  });

  it("returns an empty list for empty input", () => {
    expect(parseNetworkMounts("")).toEqual([]);
  });
});

describe("listNetworkMounts", () => {
  it("returns a list sorted by mountpoint, each entry a network fstype (read-only /proc read)", () => {
    const list = listNetworkMounts();
    expect(Array.isArray(list)).toBe(true);
    const targets = list.map((m) => m.target);
    expect(targets).toEqual([...targets].sort((a, b) => a.localeCompare(b)));
    for (const m of list) expect(["nfs", "nfs4", "cifs", "smb3", "smbfs"]).toContain(m.fstype);
  });
});
