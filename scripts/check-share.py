#!/usr/bin/env python3
"""Exercise Meter, ssmcpd and ssmcp against the Worker peer module over loopback
TLS. Node and SQLite emulate only the Worker runtime. No deployed services,
existing accounts, user credentials or network devices are accessed.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
from types import SimpleNamespace

worker = Path(__file__).resolve().parents[1]
listener = r"""
import { createServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Federation } from "./src/federation.js";

const db = new DatabaseSync(":memory:");
const sql = { exec(q,...args) {
  const rows = db.prepare(q).all(...args);
  return { toArray: () => rows, one: () => rows[0] };
}};
const env = process.env;
const origin = "https://" + env.SSMCP_SHARE_AUTHORITY;
const peer = new Federation(sql, env);
const server = createServer({ key: readFileSync(env.KEY_FILE), cert: readFileSync(env.CERT_FILE) },
  async (req,res) => {
    const response = await peer.incoming(new Request(origin + req.url, {
      method: req.method, body: req, duplex: "half", headers: req.headers,
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
server.listen(Number(new URL(origin).port), "127.0.0.1", () => console.log("ready"));
for await (const line of createInterface({ input: process.stdin })) {
  console.log(JSON.stringify(await peer.shell(line, origin)));
}
server.close();
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssmcp-root", type=Path, default=worker.parent / "ssmcp")
    parser.add_argument("--bin-dir", type=Path, required=True)
    parser.add_argument("--meter", type=Path, required=True)
    args = parser.parse_args()
    test = SimpleNamespace(**runpy.run_path(str(args.ssmcp_root / "tests/share-e2e.py")))
    fx = test.fx
    binaries = {name: fx.binary(args.bin_dir / name, name) for name in ("ssmcp", "ssmcpd")}
    binaries["meter"] = fx.binary(args.meter, "meter")
    with tempfile.TemporaryDirectory(prefix="worker-share-") as temp, contextlib.ExitStack() as stack:
        root = Path(temp)
        processes = stack.enter_context(contextlib.closing(fx.Processes(root)))
        site = fx.Site("source", root / "source", processes, binaries)
        target = "localhost:" + str(fx.ports(1)[0])
        key, cert = root / "worker.key", root / "worker.pem"
        fx.run_checked(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
                        "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", key, "-out", cert])
        pair = os.urandom(32).hex()
        site.environment.update(METER_SHARE_PEERS=json.dumps({target: "TEST_PAIR"}),
                                METER_SHARE_CA=str(cert), TEST_PAIR=pair)
        test.restart(site, binaries, "worker")
        env = fx.isolated_environment(root / "node")
        env.update(SSMCP_SHARE_AUTHORITY=target, SSMCP_USER="visitor", GITHUB_OWNER_ID="202",
                   SSMCP_SHARE_PEERS=json.dumps({test.authority(site): "TEST_PAIR"}),
                   TEST_PAIR=pair, NODE_EXTRA_CA_CERTS=str(site.cert), KEY_FILE=str(key), CERT_FILE=str(cert))
        child = stack.enter_context(subprocess.Popen([shutil.which("node"), "--input-type=module", "-e", listener],
                                    env=env, cwd=worker, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True))
        stack.callback(child.terminate)
        fx.require(child.stdout.readline().strip() == "ready", "Worker endpoint did not start")

        def run(command):
            print(command, file=child.stdin, flush=True)
            return json.loads(child.stdout.readline())

        owner = stack.enter_context(contextlib.closing(fx.Mcp(site, fx.OWNER)))
        site.start_publishers(owner)
        test.approved(owner, "user", visible=True)
        user = "visitor@" + target
        share = test.approved(owner, "share", path=test.FILE, user=user, permissions="r--", expires_in=3600)
        path = share["path"]
        fx.require(run("read " + path)["structuredContent"]["text"] == fx.REPORT, "wrong bytes")
        listing = run("ls /_shared/" + test.authority(site))["structuredContent"]["entries"]
        fx.require(len(listing) == 1 and listing[0]["source"] == path, "wrong inbound share list")
        fx.require(run("read " + listing[0]["path"])["structuredContent"]["text"] == fx.REPORT, "wrong alias")
        test.approved(owner, "access", kind="revoke", path=test.FILE, user=user)
        fx.denied(run("read " + path), "revoked Worker share")
        test.approved(owner, "share", path=test.FILE, user=user, permissions="rw-", expires_in=3600)
        replace = "write " + json.dumps({"path": path, "text": "updated by Worker"})
        fx.require(run(replace)["structuredContent"]["status"] == "written", "write failed")
        fx.require(owner.read(test.FILE) == "updated by Worker", "write did not reach real publisher")
        test.approved(owner, "access", kind="revoke", path=test.FILE, user=user)
        fx.denied(run(replace), "revoked Worker write")

        # The fixture process exposes /tool as a single file. Replace only the
        # synthetic file with an input-free executable before owner approval.
        local = "/_users/me/light/tool"
        binary = site.root / "test-echo"
        binary.write_bytes(Path("/bin/echo").read_bytes())
        binary.chmod(0o500)
        binary.replace(site.root / "fixture-cli")
        program = test.approved(owner, "share", path=local, user=user, permissions="--x", expires_in=600)
        execute = "exec " + program["path"] + " {}"
        result = run(execute)["structuredContent"]
        fx.require(result["exitCode"] == 0 and result["stdout"] == "\n", "approved program failed")
        test.approved(owner, "access", kind="revoke", path=local, user=user)
        fx.denied(run(execute), "revoked program")
        print("PASS signed Worker account, Meter confirmation, named and mounted reads, write, fixed exec, revocation")


if __name__ == "__main__":
    main()
