const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { inspect, isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const EventEmitter = require("node:events");

const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
const buildSource = fs.readFileSync(path.join(__dirname, "..", "script", "build.js"), "utf8");

function assertCalledWith(mock, ...expected) {
  // The vm creates its own array and object prototypes. Compare the argument values.
  const calls = mock.mock.calls.map((call) => structuredClone(call.arguments));
  assert.ok(
    calls.some((args) => isDeepStrictEqual(args, expected)),
    `Expected a call with ${inspect(expected)}, got ${inspect(calls)}`,
  );
}

function loadForPlatform(platform, childProcess, binding) {
  const module = { exports: {} };
  const requireDependency = (name) => {
    if (name === "./build/Release/fs_admin.node") {
      if (!binding) throw new Error("No native binary is installed");
      return binding;
    }
    if (name === "child_process") return childProcess;
    return require(name);
  };
  vm.runInNewContext(source, {
    module,
    require: requireDependency,
    process: { platform, nextTick: process.nextTick },
  });
  return module.exports;
}

describe("platform requirements", () => {
  it("loads Linux and writes through pkexec without a native binary", (t) => {
    const child = new EventEmitter();
    child.stdin = { write: t.mock.fn(), end: t.mock.fn() };
    const childProcess = {
      spawnSync: t.mock.fn(() => ({ status: 0 })),
      spawn: t.mock.fn(() => child),
    };
    const fsAdmin = loadForPlatform("linux", childProcess);
    const stream = fsAdmin.createWriteStream("/etc/example");
    const finish = t.mock.fn();
    stream.write("content", "utf8");
    stream.end(finish);
    child.emit("exit", 0);

    assertCalledWith(childProcess.spawnSync, "/usr/bin/pkexec", ["/bin/dd"]);
    assertCalledWith(childProcess.spawn, "/usr/bin/pkexec", ["/bin/dd", "of=/etc/example"]);
    assertCalledWith(child.stdin.write, "content", "utf8", undefined);
    assert.ok(child.stdin.end.mock.callCount() > 0);
    assert.ok(finish.mock.callCount() > 0);
    fsAdmin.clearAuthorizationCache();
    assertCalledWith(childProcess.spawnSync, "/bin/pkcheck", ["--revoke-temp"]);
  });

  for (const platform of ["darwin", "win32"]) {
    it(`still requires the native binary on ${platform}`, (t) => {
      assert.throws(
        () => loadForPlatform(platform, {}),
        (error) => error instanceof Error && error.message === "No native binary is installed",
      );
      const binding = { spawnAsAdmin: t.mock.fn() };
      const fsAdmin = loadForPlatform(platform, {}, binding);
      const callback = t.mock.fn();
      fsAdmin.symlink("target", "link", callback);
      assert.ok(binding.spawnAsAdmin.mock.callCount() > 0);
    });
  }

  it("skips the native toolchain when installing or building on Linux", (t) => {
    const requireDependency = t.mock.fn();
    vm.runInNewContext(buildSource, { require: requireDependency, process: { platform: "linux" } });
    assert.equal(requireDependency.mock.callCount(), 0);
  });

  for (const platform of ["darwin", "win32"]) {
    it(`builds the native addon on ${platform} and preserves a failed exit status`, (t) => {
      const spawnSync = t.mock.fn(() => ({ status: 7 }));
      const process = { platform };
      vm.runInNewContext(buildSource, { require: () => ({ spawnSync }), process });
      assertCalledWith(spawnSync, "node-gyp rebuild", { stdio: "inherit", shell: true });
      assert.equal(process.exitCode, 7);
    });
  }
});
