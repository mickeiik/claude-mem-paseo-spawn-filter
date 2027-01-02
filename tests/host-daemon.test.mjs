import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { resolveHostConnection, websocketTarget } = await import("../server/host-daemon.ts");

const TOKEN = "C".repeat(43);

describe("host daemon connection resolution", () => {
  let tempDir;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-paseo-host-daemon-"));
  });

  after(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("websocketTarget handles TCP, unix paths, and invalid values", () => {
    assert.deepEqual(websocketTarget("127.0.0.1:17676"), {
      url: "ws://127.0.0.1:17676/ws",
    });
    assert.deepEqual(websocketTarget("unix:///run/user/1000/paseo/owner.sock"), {
      url: "ws+unix:///run/user/1000/paseo/owner.sock:/ws",
      socketPath: "/run/user/1000/paseo/owner.sock",
    });
    assert.deepEqual(websocketTarget("/run/user/1000/paseo/owner.sock"), {
      url: "ws+unix:///run/user/1000/paseo/owner.sock:/ws",
      socketPath: "/run/user/1000/paseo/owner.sock",
    });
    assert.deepEqual(websocketTarget("pipe://\\\\.\\pipe\\paseo-owner-x"), {
      url: "ws+unix://\\\\.\\pipe\\paseo-owner-x:/ws",
    });
    assert.equal(websocketTarget(""), null);
    assert.equal(websocketTarget("not a target"), null);
    assert.equal(websocketTarget(null), null);
  });

  test("ownerEndpoint is preferred over listen and needs no legacy credential", async () => {
    const home = join(tempDir, "owner-home");
    let credentialCalls = 0;
    const connection = await resolveHostConnection({
      home,
      instance: {
        listen: "127.0.0.1:17676",
        ownerEndpoint: "/tmp/paseo-0/owner-abc.sock",
      },
      control: {
        readLocalCredentialForTarget: () => {
          credentialCalls += 1;
          return "should-not-be-used";
        },
      },
    });
    assert.equal(credentialCalls, 0);
    assert.deepEqual(connection, {
      target: {
        url: "ws+unix:///tmp/paseo-0/owner-abc.sock:/ws",
        socketPath: "/tmp/paseo-0/owner-abc.sock",
      },
      legacyCredential: null,
    });
  });

  test("older listen-only daemon uses the control credential helper when present", async () => {
    const connection = await resolveHostConnection({
      home: join(tempDir, "legacy-helper-home"),
      instance: { listen: "127.0.0.1:17676" },
      control: {
        readLocalCredentialForTarget: (home, listen) => {
          assert.equal(listen, "127.0.0.1:17676");
          return TOKEN;
        },
      },
    });
    assert.deepEqual(connection, {
      target: { url: "ws://127.0.0.1:17676/ws" },
      legacyCredential: TOKEN,
    });
  });

  test("older listen-only daemon falls back to local-credential file and handles missing exports", async () => {
    const withFile = join(tempDir, "legacy-file-home");
    mkdirSync(withFile, { recursive: true });
    writeFileSync(join(withFile, "local-credential"), `${TOKEN}\n`);
    assert.deepEqual(
      await resolveHostConnection({
        home: withFile,
        instance: { listen: "127.0.0.1:17676" },
        control: {},
      }),
      {
        target: { url: "ws://127.0.0.1:17676/ws" },
        legacyCredential: TOKEN,
      },
    );

    const noFile = await resolveHostConnection({
      home: join(tempDir, "legacy-missing-home"),
      instance: { listen: "127.0.0.1:17676" },
      control: {},
    });
    assert.deepEqual(noFile, {
      target: { url: "ws://127.0.0.1:17676/ws" },
      legacyCredential: null,
    });
  });

  test("missing instance or unusable endpoints fail closed to null", async () => {
    assert.equal(await resolveHostConnection({ home: tempDir, instance: null }), null);
    assert.equal(await resolveHostConnection({ home: tempDir, instance: {} }), null);
  });
});
