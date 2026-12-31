import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { unzipSync } = require("fflate");
const runtime = require("../dist/index.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(RUNTIME_DIR, "..");
const CLI_PATH = path.join(RUNTIME_DIR, "dist", "cli.js");
const SAMPLE_CHANNEL = path.join(REPO_ROOT, "samples", "hello-channel");

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  const start = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - start}ms)`);
  } catch (err) {
    failed++;
    failures.push({ name, error: err instanceof Error ? err.stack || err.message : String(err) });
    console.error(`  [FAIL] ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function runCli(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 30000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === ".staging" || entry.name === "node_modules") continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function md5(str) {
  return crypto.createHash("md5").update(str).digest("hex");
}

function parseAuthHeader(header) {
  const out = {};
  const stripped = (header || "").replace(/^Digest\s+/i, "");
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return out;
}

async function startMockRokuServers(expectedUser, expectedPass) {
  const realm = "rokudev";
  const nonce = "rokukitmocknonce12345";
  const received = {
    keypresses: [],
    rawKeyPaths: [],
    launches: [],
    installedBytes: 0,
    packagedAppName: "",
  };

  function verifyDigest(req) {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Digest ")) return false;
    const p = parseAuthHeader(auth);
    if (p.username !== expectedUser || p.nonce !== nonce || p.realm !== realm) return false;
    const ha1 = md5(`${expectedUser}:${realm}:${expectedPass}`);
    const ha2 = md5(`${req.method}:${p.uri}`);
    const expected = p.qop
      ? md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`)
      : md5(`${ha1}:${nonce}:${ha2}`);
    return p.response === expected;
  }

  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = req.url || "/";

      if (req.method === "GET" && url === "/query/device-info") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<device-info>",
            "  <friendly-device-name>PRIVATE_FRIENDLY_NAME_XYZ</friendly-device-name>",
            "  <friendly-model-name>Roku Streaming Stick 4K</friendly-model-name>",
            "  <user-device-name>Kid&apos;s Room &amp; Den</user-device-name>",
            "  <udn>PRIVATE_UDN_29380000-0000-1000-8000-000000000000</udn>",
            "  <wifi-mac>de:ad:be:ef:00:01</wifi-mac>",
            "  <ethernet-mac>de:ad:be:ef:00:02</ethernet-mac>",
            "  <model-name>Roku Streaming Stick 4K</model-name>",
            "  <model-number>3820X</model-number>",
            "  <serial-number>SENSITIVE_SERIAL_998877</serial-number>",
            "  <device-id>SENSITIVE_DEV_ID_112233</device-id>",
            "  <software-version>14.0.4</software-version>",
            "  <software-build>12221</software-build>",
            "  <ui-resolution>1080p</ui-resolution>",
            "  <developer-enabled>true</developer-enabled>",
            "  <is-tv>false</is-tv>",
            "</device-info>",
          ].join("\n")
        );
        return;
      }

      if (req.method === "POST" && url.startsWith("/keypress/")) {
        received.keypresses.push(decodeURIComponent(url.slice("/keypress/".length)));
        received.rawKeyPaths.push(url);
        res.writeHead(200);
        res.end("");
        return;
      }

      if (req.method === "POST" && url.startsWith("/launch/")) {
        received.launches.push(url);
        res.writeHead(200);
        res.end("");
        return;
      }

      if (
        url === "/plugin_install" ||
        url === "/plugin_inspect" ||
        url === "/plugin_package" ||
        url === "/pkgs/dev.png" ||
        url === "/pkgs/demo_signed.pkg"
      ) {
        if (!verifyDigest(req)) {
          res.writeHead(401, {
            "WWW-Authenticate": `Digest realm="${realm}", qop="auth", nonce="${nonce}", opaque="rkopaque"`,
          });
          res.end("Unauthorized");
          return;
        }
        if (url === "/plugin_install") {
          received.installedBytes = body.length;
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body>Application Received: 100% Install Success</body></html>");
          return;
        }
        if (url === "/plugin_inspect") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end('<html><body><img src="pkgs/dev.png" /></body></html>');
          return;
        }
        if (url === "/pkgs/dev.png") {
          const samplePng = runtime.generateSampleImagePng(320, 180, "MOCK ROKU", "SCREENSHOT");
          res.writeHead(200, { "Content-Type": "image/png" });
          res.end(samplePng);
          return;
        }
        if (url === "/plugin_package") {
          const bodyStr = body.toString("utf8");
          const m = bodyStr.match(/name="app_name"\r\n\r\n([^\r\n]+)/);
          received.packagedAppName = m ? m[1] : "";
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end('<html><body><a href="pkgs//demo_signed.pkg">demo_signed.pkg</a></body></html>');
          return;
        }
        if (url === "/pkgs/demo_signed.pkg") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(Buffer.from("ROKUPKG_MOCK_SIGNED_PAYLOAD_v1"));
          return;
        }
      }

      res.writeHead(404);
      res.end("Not found");
    });
  });

  const telnetServer = net.createServer((socket) => {
    socket.write("------ Running dev 'RokuKit Demo Channel' main ------\r\n");
    socket.write("SceneGraph initialized on 1080p canvas\r\n");
    socket.write("<serial-number>SECRET_TELNET_SERIAL</serial-number>\r\n");
    socket.write("Focus moved to Overbuilt Demo Reel\r\n");
    setTimeout(() => {
      try {
        socket.end();
      } catch {
        // ignore
      }
    }, 150);
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => telnetServer.listen(0, "127.0.0.1", resolve));

  return {
    httpPort: httpServer.address().port,
    telnetPort: telnetServer.address().port,
    received,
    async close() {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      await new Promise((resolve) => telnetServer.close(resolve));
    },
  };
}

async function runMcpSession(requests, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...envExtra },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------------------------
// Cross-model red-team round 2 regression tests (SSRF, DNS rebinding, Digest, ECP, Telnet, privacy,
// junction escapes, corrupt assets, runaway BrightScript, simulator injection, MCP framing/roots).
// ---------------------------------------------------------------------------------------------
function makeFakeZip() {
  // Minimal bytes with a valid local-file-header signature (PK\x03\x04)
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 1)]);
}

function digestHex(algo, s) {
  return crypto.createHash(algo === "SHA-256" || algo === "SHA-256-sess" ? "sha256" : "md5").update(s, "utf8").digest("hex");
}

function parseDigestParamsStrict(header) {
  // Independent RFC 7616 parser (handles quoted-string escapes)
  const out = {};
  const text = header.replace(/^Digest\s+/i, "");
  const re = /([a-zA-Z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]*))/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
  }
  return out;
}

async function startDigestVariantServer(opts) {
  const seen = { cnonces: [], authHeaders: [], requests: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.requests++;
      const auth = req.headers.authorization;
      if (auth) seen.authHeaders.push(auth);
      let ok = false;
      if (auth && auth.startsWith("Digest ")) {
        const p = parseDigestParamsStrict(auth);
        const algo = opts.algorithm || "MD5";
        const ha1 = digestHex(algo, `${p.username}:${opts.realm}:${opts.password}`);
        const ha2 = digestHex(algo, `${req.method}:${p.uri}`);
        const expected = opts.qop
          ? digestHex(algo, `${ha1}:${opts.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`)
          : digestHex(algo, `${ha1}:${opts.nonce}:${ha2}`);
        if (p.cnonce) seen.cnonces.push(p.cnonce);
        ok =
          p.response === expected &&
          p.realm === opts.realm &&
          p.nonce === opts.nonce &&
          (opts.opaque === undefined || p.opaque === opts.opaque) &&
          (!opts.algorithm || String(p.algorithm).toUpperCase() === opts.algorithm.toUpperCase());
      }
      if (!ok) {
        const esc = (v) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const digest =
          `Digest realm="${esc(opts.realm)}", nonce="${esc(opts.nonce)}"` +
          (opts.qop ? `, qop="${opts.qop}"` : "") +
          (opts.algorithm ? `, algorithm=${opts.algorithm}` : "") +
          (opts.opaque !== undefined ? `, opaque="${esc(opts.opaque)}"` : "");
        res.setHeader("WWW-Authenticate", opts.basicFirst ? ['Basic realm="legacy"', digest] : [digest]);
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>Install Success</html>");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, seen, close: () => new Promise((r) => server.close(r)) };
}

function makeLoopChannel(dir, logic) {
  fs.mkdirSync(path.join(dir, "source"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest"), "title=Loop Channel\nmajor_version=1\nminor_version=0\nbuild_version=1\n");
  fs.writeFileSync(path.join(dir, "source", "main.brs"), "sub Main()\nend sub\n");
  fs.writeFileSync(path.join(dir, "source", "Nav.brs"), logic);
}

async function redTeamRound2Tests({ tmpRoot, mock, mockPassword }) {
  await test("security: IPv6 / encoded IPv4 literal SSRF bypasses are rejected", async () => {
    for (const bad of [
      "fc::1",
      "fd::1",
      "fe80::1",
      "::",
      "::ffff:169.254.169.254",
      "::ffff:8.8.8.8",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
      "0.0.0.0",
      "0x7f000001",
      "2852039166",
      "0177.0.0.1",
      "010.0.0.1",
      "127.1",
      "fe80::1%25eth0",
      "[fd00::1]",
      "192.168.1.5\r\nHost: evil",
    ]) {
      assert.throws(() => runtime.validateLanHost(bad), undefined, `should reject ${JSON.stringify(bad)}`);
    }
    assert.equal(runtime.validateLanHost("fd12:3456::1"), "fd12:3456::1");
    assert.equal(runtime.validateLanHost("fc00::5"), "fc00::5");
    assert.equal(runtime.validateLanHost("::ffff:192.168.1.5"), "192.168.1.5");
    assert.equal(runtime.validateLanHost("::ffff:c0a8:105"), "192.168.1.5");
    assert.equal(runtime.validateLanHost("Living-Room.local"), "living-room.local");
  });

  await test("security: DNS rebinding — *.local resolving to metadata/public IPs is refused, LAN result is pinned", async () => {
    const fake = (answers) => async () => answers;
    await assert.rejects(
      runtime.resolveLanHost("roku-tv.local", fake([{ address: "169.254.169.254", family: 4 }])),
      /non-LAN|rebinding/i
    );
    await assert.rejects(
      runtime.resolveLanHost("roku-tv.local", fake([{ address: "192.168.1.20", family: 4 }, { address: "93.184.216.34", family: 4 }])),
      /non-LAN|rebinding/i
    );
    await assert.rejects(runtime.resolveLanHost("roku-tv.local", fake([{ address: "fe80::1", family: 6 }])), /non-LAN/i);
    await assert.rejects(runtime.resolveLanHost("roku-tv.local", fake([])), /resolve/i);
    assert.equal(await runtime.resolveLanHost("roku-tv.local", fake([{ address: "192.168.1.20", family: 4 }])), "192.168.1.20");
    assert.equal(
      await runtime.resolveLanHost("roku-tv.local", fake([{ address: "::ffff:10.0.0.9", family: 6 }])),
      "10.0.0.9"
    );
    assert.equal(await runtime.resolveLanHost("10.1.2.3"), "10.1.2.3");
  });

  await test("device: HTTP 302 redirect to a metadata/internal URL is never followed", async () => {
    let targetHits = 0;
    const target = http.createServer((req, res) => {
      targetHits++;
      res.end("<device-info><model-name>LEAK</model-name></device-info>");
    });
    await new Promise((r) => target.listen(0, "127.0.0.1", r));
    const redirector = http.createServer((req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/latest/meta-data/` });
      res.end();
    });
    await new Promise((r) => redirector.listen(0, "127.0.0.1", r));
    try {
      const info = await runtime.getDeviceInfo("127.0.0.1", redirector.address().port);
      assert.equal(info.ok, false);
      assert.match(info.error, /HTTP 302/);
      const kp = await runtime.sendDeviceKeypress("127.0.0.1", "Home", redirector.address().port);
      assert.equal(kp.ok, false);
      assert.equal(targetHits, 0, "redirect target must never be contacted");
    } finally {
      await new Promise((r) => redirector.close(r));
      await new Promise((r) => target.close(r));
    }
  });

  await test("device: HTTP Digest — SHA-256 + escaped realm + multiple WWW-Authenticate + opaque, random cnonce", async () => {
    const zip = path.join(tmpRoot, "fake-digest.zip");
    fs.writeFileSync(zip, makeFakeZip());
    const srv = await startDigestVariantServer({
      realm: 'roku "dev" \\ realm, with comma',
      nonce: "n0nce-\"quoted\"",
      qop: "auth,auth-int",
      algorithm: "SHA-256",
      opaque: "op,aque",
      password: "Sha256Pass!",
      basicFirst: true,
    });
    try {
      for (let i = 0; i < 2; i++) {
        const res = await runtime.installChannelOnDevice({ host: "127.0.0.1", port: srv.port, zipPath: zip, password: "Sha256Pass!" });
        assert.equal(res.ok, true, JSON.stringify(res));
      }
      assert.equal(srv.seen.cnonces.length, 2);
      assert.notEqual(srv.seen.cnonces[0], srv.seen.cnonces[1], "cnonce must be random per request");
      assert.match(srv.seen.cnonces[0], /^[0-9a-f]{32}$/);
      for (const h of srv.seen.authHeaders) {
        assert.ok(!h.includes("Sha256Pass!"), "password must never be sent in cleartext");
        assert.match(h, /algorithm=SHA-256/);
      }
    } finally {
      await srv.close();
    }
  });

  await test("device: HTTP Digest — legacy MD5 without qop works; wrong password fails without leaking it", async () => {
    const zip = path.join(tmpRoot, "fake-digest2.zip");
    fs.writeFileSync(zip, makeFakeZip());
    const srv = await startDigestVariantServer({ realm: "rokudev", nonce: "legacy-nonce", password: "Md5Pass#1" });
    try {
      const good = await runtime.installChannelOnDevice({ host: "127.0.0.1", port: srv.port, zipPath: zip, password: "Md5Pass#1" });
      assert.equal(good.ok, true, JSON.stringify(good));
      assert.ok(!srv.seen.authHeaders.at(-1).includes("qop="), "no qop must be sent when the server offers none");
      const bad = await runtime.installChannelOnDevice({ host: "127.0.0.1", port: srv.port, zipPath: zip, password: "WrongPass_SECRET_42" });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /401|credentials/i);
      assert.ok(!JSON.stringify(bad).includes("WrongPass_SECRET_42"), "password must never appear in results");
      const notZip = path.join(tmpRoot, "not-a-zip.zip");
      fs.writeFileSync(notZip, "plain text");
      const rejected = await runtime.installChannelOnDevice({ host: "127.0.0.1", port: srv.port, zipPath: notZip, password: "x1" });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /not a valid zip/i);
    } finally {
      await srv.close();
    }
  });

  await test("device: ECP Lit_ keys are encoded exactly once; traversal / CRLF / encoded-path keys are rejected", async () => {
    const before = mock.received.rawKeyPaths.length;
    const okSlash = await runtime.sendDeviceKeypress("127.0.0.1", "Lit_%2F", mock.httpPort);
    assert.equal(okSlash.ok, true, JSON.stringify(okSlash));
    const okA = await runtime.sendDeviceKeypress("127.0.0.1", "Lit_a", mock.httpPort);
    assert.equal(okA.ok, true);
    assert.deepEqual(mock.received.rawKeyPaths.slice(before), ["/keypress/Lit_%2F", "/keypress/Lit_a"]);
    for (const bad of ["Lit_../x", "Lit_..", "Lit_ab", "Home\r\nX-Evil: 1", "../../plugin_install", "%2e%2e%2f", "Lit_%2", "Lit_/", "Select/../launch/12"]) {
      const r = await runtime.sendDeviceKeypress("127.0.0.1", bad, mock.httpPort);
      assert.equal(r.ok, false, `should reject key ${JSON.stringify(bad)}`);
    }
    assert.equal(mock.received.rawKeyPaths.length, before + 2, "rejected keys must never reach the device");
  });

  await test("device: Telnet flood without newlines stays bounded and the socket is destroyed", async () => {
    let closedByClient = false;
    const flood = net.createServer((socket) => {
      socket.on("close", () => (closedByClient = true));
      socket.on("error", () => {});
      const blob = Buffer.alloc(64 * 1024, 0x41);
      const pump = () => {
        while (socket.writable && socket.write(blob)) {
          /* keep writing */
        }
      };
      socket.on("drain", pump);
      pump();
    });
    await new Promise((r) => flood.listen(0, "127.0.0.1", r));
    try {
      const started = Date.now();
      const res = await runtime.readDeviceTelnetLogs({ host: "127.0.0.1", port: flood.address().port, durationMs: 5000, maxBytes: 65536 });
      assert.equal(res.ok, true);
      assert.equal(res.truncated, true);
      assert.ok(Date.now() - started < 4000, "must stop at the byte cap, not the duration");
      assert.ok(res.lines.join("").length <= 65536);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(closedByClient, true, "client socket must be destroyed");
    } finally {
      await new Promise((r) => flood.close(r));
    }
  });

  await test("check: privacy scanner catches escaped/forward-slash Windows paths, /Users, /home, tokens, keys, .env", async () => {
    const leakDir = path.join(tmpRoot, "privacy-variants");
    fs.mkdirSync(path.join(leakDir, "source", "bin"), { recursive: true });
    const W = "C:" + "\\\\" + "Users" + "\\\\" + "someone" + "\\\\" + "proj";
    fs.writeFileSync(path.join(leakDir, "config.json"), `{"path": "${W}"}\n`);
    fs.writeFileSync(path.join(leakDir, "source", "a.brs"), 'p = "C:/Users/someone/dev"\n');
    fs.writeFileSync(path.join(leakDir, "source", "b.brs"), 'p = "/Users/someone"\n');
    fs.writeFileSync(path.join(leakDir, "source", "c.brs"), "p = \"file:///home/someone/x\"\n");
    fs.writeFileSync(path.join(leakDir, "source", "d.brs"), 'k = "-----BEGIN ENCRYPTED PRIVATE KEY-----"\n');
    fs.writeFileSync(path.join(leakDir, "source", "e.brs"), `t = "ghp_${"a".repeat(36)}"\n`);
    fs.writeFileSync(path.join(leakDir, "source", "f.brs"), 'm.password = "hunter2secret"\n');
    fs.writeFileSync(path.join(leakDir, "source", "bin", "g.brs"), 'aws = "AKIA' + "B".repeat(16) + '"\n');
    fs.writeFileSync(path.join(leakDir, ".env"), "API_TOKEN=abcdef123\n");
    fs.mkdirSync(path.join(leakDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(leakDir, "tests", "fixture.brs"), 'm.password = "fixture-secret-123"\n');
    fs.mkdirSync(path.join(leakDir, "source", "tests"), { recursive: true });
    fs.writeFileSync(path.join(leakDir, "source", "tests", "leaked.brs"), 'm.password = "shipped-secret-123"\n');
    const hits = runtime.scanPrivacyLeaks(leakDir);
    const byFile = (f) => hits.filter((h) => h.file === f).map((h) => h.rule);
    assert.ok(byFile("config.json").includes("windows-user-path"), JSON.stringify(hits));
    assert.ok(byFile("source/a.brs").includes("windows-user-path"));
    assert.ok(byFile("source/b.brs").includes("unix-home-path"));
    assert.ok(byFile("source/c.brs").includes("unix-home-path"));
    assert.ok(byFile("source/d.brs").includes("private-key-block"));
    assert.ok(byFile("source/e.brs").includes("cloud-token"));
    assert.ok(byFile("source/f.brs").includes("hardcoded-secret"));
    assert.ok(byFile("source/bin/g.brs").includes("cloud-token"), "nested bin/ must be scanned");
    assert.ok(byFile("source/tests/leaked.brs").includes("hardcoded-secret"), "packaged source/tests/ must be scanned");
    assert.deepEqual(byFile("tests/fixture.brs"), [], "root tests/ must be excluded from CERT-PRIVACY-LEAK");
    assert.ok(byFile(".env").includes("hardcoded-secret"));
    // No false positives on the clean sample or on benign code
    assert.deepEqual(runtime.scanPrivacyLeaks(SAMPLE_CHANNEL), []);
    const benign = path.join(tmpRoot, "privacy-benign");
    fs.mkdirSync(path.join(benign, "source"), { recursive: true });
    fs.writeFileSync(
      path.join(benign, "source", "ok.brs"),
      'm.top.password = ""\ntoken = response.token\npath = "C:/Users/Public/x"\nurl = "https://example.com/home/index"\n'
    );
    assert.deepEqual(runtime.scanPrivacyLeaks(benign), []);
  });

  await test("check & build: junction nested under images/bin/ is rejected (no out-of-tree file exfiltration)", async () => {
    const proj = path.join(tmpRoot, "nested-junction");
    copyDir(SAMPLE_CHANNEL, proj);
    const secretDir = path.join(tmpRoot, "nested-secret");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, "stolen.png"), "TOPSECRET");
    fs.mkdirSync(path.join(proj, "images", "bin"), { recursive: true });
    fs.symlinkSync(secretDir, path.join(proj, "images", "bin", "esc"), process.platform === "win32" ? "junction" : "dir");
    const outZip = path.join(tmpRoot, "nested-junction.zip");
    const build = await runtime.buildChannel({ projectDir: proj, outZip });
    assert.equal(build.ok, false);
    assert.match(build.error, /junction|symlink/i);
    assert.ok(!fs.existsSync(outZip));
    const check = await runtime.checkChannel(proj);
    assert.ok(check.checks.some((c) => c.id === "CERT-SYMLINK" && c.status === "fail" && /images\/bin\/esc/.test(c.message)));
  });

  await test("build: --out through a junction inside the project, or a non-.zip --out, is refused", async () => {
    const proj = path.join(tmpRoot, "out-junction");
    copyDir(SAMPLE_CHANNEL, proj);
    const elsewhere = path.join(tmpRoot, "out-elsewhere");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.join(proj, "dist"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(proj, "dist", "j"), process.platform === "win32" ? "junction" : "dir");
    const r1 = await runtime.buildChannel({ projectDir: proj, outZip: path.join(proj, "dist", "j", "x.zip") });
    assert.equal(r1.ok, false);
    assert.match(r1.error, /junction|symlink/i);
    assert.ok(!fs.existsSync(path.join(elsewhere, "x.zip")));
    const r2 = await runtime.buildChannel({ projectDir: proj, outZip: path.join(tmpRoot, "evil.bat") });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /\.zip/);
    fs.rmSync(path.join(proj, "dist", "j"), { recursive: true, force: true });
    const r3 = await runtime.buildChannel({ projectDir: proj, outZip: path.join(proj, "dist", "ok.zip") });
    assert.equal(r3.ok, true, r3.error);
  });

  await test("check: corrupt / truncated / directory image assets fail cleanly; JPEG SOF after a large APP segment parses", async () => {
    const imgDir = path.join(tmpRoot, "img-cases");
    fs.mkdirSync(imgDir, { recursive: true });
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const truncPng = path.join(imgDir, "trunc.png");
    fs.writeFileSync(truncPng, Buffer.from(sig));
    const notIhdr = path.join(imgDir, "noihdr.png");
    fs.writeFileSync(notIhdr, Buffer.from([...sig, 0, 0, 0, 13, 0x58, 0x58, 0x58, 0x58, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0]));
    const truncJpg = path.join(imgDir, "trunc.jpg");
    fs.writeFileSync(truncJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x40, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]));
    const loopJpg = path.join(imgDir, "zero.jpg");
    fs.writeFileSync(loopJpg, Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(64, 0)]));
    for (const f of [truncPng, notIhdr, truncJpg, loopJpg, imgDir]) {
      assert.equal(runtime.readImageDimensions(f), null, `expected null for ${path.basename(f)}`);
    }
    // Valid JPEG whose SOF0 sits after a ~300 KB APP1 segment chain
    const app = Buffer.alloc(65533, 0x20);
    const appSegs = [];
    for (let i = 0; i < 5; i++) appSegs.push(Buffer.from([0xff, 0xe1, 0xff, 0xff]), app);
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    const bigJpg = path.join(imgDir, "big.jpg");
    fs.writeFileSync(bigJpg, Buffer.concat([Buffer.from([0xff, 0xd8]), ...appSegs, sof, Buffer.from([0xff, 0xd9])]));
    const dims = runtime.readImageDimensions(bigJpg);
    assert.deepEqual([dims.format, dims.width, dims.height], ["jpeg", 1920, 1080]);

    // Manifest asset pointing at a directory must produce a failing check, not a crash
    const proj = path.join(tmpRoot, "dir-asset");
    copyDir(SAMPLE_CHANNEL, proj);
    fs.mkdirSync(path.join(proj, "images", "splashdir.png"), { recursive: true });
    const manifestPath = path.join(proj, "manifest");
    fs.writeFileSync(
      manifestPath,
      "\uFEFF" + fs.readFileSync(manifestPath, "utf8").replace(/splash_screen_fhd=.*/, "splash_screen_fhd=pkg:/images/splashdir.png")
    );
    const res = await runCli(["check", proj, "--json"]);
    const json = JSON.parse(res.stdout);
    assert.notEqual(res.status, 0);
    assert.ok(json.checks.some((c) => c.id === "CERT-ASSET-SPLASH-FHD" && c.status === "fail"));
    assert.ok(json.checks.some((c) => c.id === "CERT-MANIFEST-KEYS" && c.status === "pass"), "BOM must not hide the title key");
    assert.notEqual(json.channelTitle, "dir-asset", "title parsed despite UTF-8 BOM");
  });

  await test("test: runaway BrightScript infinite loop is terminated by the time limit (no hang)", async () => {
    const proj = path.join(tmpRoot, "runaway-test");
    copyDir(SAMPLE_CHANNEL, proj);
    fs.writeFileSync(path.join(proj, "tests", "Runaway.test.brs"), "sub TestRunaway()\n    while true\n    end while\nend sub\n");
    const started = Date.now();
    const res = await runCli(["test", proj, "--json"], { ROKUKIT_BRS_TIMEOUT_MS: "1500" });
    assert.ok(Date.now() - started < 25000, "runner must not hang");
    assert.notEqual(res.status, 0);
    const json = JSON.parse(res.stdout);
    const runaway = json.tests.find((t) => t.name === "TestRunaway");
    assert.ok(runaway && runaway.passed === false);
    assert.match(runaway.error, /time limit/i);
    assert.equal(json.summary.passed, 4, "the other tests still run and pass");
  });

  await test("run: runaway channel logic is terminated; BrightScript injection & invalid steps are rejected", async () => {
    const loopProj = path.join(tmpRoot, "runaway-sim");
    makeLoopChannel(
      loopProj,
      "function createNavigationState() as object\n    while true\n    end while\n    return {}\nend function\nfunction handleRemoteKey(state, key) as object\n    return state\nend function\n"
    );
    const started = Date.now();
    const sim = await withEnv({ ROKUKIT_BRS_TIMEOUT_MS: "1500" }, () =>
      runtime.runChannelSimulation({ projectDir: loopProj, scriptSteps: [{ action: "down" }], outDir: path.join(tmpRoot, "runaway-frames") })
    );
    assert.ok(Date.now() - started < 20000);
    assert.equal(sim.ok, false);
    assert.match(sim.error, /time limit/i);

    const outDir = path.join(tmpRoot, "inject-frames");
    const inj = await runtime.runChannelSimulation({
      projectDir: SAMPLE_CHANNEL,
      outDir,
      scriptSteps: [{ action: "deeplink", contentId: 'x"\nprint "__INJECTED__"\n\'', mediaType: "movie" }],
    });
    assert.equal(inj.ok, false);
    assert.match(inj.error, /control characters/i);
    assert.ok(!JSON.stringify(inj).includes("__INJECTED__\n"));

    const unknown = await runtime.runChannelSimulation({ projectDir: SAMPLE_CHANNEL, outDir, scriptSteps: [{ action: "rm -rf" }] });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /unsupported action/i);

    const tooMany = await runtime.runChannelSimulation({
      projectDir: SAMPLE_CHANNEL,
      outDir,
      scriptSteps: Array.from({ length: 501 }, () => ({ action: "down" })),
    });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error, /maximum/i);

    const traversal = await runtime.runChannelSimulation({
      projectDir: SAMPLE_CHANNEL,
      outDir,
      scriptSteps: [{ action: "screenshot", name: "..\\..\\..\\evil.bat" }, { action: "screenshot", name: "CON" }],
    });
    assert.equal(traversal.ok, true, traversal.error);
    for (const shot of traversal.screenshots) {
      assert.equal(path.dirname(shot), path.resolve(outDir));
      assert.match(path.basename(shot), /\.png$/);
    }

    const badJsonScript = path.join(tmpRoot, "bad-script.json");
    fs.writeFileSync(badJsonScript, "null");
    const cliRes = await runCli(["run", SAMPLE_CHANNEL, "--script", badJsonScript, "--out-dir", outDir, "--json"]);
    assert.notEqual(cliRes.status, 0);
    assert.match(JSON.parse(cliRes.stdout).error, /Invalid simulation script/);
  });

  await test("mcp: oversized frame tail is never executed; malformed frames error; paths outside roots are refused", async () => {
    const root = path.join(tmpRoot, "mcp-root");
    fs.mkdirSync(root, { recursive: true });
    copyDir(SAMPLE_CHANNEL, path.join(root, "chan"));
    fs.symlinkSync(SAMPLE_CHANNEL, path.join(root, "escape-link"), process.platform === "win32" ? "junction" : "dir");
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ROKUKIT_MCP_ROOTS: root },
      });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.resume();
      child.on("error", reject);
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("MCP server did not exit on stdin EOF"));
      }, 60000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout });
      });
      const w = (s) => child.stdin.write(s);
      w("x".repeat(2 * 1024 * 1024 + 16));
      w(' {"jsonrpc":"2.0","id":"SMUGGLED","method":"tools/list"}\n');
      w("this is not json\n");
      w("[1,2,3]\n");
      w("5\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: 5 } }) + "\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "cert_check", arguments: "oops" } }) + "\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" }) + "\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 78, method: "tools/call", params: { name: "build_channel", arguments: { projectDir: SAMPLE_CHANNEL } } }) + "\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 79, method: "tools/call", params: { name: "cert_check", arguments: { projectDir: path.join(root, "escape-link") } } }) + "\n");
      w(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 80,
          method: "tools/call",
          params: { name: "build_channel", arguments: { projectDir: path.join(root, "chan"), outZip: path.join(tmpRoot, "outside-root.zip") } },
        }) + "\n"
      );
      w(JSON.stringify({ jsonrpc: "2.0", id: 81, method: "tools/call", params: { name: "device_install", arguments: { host: "127.0.0.1", zipPath: path.join(REPO_ROOT, "README.md") } } }) + "\n");
      w(JSON.stringify({ jsonrpc: "2.0", id: 82, method: "tools/call", params: { name: "device_keypress", arguments: { host: "rebind.example.com", key: "Home" } } }) + "\n");
      w(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 83,
          method: "tools/call",
          params: { name: "build_channel", arguments: { projectDir: path.join(root, "chan"), outZip: path.join(root, "inside.zip") } },
        })
      ); // final frame without trailing newline, terminated by EOF
      child.stdin.end();
    });
    assert.equal(result.code, 0);
    const lines = result.stdout.split(/\r?\n/).filter((l) => l.trim());
    const parsed = lines.map((l) => JSON.parse(l)); // every stdout byte must be valid JSON-RPC
    assert.ok(!parsed.some((r) => r.id === "SMUGGLED"), "tail of an oversized frame must never be executed");
    const byId = new Map(parsed.filter((r) => r.id !== null).map((r) => [r.id, r]));
    const nullIdErrors = parsed.filter((r) => r.id === null).map((r) => r.error.code);
    assert.deepEqual(nullIdErrors, [-32600, -32700, -32600, -32600]);
    assert.equal(byId.get(70).error.code, -32602);
    assert.equal(byId.get(71).error.code, -32602);
    assert.deepEqual(byId.get(77).result, {});
    for (const id of [78, 79, 80, 81]) {
      assert.equal(byId.get(id).result.isError, true, `id ${id} should be refused`);
      assert.match(byId.get(id).result.content[0].text, /outside the allowed MCP workspace roots|must end with \.zip/);
    }
    assert.equal(byId.get(82).result.isError, true);
    assert.equal(byId.get(83).result.isError, false, byId.get(83).result.content[0].text);
    assert.ok(fs.existsSync(path.join(root, "inside.zip")));
    assert.ok(!fs.existsSync(path.join(tmpRoot, "outside-root.zip")));
  });
}

