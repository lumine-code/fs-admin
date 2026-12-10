const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { inspect, isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter, once } = require("node:events");
const { Writable } = require("node:stream");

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

function mockWriter(t, platform, { authorized = true, write } = {}) {
  const child = new EventEmitter();
  child.stdin = new Writable({
    write: t.mock.fn(write ?? ((_chunk, _encoding, callback) => callback())),
    final: t.mock.fn((callback) => callback()),
  });
  child.kill = t.mock.fn();
  const childProcess = {
    spawnSync: t.mock.fn(() => ({ status: authorized ? 0 : 126 })),
    spawn: t.mock.fn(() => child),
  };
  const binding = {
    spawnAsAdmin: t.mock.fn(() => authorized),
    getAuthorizationForm: t.mock.fn(() => Buffer.from("authorization form")),
  };
  const fsAdmin = loadForPlatform(platform, childProcess, binding);
  return { fsAdmin, child, childProcess, binding };
}

describe("platform requirements", () => {
  it("clears the Linux authorization cache without a native binary", (t) => {
    const childProcess = { spawnSync: t.mock.fn() };
    const fsAdmin = loadForPlatform("linux", childProcess);
    fsAdmin.clearAuthorizationCache();
    assertCalledWith(childProcess.spawnSync, "/bin/pkcheck", ["--revoke-temp"]);
  });

  for (const platform of ["darwin", "win32"]) {
    it(`still requires the native binary on ${platform}`, (t) => {
      assert.throws(
        () => loadForPlatform(platform, {}),
        (error) => error instanceof Error && error.message === "No native binary is installed",
      );
      const binding = { spawnAsAdmin: t.mock.fn(() => true) };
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

describe("createWriteStream", () => {
  for (const platform of ["linux", "darwin"]) {
    it(`resumes after backpressure and waits for process close on ${platform}`, async (t) => {
      const { promise: pendingWrite, resolve: holdWrite } = Promise.withResolvers();
      const largeChunk = Buffer.alloc(1024 * 1024, "a");
      const { fsAdmin, child, childProcess, binding } = mockWriter(t, platform, {
        write(chunk, _encoding, callback) {
          if (chunk === largeChunk) holdWrite(callback);
          else callback();
        },
      });
      const stream = fsAdmin.createWriteStream("example-output");
      const finish = t.mock.fn();
      const end = t.mock.fn();
      stream.on("finish", finish);
      const completion = once(stream, "finish");

      assert.equal(stream.write(largeChunk), false);
      const drained = once(stream, "drain");
      const releaseWrite = await pendingWrite;
      releaseWrite();
      await drained;
      stream.write("last chunk", "utf8");
      stream.end(end);
      await once(child.stdin, "finish");
      child.emit("exit", 0);
      assert.equal(end.mock.callCount(), 0);
      assert.equal(finish.mock.callCount(), 0);
      child.emit("close", 0);
      await completion;
      child.emit("close", 0);

      const chunks = child.stdin._write.mock.calls.map(({ arguments: [chunk] }) => chunk);
      if (platform === "linux") {
        assertCalledWith(childProcess.spawnSync, "/usr/bin/pkexec", ["/bin/dd"]);
        assertCalledWith(childProcess.spawn, "/usr/bin/pkexec", ["/bin/dd", "of=example-output"]);
        assert.deepEqual(chunks, [largeChunk, Buffer.from("last chunk")]);
      } else {
        const [authCommand, authArgs, testMode] = binding.spawnAsAdmin.mock.calls[0].arguments;
        assert.equal(authCommand, "/bin/echo");
        assert.equal(authArgs.length, 0);
        assert.equal(testMode, false);
        assertCalledWith(childProcess.spawn, "/usr/libexec/authopen", [
          "-extauth",
          "-w",
          "-c",
          "example-output",
        ]);
        assert.deepEqual(chunks, [
          Buffer.from("authorization form"),
          largeChunk,
          Buffer.from("last chunk"),
        ]);
      }
      assert.equal(child.stdin._final.mock.callCount(), 1);
      assert.equal(finish.mock.callCount(), 1);
      assert.equal(end.mock.callCount(), 1);
      assert.ifError(end.mock.calls[0].arguments[0]);
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it(`settles a refused authorization once on ${platform}`, async (t) => {
      const { fsAdmin, childProcess } = mockWriter(t, platform, { authorized: false });
      const stream = fsAdmin.createWriteStream("example-output");
      const errors = t.mock.fn();
      const finish = t.mock.fn();
      const end = t.mock.fn();
      stream.on("error", errors).on("finish", finish);
      const completion = once(stream, "finish");

      assert.equal(stream.write(Buffer.alloc(1024 * 1024)), false);
      const drained = once(stream, "drain");
      stream.end(end);
      await assert.rejects(drained, /Failed to obtain credentials/);
      await assert.rejects(completion, /Failed to obtain credentials/);

      assert.equal(childProcess.spawn.mock.callCount(), 0);
      assert.equal(errors.mock.callCount(), 1);
      assert.equal(finish.mock.callCount(), 0);
      assert.equal(end.mock.callCount(), 1);
      assert.equal(end.mock.calls[0].arguments[0], errors.mock.calls[0].arguments[0]);
    });
  }

  it("reports an unavailable macOS authorization form before starting the writer", async (t) => {
    const { fsAdmin, childProcess, binding } = mockWriter(t, "darwin");
    binding.getAuthorizationForm.mock.mockImplementation(() => Buffer.alloc(0));
    const stream = fsAdmin.createWriteStream("example-output");
    const completion = once(stream, "finish");
    stream.end();
    await assert.rejects(completion, /Failed to obtain credentials/);
    assert.equal(childProcess.spawn.mock.callCount(), 0);
  });

  it("rejects a backpressured write when the process closes with an error code", async (t) => {
    let releaseWrite;
    const { fsAdmin, child } = mockWriter(t, "linux", {
      write(_chunk, _encoding, callback) {
        releaseWrite = callback;
      },
    });
    const stream = fsAdmin.createWriteStream("example-output");
    const errors = t.mock.fn();
    const write = t.mock.fn();
    stream.on("error", errors);
    const completion = once(stream, "finish");

    assert.equal(stream.write(Buffer.alloc(1024 * 1024), write), false);
    const drained = once(stream, "drain");
    child.emit("exit", 7);
    child.emit("close", 7);
    await assert.rejects(drained, { message: "dd exited with code 7", exitCode: 7 });
    await assert.rejects(completion, { exitCode: 7 });
    releaseWrite(new Error("late write failure"));
    child.stdin.emit("error", new Error("late pipe error"));
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(write.mock.calls[0].arguments[0], errors.mock.calls[0].arguments[0]);
    assert.ok(child.stdin.destroyed);
    assert.equal(child.kill.mock.callCount(), 0);
  });

  for (const source of ["process", "stdin"]) {
    it(`settles a ${source} error and end callback once even if close follows`, async (t) => {
      const { fsAdmin, child } = mockWriter(t, "linux");
      const stream = fsAdmin.createWriteStream("example-output");
      const errors = t.mock.fn();
      const end = t.mock.fn();
      stream.on("error", errors);
      const completion = once(stream, "finish");
      const failure = Object.assign(new Error("write failed"), {
        code: source === "process" ? "ENOENT" : "EPIPE",
      });

      stream.end("content", end);
      (source === "process" ? child : child.stdin).emit("error", failure);
      child.emit("close", -1);
      await assert.rejects(completion, (error) => error === failure);
      assert.equal(errors.mock.callCount(), 1);
      assert.equal(end.mock.callCount(), 1);
      assert.equal(end.mock.calls[0].arguments[0], failure);
      assert.ok(child.stdin.destroyed);
      assert.equal(child.kill.mock.callCount(), 1);
    });
  }

  it("rejects an early process close even with exit code zero", async (t) => {
    const { fsAdmin, child } = mockWriter(t, "linux");
    const stream = fsAdmin.createWriteStream("example-output");
    const completion = once(stream, "finish");
    child.emit("close", 0);
    await assert.rejects(completion, /dd exited before all input was sent/);
  });
});

describe("native command completion", () => {
  for (const platform of ["darwin", "win32"]) {
    it(`reports a synchronous native launch failure once on ${platform}`, async (t) => {
      const binding = { spawnAsAdmin: t.mock.fn(() => false) };
      const fsAdmin = loadForPlatform(platform, {}, binding);
      const callback = t.mock.fn();
      fsAdmin.symlink("target", "link", callback);
      assert.equal(callback.mock.callCount(), 0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(callback.mock.callCount(), 1);
      assert.match(callback.mock.calls[0].arguments[0]?.message, /failed to start/);
    });
  }

  it("reports a nonzero native exit status once", (t) => {
    const binding = {
      spawnAsAdmin: t.mock.fn((_command, _args, _testMode, complete) => {
        complete(7);
        complete(7);
        return true;
      }),
    };
    const fsAdmin = loadForPlatform("win32", {}, binding);
    const callback = t.mock.fn();
    fsAdmin.symlink("target", "link", callback);
    assert.equal(callback.mock.callCount(), 1);
    assert.match(callback.mock.calls[0].arguments[0]?.message, /exit status 7/);
  });
});
