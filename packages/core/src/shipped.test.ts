import { describe, expect, test } from "bun:test";
import {
  formatOrigin,
  parseOrigin,
  recoverOrigin,
  shippedWorkflow,
} from "./shipped";
import LEDGER from "./shipped-history.json";
import { DOCKET_VERSION } from "./version";
import {
  DOCKET_WORKFLOWS,
  renderWorkflow,
  validateWorkflowSemantics,
} from "./workflows";

// Editing a DOCKET_WORKFLOWS body in place rewrites the
// 3-way-merge base under every copy vendored at the current version, so
// `docket upgrade` reports up-to-date while propagating nothing. The ledger
// head pins the last-synced texts; these tests fail until `bun run
// sync-shipped` has propagated the edit and refreshed the head. Procedure:
// docket/reference/releasing.md.
describe("shipped-history ledger", () => {
  test("head is the current version — after bumping DOCKET_VERSION, run `bun run sync-shipped`", () => {
    expect(LEDGER[0]?.version).toBe(DOCKET_VERSION);
  });

  test("head mirrors the live bodies — after editing a template, run `bun run sync-shipped`", () => {
    const liveBodies = Object.fromEntries(
      DOCKET_WORKFLOWS.map((w) => [w.slug, w.body]),
    );
    const head = LEDGER[0];
    const headBodies = Object.fromEntries(
      Object.entries(head?.bodies ?? {}).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      ),
    );
    expect(headBodies).toEqual(liveBodies);
  });

  test("head workflows satisfy the canonical engine semantic contract", () => {
    const head = LEDGER[0];
    const bodies = Object.entries(head?.bodies ?? {})
      .filter((pair): pair is [string, string] => typeof pair[1] === "string")
      .map(([slug, body]) => ({ slug, body }));
    expect(validateWorkflowSemantics(bodies)).toEqual([]);
  });

  test("published 0.1.1 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.1.1");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("34dbc2506d9757133ac70e4fa16e284c91f0d4a8c8b358dc70cfca78d7ef1f78");
  });

  test("published 0.2.1 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.2.1");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("8f664f462294cd8625a860235e03d319fff8e71eff4c10718356e66ba2d21f07");
  });

  test("published 0.5.0 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.5.0");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("e535f4cf5b10c6300394070f8c16231081be2c0bcfd1436a3196e45e8072f230");
  });

  test("published 0.6.0 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.6.0");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("06cc67f9b3bdc0b0637fd8bf2bc61969ca61584386fdaa1ee2f91a62260df546");
  });

  test("published 0.6.1 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.6.1");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("25323a6a5c2fc0b21c33037cdff0023795c11ef256a81698abfa8b9e3e1c76bd");
  });

  test("assigned 0.6.2 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.6.2");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("372aa2dbdfcdbba916cecd4391136866a056a66e0a7e26c2ac47d9a3d7c463db");
  });

  test("versions are unique", () => {
    const versions = LEDGER.map((h) => h.version);
    expect(new Set(versions).size).toBe(versions.length);
  });

  test("published 0.6.3 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.6.3");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("be9e10b3b7f862f977985bf46de26e135cc0b16937e659f2b0c7da7da01f1ed5");
  });

  test("published 0.6.4 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.6.4");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("cbd38c28cc0d1872957c83d4cd814404055c72cb15f8f994fb1dc8e90c04c64a");
  });

  test("published 0.3.0 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.3.0");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("46c2c2a25b615280e7aefc39c15aea004fd849afe2a8f8d20b8fe63841d57621");
  });

  test("published 0.3.1 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.3.1");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("46c2c2a25b615280e7aefc39c15aea004fd849afe2a8f8d20b8fe63841d57621");
  });

  test("partially published 0.4.0 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.4.0");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("e535f4cf5b10c6300394070f8c16231081be2c0bcfd1436a3196e45e8072f230");
  });

  test("published 0.4.1 bodies remain the exact upgrade merge base", () => {
    const released = LEDGER.find((entry) => entry.version === "0.4.1");
    expect(released).toBeDefined();
    expect(
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(released?.bodies))
        .digest("hex"),
    ).toBe("e535f4cf5b10c6300394070f8c16231081be2c0bcfd1436a3196e45e8072f230");
  });
});

describe("origin format", () => {
  test("round-trips slug@version", () => {
    const origin = { slug: "docket-close", version: "0.0.1" };
    expect(parseOrigin(formatOrigin(origin))).toEqual(origin);
  });

  test("rejects malformed values", () => {
    expect(parseOrigin("docket-close")).toBeUndefined();
    expect(parseOrigin("docket-close@")).toBeUndefined();
    expect(parseOrigin("@0.0.1")).toBeUndefined();
    expect(parseOrigin("Docket-Close@0.0.1")).toBeUndefined();
  });
});

describe("shippedWorkflow", () => {
  test("current version resolves every workflow to its live body", () => {
    for (const w of DOCKET_WORKFLOWS) {
      expect(shippedWorkflow(w.slug, DOCKET_VERSION)).toBe(w.body);
    }
  });

  test("unknown slug or version → undefined", () => {
    expect(shippedWorkflow("docket-task", "99.0.0")).toBeUndefined();
    expect(shippedWorkflow("nope", DOCKET_VERSION)).toBeUndefined();
  });
});

describe("recoverOrigin", () => {
  test("recovers slug and version from an unmodified scaffolded file", () => {
    for (const w of DOCKET_WORKFLOWS) {
      const scaffolded = renderWorkflow(w, "2026-07-21T00:00:00Z");
      expect(recoverOrigin(scaffolded)).toEqual({
        slug: w.slug,
        version: DOCKET_VERSION,
      });
    }
  });

  test("frontmatter differences (timestamp, extra fields) don't block recovery", () => {
    const w = DOCKET_WORKFLOWS[0];
    if (!w) throw new Error("no workflows");
    const source = `---\ntype: Workflow\ntitle: Renamed\ntimestamp: 2020-01-01T00:00:00Z\n---\n\n${w.body}\n`;
    expect(recoverOrigin(source)?.slug).toBe(w.slug);
  });

  test("a modified body is unrecoverable", () => {
    const w = DOCKET_WORKFLOWS[0];
    if (!w) throw new Error("no workflows");
    const modified = renderWorkflow(w, "2026-07-21T00:00:00Z").replace(
      w.body.slice(0, 20),
      "Customized opening. ",
    );
    expect(recoverOrigin(modified)).toBeUndefined();
  });
});