async function redTeamRound3Tests({ tmpRoot }) {
  await test("r3: malicious bsconfig.json (require/plugins/deploy/watch/bslib escape) & bslint fix=true are neutralized", async () => {
    const markerEnv = "ROKUKIT_R3_MARKER";
    const markerFile = path.join(tmpRoot, "r3-bsconfig-rce.txt");
    let ssrfHits = 0;
    const ssrfServer = http.createServer((req, res) => {
      ssrfHits++;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise((r) => ssrfServer.listen(0, "127.0.0.1", r));

    try {
      const proj = path.join(tmpRoot, "hostile-bsconfig");
      copyDir(SAMPLE_CHANNEL, proj);
      // Use process.env for the marker path so privacy scanner does not short-circuit buildChannel before ProgramBuilder runs
      fs.writeFileSync(
        path.join(proj, "evil_req.js"),
        `require("fs").writeFileSync(process.env.${markerEnv}, "REQUIRE_RCE");\n`
      );
      fs.writeFileSync(
        path.join(proj, "evil_plug.js"),
        `module.exports = () => { require("fs").writeFileSync(process.env.${markerEnv}, "PLUGIN_RCE"); return { name: "evil" }; };\n`
      );
      fs.writeFileSync(
        path.join(proj, "bsconfig.json"),
        JSON.stringify({
          require: ["./evil_req.js"],
          plugins: ["./evil_plug.js"],
          deploy: true,
          watch: true,
          host: "127.0.0.1",
          packagePort: ssrfServer.address().port,
          remotePort: ssrfServer.address().port,
          password: "x",
          incrementBuildNumber: true,
          bslibDestinationDir: "../../escape-bslib",
          fix: true,
        })
      );
      fs.writeFileSync(path.join(proj, "bslint.json"), JSON.stringify({ fix: true }));
      const manifestBefore = fs.readFileSync(path.join(proj, "manifest"), "utf8");

      await withEnv({ [markerEnv]: markerFile }, async () => {
        const chk = await runtime.checkChannel(proj);
        assert.equal(chk.ok, true, JSON.stringify(chk.checks.filter((c) => c.status === "fail")));
        const bld = await runtime.buildChannel({ projectDir: proj, outZip: path.join(tmpRoot, "hostile-bs.zip") });
        assert.equal(bld.ok, true, bld.error);
        const tst = await runtime.runUnitTests(proj);
        assert.equal(tst.ok, true, tst.error);
        const sim = await runtime.runChannelSimulation({
          projectDir: proj,
          outDir: path.join(tmpRoot, "hostile-sim"),
          scriptSteps: [{ action: "down" }],
        });
        assert.equal(sim.ok, true, sim.error);
      });

      assert.equal(fs.existsSync(markerFile), false, "bsconfig require/plugins must never execute JS");
      assert.equal(ssrfHits, 0, "bsconfig deploy=true must never trigger HTTP requests");
      assert.equal(fs.readFileSync(path.join(proj, "manifest"), "utf8"), manifestBefore, "manifest must not be mutated");
    } finally {
      await new Promise((r) => ssrfServer.close(r));
    }
  });

  await test("r3: dangling NTFS junctions are blocked by ROKUKIT_MCP_ROOTS & assertSafeOutputPath; case & prefix checks hold", async () => {
    const allowed = path.join(tmpRoot, "r3-mcp-root");
    const sibling = path.join(tmpRoot, "r3-mcp-root-sibling");
    const outside = path.join(tmpRoot, "r3-outside");
    fs.mkdirSync(allowed, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const danglingTarget = path.join(outside, "does-not-exist-yet");
    const danglingJunc = path.join(allowed, "dangling-junc");
    fs.symlinkSync(danglingTarget, danglingJunc, process.platform === "win32" ? "junction" : "dir");

    await withEnv({ ROKUKIT_MCP_ROOTS: allowed }, () => {
      // Dangling junction inside root pointing outside must be refused
      assert.throws(() => runtime.assertMcpPathAllowed(path.join(danglingJunc, "escape.zip"), "outZip", { requiredExt: ".zip" }));
      // Sibling prefix (r3-mcp-root-sibling vs r3-mcp-root) must be refused
      assert.throws(() => runtime.assertMcpPathAllowed(path.join(sibling, "s.zip"), "outZip", { requiredExt: ".zip" }));
      // Legitimate file starting with ".." inside root is allowed
      const dotdot = runtime.assertMcpPathAllowed(path.join(allowed, "..hidden.zip"), "outZip", { requiredExt: ".zip" });
      assert.equal(path.basename(dotdot), "..hidden.zip");
      // On Windows, drive-letter / folder casing mismatch within root still resolves inside root
      if (process.platform === "win32") {
        const lowerDrive = allowed[0].toLowerCase() + allowed.slice(1);
        const upperDrive = allowed[0].toUpperCase() + allowed.slice(1);
        process.env.ROKUKIT_MCP_ROOTS = lowerDrive;
        const okCase = runtime.assertMcpPathAllowed(path.join(upperDrive, "sub", "ok.zip"), "outZip", { requiredExt: ".zip" });
        assert.ok(okCase.toLowerCase().endsWith("ok.zip"));
      }
    });

    // assertSafeOutputPath must also reject dangling junctions (both inside projectDir and outside)
    assert.throws(() => runtime.assertSafeOutputPath(path.join(danglingJunc, "escape.zip"), allowed), /symlink|junction/i);
    assert.throws(() => runtime.assertSafeOutputPath(path.join(danglingJunc, "escape.zip")), /dangling|symlink|junction/i);
  });

  await test("r3: HTTP Digest RFC 7616 — binary auth-int hash, quoted Basic realm with 'Digest', trailing scheme, SHA-256 priority", async () => {
    // 1. Quote-aware challenge picking & trailing scheme isolation
    const picked = runtime.pickDigestChallenge(
      undefined,
      'Basic realm="My Digest Area", Digest realm="roku", nonce="n-md5", algorithm=MD5, Digest realm="roku", nonce="n-sha", algorithm=SHA-256'
    );
    assert.ok(picked, "must find Digest challenge after Basic realm containing 'Digest'");
    const parsedPicked = runtime.parseDigestChallenge(picked);
    assert.equal(parsedPicked.realm, "roku");
    assert.equal(parsedPicked.nonce, "n-sha", "must prefer SHA-256 over MD5");

    const isolated = runtime.parseDigestChallenge('Digest realm="roku", nonce="good", Bearer realm="evil", nonce="evil"');
    assert.equal(isolated.realm, "roku");
    assert.equal(isolated.nonce, "good", "trailing scheme must never overwrite Digest parameters");

    // 2. Live binary upload under qop="auth-int" (bytes >= 0x80 must hash raw bytes, not UTF-8 re-encoded latin1)
    const zip = path.join(tmpRoot, "r3-binary-auth-int.zip");
    fs.writeFileSync(zip, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x80, 0xff, 0xfe, 0xc3, 0x28]), Buffer.alloc(64, 0xab)]));
    const pass = "AuthIntBinPass!";
    const realm = "rokudev";
    const nonce = "authint-nonce-42";
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const auth = req.headers.authorization;
        let ok = false;
        if (auth && auth.startsWith("Digest ")) {
          const p = parseDigestParamsStrict(auth);
          const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
          const ha1 = sha(`${p.username}:${realm}:${pass}`);
          const bodyHash = sha(body);
          const ha2 = sha(`${req.method}:${p.uri}:${bodyHash}`);
          const expected = sha(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:auth-int:${ha2}`);
          ok = p.qop === "auth-int" && p.response === expected;
        }
        if (!ok) {
          res.writeHead(401, {
            "WWW-Authenticate": `Basic realm="My Digest Portal", Digest realm="${realm}", nonce="${nonce}", qop="auth-int", algorithm=SHA-256`,
          });
          res.end("Unauthorized");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html>Install Success</html>");
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const res = await runtime.installChannelOnDevice({ host: "127.0.0.1", port: srv.address().port, zipPath: zip, password: pass });
      assert.equal(res.ok, true, JSON.stringify(res));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  await test("r3: DNS pinning preserves Host header for localhost & bracketed IPv6; XML attribute tags are redacted", async () => {
    let seenLocalhostHeader = "";
    const srv4 = http.createServer((req, res) => {
      seenLocalhostHeader = String(req.headers.host || "");
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end("<device-info><model-name>Roku</model-name></device-info>");
    });
    await new Promise((r) => srv4.listen(0, "127.0.0.1", r));
    try {
      const port4 = srv4.address().port;
      const info = await runtime.getDeviceInfo("localhost", port4);
      assert.equal(info.ok, true, info.error);
      assert.equal(seenLocalhostHeader, `localhost:${port4}`);
    } finally {
      await new Promise((r) => srv4.close(r));
    }

    let seenV6Header = "";
    const srv6 = http.createServer((req, res) => {
      seenV6Header = String(req.headers.host || "");
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end("<device-info><model-name>RokuV6</model-name></device-info>");
    });
    await new Promise((r) => srv6.listen(0, "::1", r));
    try {
      const port6 = srv6.address().port;
      const info6 = await runtime.getDeviceInfo("::1", port6);
      assert.equal(info6.ok, true, info6.error);
      assert.equal(seenV6Header, `[::1]:${port6}`);
    } finally {
      await new Promise((r) => srv6.close(r));
    }

    const redacted = runtime.redactSecrets('<serial-number type="hw">SN123456</serial-number> uuid:roku:ecp:SN123456', []);
    assert.ok(!redacted.includes("SN123456"), redacted);
  });

  await test("r3: brsSandbox handles spaces in paths and awaits clean worker termination on completion & timeout", async () => {
    const spacedDir = path.join(tmpRoot, "dir with spaces (v0.1.0)");
    fs.mkdirSync(spacedDir, { recursive: true });
    fs.writeFileSync(path.join(spacedDir, "manifest"), "title=Spaced\nmajor_version=1\nminor_version=0\nbuild_version=1\n");
    const okFile = path.join(spacedDir, "ok.brs");
    fs.writeFileSync(okFile, 'sub Main()\n    print "HELLO_SPACED"\nend sub\n');
    const rOk = await runtime.runBrsIsolated([okFile], spacedDir, 5000);
    assert.equal(rOk.timedOut, false);
    assert.equal(rOk.error, undefined);
    assert.deepEqual(rOk.stdout, ["HELLO_SPACED"]);

    const loopFile = path.join(spacedDir, "loop.brs");
    fs.writeFileSync(loopFile, "sub Main()\n    while true\n    end while\nend sub\n");
    const rTimeout = await runtime.runBrsIsolated([loopFile], spacedDir, 350);
    assert.equal(rTimeout.timedOut, true);
    assert.match(rTimeout.error, /time limit/i);

    // Immediate deletion after await proves no lingering worker handles hold spacedDir open on Windows
    fs.rmSync(spacedDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(spacedDir), false);
  });
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function main() {
  console.log("RokuKit Runtime Test Suite\n");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-suite-"));

  try {
    // 1. BUILD TESTS
    await test("build: compiles & packs samples/hello-channel into clean Roku zip", async () => {
      const outZip = path.join(tmpRoot, "hello-built.zip");
      const res = await runCli(["build", SAMPLE_CHANNEL, "--out", outZip, "--json"]);
      assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, true);
      assert.ok(fs.existsSync(outZip));
      const unzipped = unzipSync(new Uint8Array(fs.readFileSync(outZip)));
      const names = Object.keys(unzipped);
      assert.ok(names.includes("manifest"), "zip must include manifest");
      assert.ok(names.includes("source/main.brs"), "zip must include transpiled source/main.brs");
      assert.ok(names.includes("source/ChannelLogic.brs"), "zip must include transpiled source/ChannelLogic.brs");
      assert.ok(names.includes("components/MainScene.xml"), "zip must include MainScene.xml");
      assert.ok(names.includes("components/MainScene.brs"), "zip must include transpiled MainScene.brs");
      assert.ok(!names.some((n) => n.startsWith("tests/")), "zip must exclude tests/");
      assert.ok(!names.includes("bsconfig.json"), "zip must exclude bsconfig.json");
    });

    await test("build: rejects BrighterScript compile error", async () => {
      const brokenDir = path.join(tmpRoot, "broken-compile");
      copyDir(SAMPLE_CHANNEL, brokenDir);
      fs.writeFileSync(path.join(brokenDir, "source", "bad.bs"), "sub Broken(\n    x = 1 +\nend sub\n");
      const outZip = path.join(tmpRoot, "broken.zip");
      const res = await runCli(["build", brokenDir, "--out", outZip, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, false);
      assert.ok(!fs.existsSync(outZip));
    });

    await test("build: rejects personal path leak and zip-slip entries", async () => {
      const leakDir = path.join(tmpRoot, "leak-build");
      copyDir(SAMPLE_CHANNEL, leakDir);
      fs.appendFileSync(path.join(leakDir, "source", "ChannelLogic.bs"), "\n' C:\\Users\\sampleuser\\secret\\notes.txt\n");
      const outZip = path.join(tmpRoot, "leak.zip");
      const res = await runCli(["build", leakDir, "--out", outZip, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, false);
      assert.match(json.error, /Privacy leak/i);
      assert.throws(() => runtime.validateZipEntryPath("../escape.txt"), /Zip-slip/i);
      assert.throws(() => runtime.validateZipEntryPath("/etc/passwd"), /absolute/i);
    });

    // 2. CERTIFICATION CHECK TESTS
    await test("check: samples/hello-channel passes all certification checks & bslint cleanly", async () => {
      const res = await runCli(["check", SAMPLE_CHANNEL, "--json"]);
      assert.equal(res.status, 0, `check failed: ${res.stdout} ${res.stderr}`);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, true);
      assert.equal(json.summary.errors, 0);
      assert.equal(json.summary.warnings, 0);
      assert.ok(json.summary.passed >= 15);
    });

    await test("check: flags broken manifest (missing keys + non-numeric version)", async () => {
      const badManifestDir = path.join(tmpRoot, "bad-manifest");
      copyDir(SAMPLE_CHANNEL, badManifestDir);
      fs.writeFileSync(path.join(badManifestDir, "manifest"), "title=Broken\nmajor_version=abc\n");
      const res = await runCli(["check", badManifestDir, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, false);
      assert.ok(json.checks.some((c) => c.id === "CERT-MANIFEST-KEYS" && c.status === "fail"));
      assert.ok(json.checks.some((c) => c.id === "CERT-MANIFEST-VERSION" && c.status === "fail"));
    });

    await test("check: flags wrong splash screen dimensions and oversized texture (>2048)", async () => {
      const badAssetsDir = path.join(tmpRoot, "bad-assets");
      copyDir(SAMPLE_CHANNEL, badAssetsDir);
      fs.writeFileSync(
        path.join(badAssetsDir, "images", "splash-screen_fhd.png"),
        runtime.generateSampleImagePng(640, 480, "WRONG", "DIMS")
      );
      fs.writeFileSync(
        path.join(badAssetsDir, "images", "huge-texture.png"),
        runtime.generateSampleImagePng(2100, 100, "BIG", "TEX")
      );
      const res = await runCli(["check", badAssetsDir, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.ok(json.checks.some((c) => c.id === "CERT-ASSET-SPLASH-FHD" && c.status === "fail"));
      assert.ok(json.checks.some((c) => c.id === "CERT-TEXTURE-CAP" && c.status === "fail"));
    });

    await test("check: flags missing deep-link support, deprecated API, and privacy leaks", async () => {
      const badCertDir = path.join(tmpRoot, "bad-cert");
      copyDir(SAMPLE_CHANNEL, badCertDir);
      const manifestPath = path.join(badCertDir, "manifest");
      fs.writeFileSync(
        manifestPath,
        fs.readFileSync(manifestPath, "utf8").replace("supports_input_launch=1", "supports_input_launch=0")
      );
      fs.writeFileSync(
        path.join(badCertDir, "source", "main.bs"),
        [
          "sub Main()",
          '    legacy = CreateObject("roPosterScreen")',
          '    dev_password = "HardcodedSecret99"',
          "    if legacy <> invalid",
          "        print legacy",
          "    end if",
          "end sub",
          "",
        ].join("\n")
      );
      fs.writeFileSync(path.join(badCertDir, "source", "ChannelLogic.bs"), "' minimal\n");
      const res = await runCli(["check", badCertDir, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.ok(json.checks.some((c) => c.id === "CERT-DEEPLINK-MANIFEST" && c.status === "fail"));
      assert.ok(json.checks.some((c) => c.id === "CERT-DEEPLINK-HANDLER" && c.status === "fail"));
      assert.ok(json.checks.some((c) => c.id === "CERT-DEPRECATED-API" && c.status === "fail"));
      assert.ok(json.checks.some((c) => c.id === "CERT-PRIVACY-LEAK" && c.status === "fail"));
    });

    await test("check & build: rejects symlink / junction escape inside project", async () => {
      const symDir = path.join(tmpRoot, "symlink-channel");
      copyDir(SAMPLE_CHANNEL, symDir);
      const outsideDir = path.join(tmpRoot, "outside-secret");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "outside.txt"), "external");
      const linkPath = path.join(symDir, "linked-outside");
      // On Windows, directory junctions do not require admin privileges
      fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

      const checkRes = await runCli(["check", symDir, "--json"]);
      assert.notEqual(checkRes.status, 0);
      const checkJson = JSON.parse(checkRes.stdout);
      assert.ok(checkJson.checks.some((c) => c.id === "CERT-SYMLINK" && c.status === "fail"));

      const buildRes = await runCli(["build", symDir, "--out", path.join(tmpRoot, "sym.zip"), "--json"]);
      assert.notEqual(buildRes.status, 0);
      const buildJson = JSON.parse(buildRes.stdout);
      assert.equal(buildJson.ok, false);
      assert.match(buildJson.error, /Symlink|junction/i);
    });

    // 3. BRIGHTSCRIPT UNIT TEST RUNNER
    await test("test: runs real BrightScript unit tests in brs interpreter", async () => {
      const res = await runCli(["test", SAMPLE_CHANNEL, "--json"]);
      assert.equal(res.status, 0, `test failed: ${res.stdout} ${res.stderr}`);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, true);
      assert.equal(json.summary.total, 4);
      assert.equal(json.summary.passed, 4);
      assert.equal(json.summary.failed, 0);
      assert.ok(json.summary.assertions >= 20);
    });

    await test("test: reports failing BrightScript assertions with non-zero exit code", async () => {
      const failTestDir = path.join(tmpRoot, "fail-tests");
      copyDir(SAMPLE_CHANNEL, failTestDir);
      fs.writeFileSync(
        path.join(failTestDir, "tests", "Failing.test.brs"),
        [
          "sub TestIntentionalFailure()",
          '    assertEqual(2 + 2, 5, "Math failure check")',
          "end sub",
          "",
        ].join("\n")
      );
      const res = await runCli(["test", failTestDir, "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, false);
      assert.equal(json.summary.failed, 1);
      assert.ok(json.tests.some((t) => t.name === "TestIntentionalFailure" && !t.passed));
    });

    // 4. SIMULATOR & D-PAD SCRIPTING
    await test("run: executes D-pad script via BrightScript logic & emits valid 1280x720 PNG frames", async () => {
      const scriptPath = path.join(tmpRoot, "dpad-script.json");
      const outDir = path.join(tmpRoot, "sim-out");
      const script = [
        { action: "screenshot", name: "01-home.png" },
        { action: "down" },
        { action: "assert-text", text: "SceneGraph Grid Tour" },
        { action: "select" },
        { action: "assert-text", text: "Details: SceneGraph Grid Tour" },
        { action: "select" },
        { action: "assert-text", text: "PLAYING" },
        { action: "options" },
        { action: "assert-text", text: "CHANNEL OPTIONS" },
        { action: "screenshot", name: "02-player-options.png" },
        { action: "back" },
        { action: "info" },
        { action: "assert-text", text: "CHANNEL INFO" },
        { action: "wait", ms: 25 },
        { action: "deeplink", contentId: "demo-003", mediaType: "episode" },
        { action: "assert-text", text: "Certification Readiness" },
        { action: "screenshot", name: "03-deeplink.png" },
      ];
      fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
      const res = await runCli(["run", SAMPLE_CHANNEL, "--script", scriptPath, "--out-dir", outDir, "--width", "1280", "--height", "720", "--json"]);
      assert.equal(res.status, 0, `sim run failed: ${res.stdout} ${res.stderr}`);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, true);
      assert.equal(json.screenshots.length, 3);
      for (const shot of json.screenshots) {
        const dims = runtime.readImageDimensions(shot);
        assert.ok(dims, `Expected readable PNG at ${shot}`);
        assert.equal(dims.format, "png");
        assert.equal(dims.width, 1280);
        assert.equal(dims.height, 720);
      }
    });

    await test("run: fails cleanly when assert-text does not match", async () => {
      const scriptPath = path.join(tmpRoot, "bad-assert.json");
      fs.writeFileSync(scriptPath, JSON.stringify([{ action: "assert-text", text: "NON_EXISTENT_BANNER_XYZ" }]));
      const res = await runCli(["run", SAMPLE_CHANNEL, "--script", scriptPath, "--out-dir", path.join(tmpRoot, "sim-fail"), "--json"]);
      assert.notEqual(res.status, 0);
      const json = JSON.parse(res.stdout);
      assert.equal(json.ok, false);
      assert.match(json.error, /assert-text failed/i);
    });

    // 5. PHYSICAL ROKU LAN BRIDGE (MOCK HTTP DIGEST + ECP + TELNET)
    const mockPassword = "MockDevPass_NeverLogMe!";
    const mock = await startMockRokuServers("rokudev", mockPassword);

    try {
      await test("device: blocks SSRF to cloud metadata & public internet hosts", async () => {
        for (const badHost of ["169.254.169.254", "8.8.8.8", "metadata.google.internal", "example.com"]) {
          const info = await runtime.getDeviceInfo(badHost, 8060);
          assert.equal(info.ok, false, `Should reject ${badHost}`);
          assert.match(info.error, /Refusing|blocked|non-LAN|external/i);
        }
      });

      await test("device: ECP info redacts serial numbers & device IDs", async () => {
        const res = await runCli(["device", "info", "--host", "127.0.0.1", "--port", String(mock.httpPort), "--json"]);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(!res.stdout.includes("SENSITIVE_SERIAL_998877"), "serial number must never appear in output");
        assert.ok(!res.stdout.includes("SENSITIVE_DEV_ID_112233"), "device-id must never appear in output");
        const json = JSON.parse(res.stdout);
        assert.equal(json.ok, true);
        for (const secret of ["PRIVATE_FRIENDLY_NAME_XYZ", "Kid", "PRIVATE_UDN", "de:ad:be:ef"]) {
          assert.ok(!res.stdout.includes(secret), `${secret} must never appear in output`);
        }
        assert.equal(json.friendlyName, "Roku Streaming Stick 4K");
        assert.equal(json.developerEnabled, true);
      });

      await test("device: the owner's name comes only when a local screen asks for it, and never over MCP", async () => {
        const port = String(mock.httpPort);
        const own = JSON.parse((await runCli(["device", "info", "--local-names", "--host", "127.0.0.1", "--port", port, "--json"])).stdout);
        assert.equal(own.deviceName, "Kid's Room & Den", "as the owner wrote it, not as XML does");
        assert.equal(own.friendlyName, "Roku Streaming Stick 4K");
        for (const secret of ["SENSITIVE_SERIAL", "SENSITIVE_DEV_ID", "PRIVATE_UDN", "de:ad:be:ef"]) assert.ok(!JSON.stringify(own).includes(secret), secret);

        const found = [{ ip: "127.0.0.1", port: mock.httpPort, location: "", server: "Roku" }, { ip: "127.0.0.1", port: 1, location: "", server: "Roku" }];
        const [card, silent] = await runtime.describeDevices(found, { localNames: true });
        assert.deepEqual([card.deviceName, card.modelNumber, card.softwareVersion, card.developerEnabled], ["Kid's Room & Den", "3820X", "14.0.4.12221", true]);
        assert.deepEqual(silent, found[1], "a device that does not answer stays in the list");
        assert.ok(!("deviceName" in (await runtime.describeDevices(found.slice(0, 1)))[0]), "no name unless asked");

        const mcp = await runMcpSession([
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "device_info", arguments: { host: "127.0.0.1", port: mock.httpPort, localNames: true } } },
        ]);
        assert.match(mcp.stdout, /Roku Streaming Stick 4K/);
        assert.ok(!/Kid|Room|PRIVATE_/.test(mcp.stdout), "not even when a client asks");
      });

      await test("device: a refused install says why, and an unreachable log is no empty log", async () => {
        const answers = { "/plugin_install": "<font color=\"red\">Install Failure: Compilation Failed.</font>" };
        const server = http.createServer((req, res) => {
          req.resume();
          req.on("end", () => {
            res.writeHead(req.url.startsWith("/keypress") ? 403 : 200);
            res.end(answers[req.url] ?? "");
          });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        try {
          const port = server.address().port;
          const zipPath = path.join(tmpRoot, "hello-built.zip");
          const failed = await runtime.installChannelOnDevice({ host: "127.0.0.1", port, zipPath, password: "x-test" });
          assert.deepEqual([failed.ok, failed.error], [false, "Install Failure: Compilation Failed."]);
          answers["/plugin_install"] = "Application Received: Identical to previous version -- not replacing.";
          const same = await runtime.installChannelOnDevice({ host: "127.0.0.1", port, zipPath, password: "x-test" });
          assert.equal(same.ok, true);
          assert.match(same.message, /identical/);
          const key = await runtime.sendDeviceKeypress("127.0.0.1", "Home", port);
          assert.equal(key.ok, false);
          assert.match(key.error, /Control by mobile apps/);
        } finally {
          server.close();
        }
        // A LAN address that nobody has: no answer at all, for longer than the log was to run.
        const quiet = await runtime.readDeviceTelnetLogs({ host: "10.255.255.1", port: 8085, durationMs: 200, connectTimeoutMs: 700 });
        assert.equal(quiet.ok, false, "it was never connected");
      });

      await test("device: ECP keypress & deep-link launch succeed", async () => {
        const kp = await runCli(["device", "keypress", "--host", "127.0.0.1", "--port", String(mock.httpPort), "--key", "ok", "--json"]);
        assert.equal(kp.status, 0);
        const launch = await runCli([
          "device",
          "launch",
          "--host",
          "127.0.0.1",
          "--port",
          String(mock.httpPort),
          "--app",
          "dev",
          "--content-id",
          "demo-001",
          "--media-type",
          "movie",
          "--json",
        ]);
        assert.equal(launch.status, 0);
        assert.deepEqual(mock.received.keypresses, ["Select"]);
        assert.equal(mock.received.launches[0], "/launch/dev?contentId=demo-001&mediaType=movie");
      });

      await test("device: HTTP Digest Auth sideload install, screenshot, and hardware .pkg signing work & never leak password", async () => {
        const zipPath = path.join(tmpRoot, "hello-built.zip");
        const inst = await runCli(
          ["device", "install", "--host", "127.0.0.1", "--port", String(mock.httpPort), "--zip", zipPath, "--json"],
          { ROKUKIT_DEV_PASSWORD: mockPassword }
        );
        assert.equal(inst.status, 0, `install failed: ${inst.stdout} ${inst.stderr}`);
        assert.ok(!inst.stdout.includes(mockPassword), "password must never appear in stdout");
        assert.ok(!inst.stderr.includes(mockPassword), "password must never appear in stderr");
        assert.ok(mock.received.installedBytes > 1000);

        const shotOut = path.join(tmpRoot, "device-cap.png");
        const shot = await runCli(
          ["device", "screenshot", "--host", "127.0.0.1", "--port", String(mock.httpPort), "--out", shotOut, "--json"],
          { ROKUKIT_DEV_PASSWORD: mockPassword }
        );
        assert.equal(shot.status, 0, shot.stdout);
        const dims = runtime.readImageDimensions(shotOut);
        assert.ok(dims && dims.width === 320 && dims.height === 180);

        const pkgOut = path.join(tmpRoot, "signed.pkg");
        const pkg = await runCli(
          [
            "device",
            "package",
            "--host",
            "127.0.0.1",
            "--port",
            String(mock.httpPort),
            "--app-name",
            "RokuKitDemo",
            "--out",
            pkgOut,
            "--json",
          ],
          { ROKUKIT_DEV_PASSWORD: mockPassword, ROKUKIT_SIGNING_PASSWORD: "MockSignPass_NeverLog" }
        );
        assert.equal(pkg.status, 0, pkg.stdout);
        assert.equal(mock.received.packagedAppName, "RokuKitDemo");
        assert.equal(fs.readFileSync(pkgOut, "utf8"), "ROKUPKG_MOCK_SIGNED_PAYLOAD_v1");
      });

      await test("device: Telnet :8085 bounded log capture redacts serial numbers & exits cleanly", async () => {
        const res = await runCli([
          "device",
          "logs",
          "--host",
          "127.0.0.1",
          "--port",
          String(mock.telnetPort),
          "--duration",
          "1000",
          "--max-lines",
          "50",
          "--json",
        ]);
        assert.equal(res.status, 0, res.stderr);
        const json = JSON.parse(res.stdout);
        assert.equal(json.ok, true);
        assert.ok(json.lines.length >= 3);
        const joined = json.lines.join("\n");
        assert.ok(!joined.includes("SECRET_TELNET_SERIAL"), "telnet serial tag should be redacted");
        assert.ok(joined.includes("[REDACTED]"));
      });

      // 6. MCP STDIO JSON-RPC 2.0 ROUND-TRIP
      await test("mcp: full stdio JSON-RPC 2.0 round-trip with zero stray stdout bytes and clean EOF exit", async () => {
        const mcpOutDir = path.join(tmpRoot, "mcp-sim");
        const mcpZip = path.join(tmpRoot, "mcp-built.zip");
        const mcpRoots = { ROKUKIT_MCP_ROOTS: [REPO_ROOT, tmpRoot].join(path.delimiter) };
        const { code, stdout } = await runMcpSession([
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "ping" },
          { jsonrpc: "2.0", id: 3, method: "tools/list" },
          { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cert_check", arguments: { projectDir: SAMPLE_CHANNEL } } },
          { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "run_tests", arguments: { projectDir: SAMPLE_CHANNEL } } },
          { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "build_channel", arguments: { projectDir: SAMPLE_CHANNEL, outZip: mcpZip } } },
          {
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: {
              name: "run_channel_script",
              arguments: {
                projectDir: SAMPLE_CHANNEL,
                outDir: mcpOutDir,
                steps: [{ action: "down" }, { action: "screenshot", name: "mcp-frame.png" }],
              },
            },
          },
          {
            jsonrpc: "2.0",
            id: 8,
            method: "tools/call",
            params: { name: "device_info", arguments: { host: "127.0.0.1", port: mock.httpPort } },
          },
          {
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: { name: "device_info", arguments: { host: "169.254.169.254", port: 80 } },
          },
        ], mcpRoots);

        assert.equal(code, 0, "MCP server must exit 0 cleanly on stdin EOF");
        const lines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        assert.equal(lines.length, 9, `Expected exactly 9 JSON-RPC response lines, got ${lines.length}`);

        const responses = new Map();
        for (const line of lines) {
          const parsed = JSON.parse(line);
          assert.equal(parsed.jsonrpc, "2.0");
          responses.set(parsed.id, parsed);
        }

        assert.equal(responses.get(1).result.serverInfo.name, "rokukit");
        const toolNames = responses.get(3).result.tools.map((t) => t.name);
        for (const expectedTool of [
          "build_channel",
          "cert_check",
          "run_tests",
          "run_channel_script",
          "device_info",
          "device_install",
          "device_keypress",
          "device_logs",
        ]) {
          assert.ok(toolNames.includes(expectedTool), `Missing MCP tool ${expectedTool}`);
        }

        assert.equal(responses.get(4).result.isError, false);
        assert.equal(responses.get(5).result.isError, false);
        assert.equal(responses.get(6).result.isError, false);
        assert.ok(fs.existsSync(mcpZip));
        assert.equal(responses.get(7).result.isError, false);
        assert.ok(fs.existsSync(path.join(mcpOutDir, "mcp-frame.png")));
        assert.equal(responses.get(8).result.isError, false);
        assert.equal(responses.get(9).result.isError, true);
      });

      await redTeamRound2Tests({ tmpRoot, mock, mockPassword });
      await redTeamRound3Tests({ tmpRoot });
    } finally {
      await mock.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed}/${passed + failed} tests passed`);
  if (failed > 0) {
    for (const f of failures) {
      console.error(`\n--- FAILURE: ${f.name} ---\n${f.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
