const fs = require("fs");
const { spawn, spawnSync } = require("child_process");
const { Writable } = require("node:stream");
const binding = process.platform === "linux" ? null : require("./build/Release/fs_admin.node");
const fsAdmin = module.exports;

fsAdmin.testMode = false;

switch (process.platform) {
  case "darwin":
    Object.assign(fsAdmin, {
      clearAuthorizationCache() {
        binding.clearAuthorizationCache();
      },

      createWriteStream(filePath) {
        // Prompt for credentials synchronously to avoid creating multiple simultaneous prompts.
        if (!binding.spawnAsAdmin("/bin/echo", [], fsAdmin.testMode, () => {})) {
          return failedAuthorizationStream();
        }

        if (fsAdmin.testMode) {
          return processWriteStream(spawn("/bin/dd", ["of=" + filePath]), "dd");
        }

        const authorizationForm = binding.getAuthorizationForm();
        if (authorizationForm.length === 0) return failedAuthorizationStream();
        const authopen = spawn("/usr/libexec/authopen", ["-extauth", "-w", "-c", filePath]);
        return processWriteStream(authopen, "authopen", authorizationForm);
      },

      symlink(target, filePath, callback) {
        spawnAsAdmin("/bin/ln", ["-s", target, filePath], "ln", callback);
      },

      unlink(filePath, callback) {
        spawnAsAdmin("/bin/rm", ["-rf", filePath], "rm", callback);
      },

      makeTree(directoryPath, callback) {
        spawnAsAdmin("/bin/mkdir", ["-p", directoryPath], "mkdir", callback);
      },

      recursiveCopy(sourcePath, destinationPath, callback) {
        spawnAsAdmin("/bin/rm", ["-r", "-f", destinationPath], "rm", (error) => {
          if (error) return callback(error);
          spawnAsAdmin("/bin/cp", ["-r", sourcePath, destinationPath], "cp", callback);
        });
      },
    });
    break;

  case "win32":
    Object.assign(fsAdmin, {
      symlink(target, filePath, callback) {
        spawnAsAdmin("cmd", ["/c", "mklink", "/j", filePath, target], "mklink", callback);
      },

      unlink(filePath, callback) {
        fs.stat(filePath, (error, status) => {
          if (error) return callback(error);
          if (status.isDirectory()) {
            spawnAsAdmin("cmd", ["/c", "rmdir", "/s", "/q", filePath], "rmdir", callback);
          } else {
            spawnAsAdmin("cmd", ["/c", "del", "/f", "/q", filePath], "del", callback);
          }
        });
      },

      makeTree(directoryPath, callback) {
        spawnAsAdmin("cmd", ["/c", "mkdir", directoryPath], "mkdir", callback);
      },

      recursiveCopy(sourcePath, destinationPath, callback) {
        spawnAsAdmin(
          "cmd",
          ["/c", require.resolve("./src/copy-folder.cmd"), sourcePath, destinationPath],
          "robocopy",
          callback,
        );
      },
    });
    break;

  case "linux":
    Object.assign(fsAdmin, {
      clearAuthorizationCache() {
        spawnSync("/bin/pkcheck", ["--revoke-temp"]);
      },

      createWriteStream(filePath) {
        if (!fsAdmin.testMode) {
          // Prompt for credentials synchronously to avoid creating multiple simultaneous prompts.
          const noopCommand = spawnSync("/usr/bin/pkexec", ["/bin/dd"]);
          if (noopCommand.error || noopCommand.status !== 0) {
            return failedAuthorizationStream();
          }
        }

        const dd = fsAdmin.testMode
          ? spawn("/bin/dd", ["of=" + filePath])
          : spawn("/usr/bin/pkexec", ["/bin/dd", "of=" + filePath]);

        return processWriteStream(dd, "dd");
      },
    });
    break;
}

function failedAuthorizationStream() {
  return new Writable({
    construct(callback) {
      callback(new Error("Failed to obtain credentials"));
    },
  });
}

function processWriteStream(child, commandName, authorizationForm) {
  const { stdin } = child;
  let pendingWrite;
  let finish;
  let exited = false;
  const stream = new Writable({
    write(chunk, encoding, callback) {
      const complete = (error) => {
        if (pendingWrite !== complete) return;
        pendingWrite = undefined;
        callback(error);
      };
      pendingWrite = complete;
      stdin.write(chunk, encoding, complete);
    },
    final(callback) {
      // EOF lets the child finish writing. Its result completes the outer stream.
      finish = callback;
      stdin.end();
    },
    destroy(error, callback) {
      // A child can close its pipe without returning an outstanding write callback.
      if (pendingWrite) {
        pendingWrite(
          error ??
            Object.assign(new Error("Write stream was destroyed"), {
              code: "ERR_STREAM_DESTROYED",
            }),
        );
      }
      stdin.destroy();
      if (!exited) child.kill();
      callback(error);
    },
  });

  const fail = (error) => stream.destroy(error);
  stdin.on("error", fail);
  child.on("error", fail);
  child.once("exit", () => {
    exited = true;
  });
  child.once("close", (exitCode, signal) => {
    exited = true;
    if (stream.destroyed) return;
    if (exitCode !== 0) {
      const reason = signal ? "signal " + signal : "code " + exitCode;
      fail(Object.assign(new Error(commandName + " exited with " + reason), { exitCode, signal }));
    } else if (finish) {
      finish();
    } else {
      fail(new Error(commandName + " exited before all input was sent"));
    }
  });

  if (authorizationForm) stream.write(authorizationForm);
  return stream;
}

function spawnAsAdmin(command, args, commandName, callback) {
  let settled = false;
  const complete = (error) => {
    if (settled) return;
    settled = true;
    callback(error);
  };
  const started = binding.spawnAsAdmin(command, args, fsAdmin.testMode, (exitCode) => {
    complete(
      exitCode === 0 ? null : new Error(commandName + " failed with exit status " + exitCode),
    );
  });
  if (!started) process.nextTick(complete, new Error(commandName + " failed to start"));
}
