import { expect } from "@effect/vitest"
import { readlinkSync } from "node:fs"
import { env, ok, root, test } from "./helpers.mts"
import { atomic, json, list, mkdir, proc, sha, stat } from "../src/cli.mts"

test("Omarchy verifies all digests, prunes, handles outages and follows the upstream test channel", (d) => {
  const site = "file://" + d,
    cache = d + "/cache/stable",
    yml = d + "/test.yml"
  atomic(yml, '# ignore /edge/latest.json\nrun: curl "$SITE/stable/latest.json"\n')
  for (const name of ["qemu-img", "qemu-system-x86_64"]) atomic(d + "/" + name, "#!/bin/sh\n", 0o755)
  atomic(d + "/aria2c", '#!/bin/sh\nexec curl -fsS -o "$8/${10}" "${11}"\n', 0o755)
  const vm = (args: string, extra: NodeJS.ProcessEnv = {}) =>
    proc([root + "/skills/omarchy-dev/scripts/omarchy-vm", ...args.split(" ")], d, {
      env: env(d, {
        OMARCHY_VM_CACHE: d + "/cache",
        OMARCHY_VM_SITE: site,
        OMARCHY_UPSTREAM_TEST_YML: site + "/test.yml",
        ...extra,
      }),
    })
  expect(ok(vm("--help"))).toContain("OMARCHY_VM_OFFLINE")
  const publish = (version: string, checksum?: string) => {
    const dir = "/stable/" + version + "/",
      disk = "disk " + version,
      files = { vmlinuz: "k", initrd: "i", cmdline: "c", "vm-boot": "#!/bin/sh\n" }
    atomic(d + dir + "base.qcow2", disk)
    const sums = Object.entries(files)
      .map(([name, body]) => {
        atomic(d + dir + "unpacked/" + name, body)
        return sha(body) + "  " + name + "\n"
      })
      .join("")
    atomic(d + dir + "unpacked/SHA256SUMS", sums)
    atomic(
      d + "/stable/latest.json",
      json({
        version,
        omarchy_version: version,
        vm: {
          url: site + dir + "base.qcow2",
          unpacked: site + dir + "unpacked/",
          sha256: checksum ?? sha(disk),
          unpacked_files: [...Object.keys(files), "SHA256SUMS"],
        },
      }),
    )
  }
  const check = "check --no-kvm",
    refresh = check + " --refresh"
  publish("1.0", "0".repeat(64))
  expect(vm("fetch").status).toBe(1)
  expect(stat(cache + "/current")).toBeUndefined()
  publish("1.0")
  expect(vm(check).status).toBe(1)
  ok(vm("fetch"))
  ok(vm(check))
  mkdir(cache + "/old")
  expect(vm(check).stderr).toContain("unpruned")
  ok(vm(refresh))
  publish("1.1")
  expect(vm(check).stderr).toContain("1.1")
  expect(ok(vm("path"))).toBe(cache + "/1.1")
  expect(list(cache)).toEqual(["1.1", "current"])
  expect(readlinkSync(cache + "/current")).toBe("1.1")
  const down = { OMARCHY_VM_SITE: site + "/missing" }
  expect(vm("path", down).stderr).toContain("warning")
  expect(vm("path", { ...down, OMARCHY_VM_STRICT: "1" }).status).toBe(1)
  expect(vm("path", { ...down, OMARCHY_VM_OFFLINE: "1" }).stderr).toBe("")
  atomic(yml, 'run: curl "$SITE/edge/latest.json"\n')
  expect(vm(refresh).stderr).toContain("/edge/latest.json")
  atomic(yml, "name: nothing here\n")
  expect(vm(check).status).toBe(1)
})
