#!/usr/bin/env bun

import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { DOCKET_VERSION, findRepoRoot } from "@gitdocket/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDocketServer } from "./server";
import { loadTarget } from "./target";

if (process.argv.length === 3 && process.argv[2] === "--version") {
  console.log(DOCKET_VERSION);
  process.exit(0);
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--repo")) {
  console.error(
    "docket-mcp: use --repo <checkout> for a deliberate server pin, or no arguments for client-root routing with launch fallback",
  );
  process.exit(1);
}
const pin = args[1];
let root: string | undefined;
if (pin === undefined) {
  root = await findRepoRoot(process.cwd());
} else {
  try {
    if (!pin.length || pin.includes("\0")) throw new Error("invalid path");
    const path = await realpath(resolve(pin));
    if (!(await lstat(path)).isDirectory()) throw new Error("not a directory");
    const checkout = await findRepoRoot(path);
    if (!checkout) throw new Error("missing configuration");
    root = (await loadTarget(checkout)).root;
  } catch {
    console.error(
      "docket-mcp: --repo must identify an existing directory with a valid Docket checkout and contained bundle.",
    );
    process.exit(1);
  }
}

const server = createDocketServer(undefined, undefined, root, undefined, {
  local: true,
  pin: pin === undefined ? undefined : root,
});
let closing: Promise<void> | undefined;
const close = () => {
  closing ??= server.close();
  void closing.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
};
process.stdin.once("end", close);
process.once("SIGINT", close);
process.once("SIGTERM", close);
await server.connect(new StdioServerTransport());
