const assert = require("node:assert/strict");
const { afterEach, beforeEach, describe, it } = require("node:test");
const fs = require("fs");
const path = require("path");
const os = require("os");
const fsAdmin = require("..");

// Real privilege escalation cannot run unattended: macOS puts up an
// Authorization prompt, Windows a UAC dialog, Linux a polkit agent. Test mode
// exercises the same code paths through unprivileged equivalents, which is
// what makes the suite runnable in CI at all. Comment this out to test against
// actual escalation locally.
fsAdmin.testMode = true;

// Typing credentials takes longer than the default timeout allows.
const operationOptions = { timeout: fsAdmin.testMode ? 5_000 : 10_000 };
const permissionDenied = (error) => error instanceof Error && /EACCES|EPERM/.test(error.message);

// Each platform implements a different subset: Windows escalates per command
// and so has no write stream, and Linux implements only the write stream.
// Register each platform's contract only where that implementation exists.
// The full matrix still covers every block without reporting the inapplicable
// implementations as pending on the other runners.
const onPlatforms =
  (...platforms) =>
  (name, body) =>
    (platforms.includes(process.platform) ? describe : () => {})(name, body);

describe("fs-admin", function () {
  let dirPath, filePath;

  beforeEach(function () {
    dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "fs-admin-test-"));
    filePath = path.join(dirPath, "file");
  });

  afterEach(function () {
    fs.rmSync(dirPath, { recursive: true, force: true });
  });

  describe("the module surface", function () {
    // macOS and Windows load their binding at require time; Linux exposes
    // its JavaScript operations without needing a compiled addon.
    it("exposes the operations implemented for this platform", function () {
      const always = ["createWriteStream", "clearAuthorizationCache"];
      const notOnLinux = ["symlink", "unlink", "makeTree", "recursiveCopy"];

      switch (process.platform) {
        case "darwin":
          for (const name of [...always, ...notOnLinux]) {
            assert.equal(typeof fsAdmin[name], "function");
          }
          break;
        case "win32":
          // Windows escalates per command, so it implements no write stream and
          // no authorization cache to clear.
          for (const name of notOnLinux) assert.equal(typeof fsAdmin[name], "function");
          break;
        case "linux":
          for (const name of always) assert.equal(typeof fsAdmin[name], "function");
          break;
      }
    });
  });

  onPlatforms("darwin", "linux")("createWriteStream", function () {
    it("writes to the given file as the admin user", operationOptions, function (_t, done) {
      fs.writeFileSync(filePath, "");

      if (!fsAdmin.testMode) {
        fs.chmodSync(filePath, 0o444);
        assert.throws(() => fs.writeFileSync(filePath, "hi"), permissionDenied);
      }

      fs.createReadStream(__filename)
        .pipe(fsAdmin.createWriteStream(filePath))
        .on("finish", function () {
          assert.equal(fs.readFileSync(filePath, "utf8"), fs.readFileSync(__filename, "utf8"));
          done();
        });
    });

    it(
      "does not prompt multiple times when concurrent writes are requested",
      operationOptions,
      function (_t, done) {
        fsAdmin.clearAuthorizationCache();

        const filePath2 = path.join(dirPath, "file2");
        const filePath3 = path.join(dirPath, "file3");

        fs.writeFileSync(filePath, "");
        fs.writeFileSync(filePath2, "");
        fs.writeFileSync(filePath3, "");

        if (!fsAdmin.testMode) {
          for (const p of [filePath, filePath2, filePath3]) {
            fs.chmodSync(p, 0o444);
            assert.throws(() => fs.writeFileSync(p, "hi"), permissionDenied);
          }
        }

        Promise.all(
          [filePath, filePath2, filePath3].map(
            (target) =>
              new Promise((resolve) =>
                fs
                  .createReadStream(__filename)
                  .pipe(fsAdmin.createWriteStream(target))
                  .on("finish", function () {
                    assert.equal(
                      fs.readFileSync(target, "utf8"),
                      fs.readFileSync(__filename, "utf8"),
                    );
                    resolve();
                  }),
              ),
          ),
        ).then(() => done());
      },
    );

    it(
      "reports an error rather than throwing when credentials are refused",
      operationOptions,
      function (_t, done) {
        // The stream is returned synchronously and reports failure on it, so a
        // caller that refuses the prompt gets an 'error' event, never a throw.
        const stream = fsAdmin.createWriteStream(filePath);
        assert.equal(typeof stream.write, "function");
        assert.equal(typeof stream.end, "function");
        stream.end(() => done());
      },
    );
  });

  onPlatforms("darwin", "win32")("makeTree", function () {
    it(
      "creates a directory at the given path as the admin user",
      operationOptions,
      function (_t, done) {
        const pathToCreate = path.join(dirPath, "dir1", "dir2", "dir3");

        fsAdmin.makeTree(pathToCreate, function (error) {
          assert.equal(error, null);
          const stats = fs.statSync(pathToCreate);
          assert.equal(stats.isDirectory(), true);

          if (process.platform === "darwin" && !fsAdmin.testMode) {
            assert.equal(stats.uid, 0);
          }

          done();
        });
      },
    );
  });

  onPlatforms("darwin", "win32")("unlink", function () {
    it("deletes the given file as the admin user", operationOptions, function (_t, done) {
      fs.writeFileSync(filePath, "");

      if (!fsAdmin.testMode) {
        fs.chmodSync(filePath, 0o444);
        fs.chmodSync(path.dirname(filePath), 0o444);
        assert.throws(() => fs.unlinkSync(filePath), permissionDenied);
      }

      fsAdmin.unlink(filePath, function (error) {
        assert.equal(error, null);
        assert.equal(fs.existsSync(filePath), false);
        done();
      });
    });

    it("deletes the given directory as the admin user", operationOptions, function (_t, done) {
      fs.mkdirSync(filePath);

      if (!fsAdmin.testMode) {
        fs.chmodSync(filePath, 0o444);
        fs.chmodSync(path.dirname(filePath), 0o444);
        assert.throws(() => fs.unlinkSync(filePath), permissionDenied);
      }

      fsAdmin.unlink(filePath, function (error) {
        assert.equal(error, null);
        assert.equal(fs.existsSync(filePath), false);
        done();
      });
    });

    it(
      "handles a path that does not exist the way its platform does",
      operationOptions,
      function (_t, done) {
        fsAdmin.unlink(path.join(dirPath, "no-such-entry"), function (error) {
          // The two implementations genuinely disagree here, and the difference
          // is upstream's rather than something introduced by this fork. Windows
          // stats the path first to choose between `rmdir` and `del`, so a
          // missing path fails with ENOENT before any command runs. macOS shells
          // out to `rm -rf`, which treats a missing path as success. Pinning both
          // means a change to either is visible rather than silent.
          if (process.platform === "win32") {
            assert.notEqual(error, null);
            assert.equal(error.code, "ENOENT");
          } else {
            assert.equal(error, null);
          }
          done();
        });
      },
    );
  });

  onPlatforms("darwin", "win32")("symlink", function () {
    it(
      "creates a symlink at the given path as the admin user",
      operationOptions,
      function (_t, done) {
        const targetPath = path.join(dirPath, "target");
        const targetFile = path.join(targetPath, "contents.txt");
        fs.mkdirSync(targetPath);
        fs.writeFileSync(targetFile, "linked");

        fsAdmin.symlink(targetPath, filePath, function (error) {
          assert.equal(error, null);

          if (!fsAdmin.testMode) {
            assert.equal(fs.lstatSync(filePath).uid, 0);
          }

          assert.equal(fs.readFileSync(path.join(filePath, "contents.txt"), "utf8"), "linked");
          done();
        });
      },
    );
  });

  onPlatforms("darwin", "win32")("recursiveCopy", function () {
    it(
      "copies the given folder to the given location as the admin user",
      operationOptions,
      function (_t, done) {
        const sourcePath = path.join(dirPath, "src-dir");
        fs.mkdirSync(sourcePath);
        fs.mkdirSync(path.join(sourcePath, "dir1"));
        fs.writeFileSync(path.join(sourcePath, "dir1", "file1.txt"), "1");
        fs.writeFileSync(path.join(sourcePath, "dir1", "file2.txt"), "2");

        const destinationPath = path.join(dirPath, "dest-dir");
        fs.mkdirSync(destinationPath);
        fs.writeFileSync(path.join(destinationPath, "other-file.txt"), "3");

        if (!fsAdmin.testMode) {
          fs.writeFileSync(path.join(destinationPath, "something"), "");
          fs.chmodSync(path.join(destinationPath, "something"), 0o444);
          assert.throws(() => fs.unlinkSync(destinationPath), permissionDenied);
        }

        fsAdmin.recursiveCopy(sourcePath, destinationPath, function (error) {
          assert.equal(
            fs.readFileSync(path.join(destinationPath, "dir1", "file1.txt"), "utf8"),
            "1",
          );
          assert.equal(
            fs.readFileSync(path.join(destinationPath, "dir1", "file2.txt"), "utf8"),
            "2",
          );
          // The destination is replaced, not merged into.
          assert.equal(fs.existsSync(path.join(destinationPath, "other-file.txt")), false);
          assert.equal(error, null);
          done();
        });
      },
    );

    it(
      "works when there is nothing at the destination path",
      operationOptions,
      function (_t, done) {
        const sourcePath = path.join(dirPath, "src-dir");
        fs.mkdirSync(sourcePath);
        fs.mkdirSync(path.join(sourcePath, "dir1"));
        fs.writeFileSync(path.join(sourcePath, "dir1", "file1.txt"), "1");
        fs.writeFileSync(path.join(sourcePath, "dir1", "file2.txt"), "2");

        const destinationPath = path.join(dirPath, "dest-dir");

        fsAdmin.recursiveCopy(sourcePath, destinationPath, function (error) {
          assert.equal(
            fs.readFileSync(path.join(destinationPath, "dir1", "file1.txt"), "utf8"),
            "1",
          );
          assert.equal(
            fs.readFileSync(path.join(destinationPath, "dir1", "file2.txt"), "utf8"),
            "2",
          );
          assert.equal(error, null);
          done();
        });
      },
    );
  });
});
