// End-to-end over a linked in-memory transport pair: a real MCP client
// calling the real server, only the filesystem faked.

import { afterEach, describe, expect, test } from "bun:test";
import {
  InMemoryFileStore,
  MARKDOWN_AUTHORING_RULE,
  parseConfig,
  READY_QUEUE_DESCRIPTION,
} from "@gitdocket/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDocketServer } from "./server";

const config = parseConfig();

const task = (id: string, status: string, deps = "") =>
  `---\ntype: Task\ntitle: t${id}\nid: ${id}\nstatus: ${status}\n${
    deps ? `depends_on: [${deps}]\n` : ""
  }timestamp: 2026-07-21T00:00:00Z\n---\n\n# Context\n\nidempotency keys\n`;

const seed = () =>
  new InMemoryFileStore(
    new Map([
      ["work/tasks/DKT-1-a.md", task("DKT-1", "done")],
      ["work/tasks/DKT-2-b.md", task("DKT-2", "todo", "DKT-1")],
      ["work/tasks/DKT-3-c.md", task("DKT-3", "todo", "DKT-2")],
    ]),
  );

const connections: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(
    connections.splice(0).map((connection) => connection.close()),
  );
});

async function connect(store = seed(), projectConfig = config) {
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createDocketServer(store, projectConfig);
  connections.push({
    close: async () => {
      await client.close();
      await server.close();
    },
  });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, store, server };
}

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) => {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])
    .map((c) => c.text)
    .join("");
  const isError = result.isError === true;
  // Existing assertions inspect error messages; structured errors remain text content.
  return { isError, data: isError ? text : JSON.parse(text) };
};

describe("tool surface", () => {
  test("the SDK input limit returns an unchanged validation receipt before document creation", async () => {
    const { client, store } = await connect();
    const path = "reference/tags.md";
    const result = await call(client, "document_create", {
      path,
      type: "Reference",
      title: "Tags",
      body: "Sample.",
      tags: Array(10_000).fill("example"),
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.data)).toMatchObject({
      error: { code: "invalid-arguments" },
      mutation: "unchanged",
    });
    expect(store.files.has(path)).toBe(false);
  });

  test("MCP-only agents receive the writing rule and source-level lint warnings", async () => {
    const { client, store } = await connect();
    expect(client.getInstructions()).toContain(MARKDOWN_AUTHORING_RULE);
    expect(client.getInstructions()).toContain("docket/target");
    const description =
      "A long description that must never be folded at a column limit. "
        .repeat(6)
        .trim();
    const created = await call(client, "task_create", {
      title: "Long prose",
      description,
    });
    expect(created.isError).toBe(false);
    expect(await store.read(created.data.path)).toContain(
      `description: ${description}\n`,
    );
    await store.write(
      "reference/wrapped.md",
      "---\ntype: Reference\n---\n\nA wrapped\nparagraph.\n",
    );
    expect((await call(client, "lint")).data).toContainEqual(
      expect.objectContaining({
        path: "reference/wrapped.md",
        line: 6,
        severity: "warning",
      }),
    );
  });

  test("reads and writes are cleanly separated by readOnlyHint", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const hint = Object.fromEntries(
      tools.map((t) => [t.name, t.annotations?.readOnlyHint]),
    );
    expect(hint).toEqual({
      workflow_extensions: true,
      overview: true,
      ready: true,
      task_list: true,
      task_get: true,
      task_progress: true,
      lint: true,
      search: true,
      source_page: true,
      project_guidance: true,
      document_read: true,
      document_create: false,
      document_move_plan: true,
      document_move_apply: false,
      document_move_recover: false,
      reconcile_plan: true,
      reconcile_source: true,
      reconcile_apply: false,
      reconcile_recover: false,
      document_edit: false,
      index: false,
      task_create: false,
      decision_create: false,
      set_status: false,
      append_log: false,
    });
    for (const tool of tools)
      expect(tool.annotations?.openWorldHint).toBe(false);
    expect(tools.find((tool) => tool.name === "ready")?.description).toBe(
      READY_QUEUE_DESCRIPTION,
    );
  });
});

describe("read tools", () => {
  test("explicit open epic inventory includes idle, blocked and childless epics and preserves legacy history", async () => {
    const store = seed();
    for (const [id, status] of [
      ["DKT-10", "todo"],
      ["DKT-11", "blocked"],
      ["DKT-12", "in-progress"],
      ["DKT-13", "done"],
      ["DKT-14", "closed"],
    ]) {
      await store.write(
        `work/epics/${id}.md`,
        task(id as string, status as string).replace(
          "type: Task",
          "type: Epic",
        ),
      );
    }
    const before = new Map(store.files);
    const { client } = await connect(store);
    const open = (await call(client, "task_list", { type: "Epic", open: true }))
      .data;
    expect(open.map((item: { id: string }) => item.id)).toEqual([
      "DKT-10",
      "DKT-11",
      "DKT-12",
    ]);
    expect(
      (await call(client, "task_list", { type: "Epic" })).data,
    ).toHaveLength(5);
    expect(
      (
        await call(client, "task_list", {
          type: "Epic",
          status: "closed",
          open: true,
        })
      ).data.map((item: { id: string }) => item.id),
    ).toEqual(["DKT-14"]);
    const paged = [];
    for (let offset = 0; ; offset += 2) {
      const page = (
        await call(client, "task_list", {
          type: "Epic",
          open: true,
          limit: 2,
          offset,
        })
      ).data;
      paged.push(...page);
      if (page.length < 2) break;
    }
    expect(paged).toEqual(open);
    expect(store.files).toEqual(before);
  });
  test("project guidance reads are live, bounded and never fetch irrelevant procedure bodies", async () => {
    const { client, store } = await connect();
    const initial = new Map(store.files);
    expect((await call(client, "project_guidance")).data.status).toBe("absent");
    expect(store.files).toEqual(initial);
    const source =
      "---\ntype: Reference\n---\nWhen deploying: [procedure](/playbooks/deploy.md).\n" +
      "A long standard. ".repeat(3000);
    store.files.set("reference/project-guidance.md", source);
    store.files.set("playbooks/deploy.md", "Do not eagerly load this");
    const reads: string[] = [];
    const read = store.read.bind(store);
    store.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    const guidance = (await call(client, "project_guidance")).data;
    expect(reads).toEqual(["reference/project-guidance.md"]);
    expect(guidance.source.text.length).toBeLessThanOrEqual(16384);
    expect(guidance.source.nextCursor).toBeDefined();
    expect(
      (
        await call(client, "source_page", {
          path: guidance.path,
          cursor: guidance.source.nextCursor,
        })
      ).isError,
    ).toBe(false);
    store.files.set(
      guidance.path,
      "---\ntype: Reference\n---\nRevised instruction",
    );
    expect((await call(client, "project_guidance")).data.source.text).toContain(
      "Revised instruction",
    );
    store.files.delete(guidance.path);
    expect((await call(client, "project_guidance")).data.status).toBe("absent");
  });
  test("bounded retrieval preserves defaults, complete source and changed-cursor errors", async () => {
    const { client, store } = await connect();
    const all = (await call(client, "task_list")).data;
    expect(all).toHaveLength(3);
    expect(
      (await call(client, "task_list", { limit: 1, offset: 1 })).data,
    ).toEqual(all.slice(1, 2));
    const source = "2026-09-11 DKT-123 complete history 😀\n".repeat(50);
    await store.write("log.md", source);
    let cursor: unknown;
    let assembled = "";
    do {
      const result = await call(client, "source_page", {
        path: "log.md",
        maxChars: 100,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).toBe(false);
      assembled += result.data.text;
      cursor = result.data.nextCursor;
    } while (cursor);
    expect(assembled).toBe(source);
    const first = (
      await call(client, "source_page", { path: "log.md", maxChars: 100 })
    ).data;
    await store.write("log.md", `${source}new`);
    expect(
      (
        await call(client, "source_page", {
          path: "log.md",
          cursor: first.nextCursor,
        })
      ).isError,
    ).toBe(true);
    expect(
      (await call(client, "source_page", { path: "../docket.yaml" })).isError,
    ).toBe(true);
  });
  test("overview returns the bounded shared selection without writes", async () => {
    const { client, store } = await connect();
    const before = new Map(store.files);
    const { data } = await call(client, "overview");
    expect(data.upNext.id).toBe("DKT-2");
    expect(data.format).toBe("agent-overview/v1");
    expect(data).not.toHaveProperty("execution");
    expect(data.context).toBeNull();
    expect((await call(client, "overview", { view: "brief" })).data).toEqual(
      data,
    );
    const full = (await call(client, "overview", { view: "full" })).data;
    expect(full).toHaveProperty("execution");
    expect(full).not.toHaveProperty("format");
    expect((await call(client, "overview", { view: "invalid" })).isError).toBe(
      true,
    );
    expect(store.files).toEqual(before);

    const { tools } = await client.listTools();
    const overview = tools.find((tool) => tool.name === "overview");
    expect(overview?.description).toContain("Read-only orientation");
  });

  test("ready derives from depends_on", async () => {
    const { client } = await connect();
    const { data } = await call(client, "ready");
    expect(data.map((w: { id: string }) => w.id)).toEqual(["DKT-2"]);
  });

  test("task_list filters by status", async () => {
    const { client } = await connect();
    const { data } = await call(client, "task_list", { status: "todo" });
    expect(data).toHaveLength(2);
  });

  test("task_get returns frontmatter and source; unknown id is an error", async () => {
    const { client } = await connect();
    const { data } = await call(client, "task_get", { id: "DKT-1" });
    expect(data.path).toBe("work/tasks/DKT-1-a.md");
    expect(data.frontmatter.status).toBe("done");
    expect(data.source).toContain("# Context");

    const missing = await call(client, "task_get", { id: "DKT-99" });
    expect(missing.isError).toBe(true);
  });

  test("lint reports diagnostics on a broken file, none on a clean bundle", async () => {
    const { client } = await connect();
    expect((await call(client, "lint")).data).toEqual([]);

    const store = seed();
    store.files.set("work/tasks/bad.md", "no frontmatter at all\n");
    const broken = await connect(store);
    const { data } = await call(broken.client, "lint");
    expect(data).toHaveLength(1);
    expect(data[0].severity).toBe("error");
  });

  test("search finds body text and tags hits with ids", async () => {
    const { client } = await connect();
    const { data } = await call(client, "search", { query: "Idempotency" });
    expect(data.length).toBeGreaterThan(0);
    expect(data[0].id).toBe("DKT-1");
  });
});

describe("write tools", () => {
  test("explicit compact writes preserve full defaults and return reusable versions and typed errors", async () => {
    const { client } = await connect();
    const body = "Private authored paragraph. ".repeat(450);
    const made = await call(client, "document_create", {
      path: "reference/compact.md",
      type: "Reference",
      title: "Compact",
      body,
      response: "compact",
    });
    expect(made.data).toMatchObject({
      schema: "docket-receipt/v1",
      operation: "document_create",
      changed: true,
    });
    expect(made.data.version).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(made.data)).not.toContain(body);
    expect(Buffer.byteLength(JSON.stringify(made.data, null, 2))).toBeLessThan(
      1000,
    );
    const saved = await call(client, "document_edit", {
      path: made.data.path,
      expectedVersion: made.data.version,
      patch: { body: `${body} Changed.` },
      response: "compact",
    });
    if (saved.isError) throw new Error(saved.data);
    expect(saved.data).toMatchObject({ mutation: "applied", changed: true });
    const noop = await call(client, "document_edit", {
      path: made.data.path,
      expectedVersion: saved.data.version,
      patch: { body: `${body} Changed.` },
      response: "compact",
    });
    expect(noop.data).toMatchObject({
      mutation: "unchanged",
      changed: false,
      paths: [],
      version: saved.data.version,
    });
    const stale = await call(client, "document_edit", {
      path: made.data.path,
      expectedVersion: made.data.version,
      patch: { body: "stale" },
      response: "compact",
    });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.data)).toMatchObject({
      error: { code: "conflict" },
      mutation: "unchanged",
    });
    const full = await call(client, "document_edit", {
      path: made.data.path,
      expectedVersion: saved.data.version,
      patch: { body: `${body} Changed.` },
    });
    expect(full.data.document.body).toBe(`${body} Changed.`);
    const work = await call(client, "task_create", {
      title: "Compact work",
      response: "compact",
    });
    expect(work.data.version).toMatch(/^[a-f0-9]{64}$/);
    const status = await call(client, "set_status", {
      id: work.data.id,
      to: "in-progress",
      response: "compact",
    });
    expect(status.data).toMatchObject({
      operation: "set_status",
      from: "todo",
      to: "in-progress",
      version: expect.any(String),
    });
    expect(
      (
        await call(client, "append_log", {
          id: work.data.id,
          entry: "Private log entry",
          response: "compact",
        })
      ).data,
    ).toMatchObject({ operation: "append_log", version: expect.any(String) });
    const index = await call(client, "index", { response: "compact" });
    expect(index.data).toMatchObject({
      operation: "index",
      cache: "unsupported",
    });
    expect(
      (await call(client, "index", { response: "compact" })).data,
    ).toMatchObject({ mutation: "unchanged", changed: false });
    const invalid = await call(client, "task_create", {
      title: "Bad",
      priority: "p9",
      response: "compact",
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.data)).toMatchObject({
      schema: "docket-receipt/v1",
      operation: "task_create",
      ok: false,
    });
    const { tools } = await client.listTools();
    expect(
      tools.some((tool) =>
        ["task_start", "task_stop", "task_close", "task_edit"].includes(
          tool.name,
        ),
      ),
    ).toBe(false);
  });
  test("task_create writes a conformant file with the next id", async () => {
    const { client, store } = await connect();
    const { data } = await call(client, "task_create", {
      title: "New thing",
      depends_on: ["DKT-2"],
      priority: "p1",
    });
    expect(data.id).toBe("DKT-4");
    expect(store.files.get(data.path)).toContain("status: todo");

    const invalid = await call(client, "task_create", {
      title: "bad",
      priority: "p9",
    });
    expect(invalid.isError).toBe(true);
  });

  test("set_status enforces the state machine and appends the note", async () => {
    const { client, store } = await connect();
    const ok = await call(client, "set_status", {
      id: "DKT-2",
      to: "in-progress",
      note: "picked up",
    });
    expect(ok.data).toMatchObject({ from: "todo", to: "in-progress" });
    expect(store.files.get("work/tasks/DKT-2-b.md")).toContain("— picked up");

    const bad = await call(client, "set_status", { id: "DKT-1", to: "todo" });
    expect(bad.isError).toBe(true); // done is terminal

    const missingDisposition = await call(client, "set_status", {
      id: "DKT-3",
      to: "closed",
    });
    expect(missingDisposition.isError).toBe(true);
    expect(missingDisposition.data).toContain("disposition note");

    const closed = await call(client, "set_status", {
      id: "DKT-3",
      to: "closed",
      note: "No longer aligned with the product direction.",
    });
    expect(closed.data).toMatchObject({ from: "todo", to: "closed" });
    expect(store.files.get("work/tasks/DKT-3-c.md")).toContain(
      "No longer aligned with the product direction.",
    );
    expect(
      (await call(client, "set_status", { id: "DKT-3", to: "todo" })).isError,
    ).toBe(true);
  });

  test("set_status reopens configured closed work only with a reason", async () => {
    const configured = parseConfig("workflow:\n  reopen_closed: [Task]\n");
    const { client, store } = await connect(seed(), configured);
    await call(client, "set_status", {
      id: "DKT-3",
      to: "closed",
      note: "Earlier scope retired.",
    });
    const missing = await call(client, "set_status", {
      id: "DKT-3",
      to: "todo",
    });
    expect(missing.isError).toBe(true);
    expect(missing.data).toContain("reason note");
    const reopened = await call(client, "set_status", {
      id: "DKT-3",
      to: "todo",
      note: "Scope is actionable again.",
    });
    expect(reopened.data).toMatchObject({ from: "closed", to: "todo" });
    expect(store.files.get("work/tasks/DKT-3-c.md")).toContain(
      "Earlier scope retired.",
    );
    expect(store.files.get("work/tasks/DKT-3-c.md")).toContain(
      "Scope is actionable again.",
    );
  });

  test("append_log inserts a dated entry", async () => {
    const { client, store } = await connect();
    await call(client, "append_log", { id: "DKT-3", entry: "hello" });
    expect(store.files.get("work/tasks/DKT-3-c.md")).toContain("# Log\n\n**");
  });
});

test("MCP-only wiki authoring supports create, duplicate, revision and discovery without tracking", async () => {
  const { client, store } = await connect();
  const before = await store.read("work/tasks/DKT-2-b.md");
  const args = {
    path: "reference/cache.md",
    type: "Reference",
    title: "Cache",
    description: "Cache architecture.",
    body: "# Cache\n\nKeys expire.\n",
  };
  const created = await call(client, "document_create", args);
  expect(created.isError).toBe(false);
  expect((await call(client, "document_create", args)).isError).toBe(true);
  const read = await call(client, "document_read", { path: args.path });
  const edit = {
    path: args.path,
    expectedVersion: read.data.version,
    patch: { body: "# Cache\n\nKeys expire after five minutes.\n" },
  };
  expect((await call(client, "document_edit", edit)).isError).toBe(false);
  expect((await call(client, "document_edit", edit)).isError).toBe(true);
  expect((await call(client, "index")).isError).toBe(false);
  expect(await store.read("index.md")).toContain("reference/cache.md");
  expect(
    (await call(client, "search", { query: "cache" })).data.length,
  ).toBeGreaterThan(0);
  expect((await call(client, "lint")).data).toEqual([]);
  expect(await store.read("work/tasks/DKT-2-b.md")).toBe(before);
});

test("MCP index takes the store mutation lock and preserves unreadable authored sources", async () => {
  let locks = 0;
  class LockedStore extends InMemoryFileStore {
    async withMutation<T>(operation: () => Promise<T>): Promise<T> {
      locks++;
      return operation();
    }
    override async read(path: string) {
      if (path === "index.md") throw new Error("index unreadable");
      return super.read(path);
    }
  }
  const store = new LockedStore(
    new Map([["index.md", "# Authored introduction\n"]]),
  );
  const { client } = await connect(store);
  expect((await call(client, "index")).isError).toBe(true);
  expect(locks).toBe(1);
  expect(store.files.get("index.md")).toBe("# Authored introduction\n");
});

test("MCP Decision creation records a choice and refreshes discovery without tracking or guidance", async () => {
  const store = seed();
  const initial = new Map(
    await Promise.all(
      (await store.list()).map(
        async (path) => [path, await store.read(path)] as const,
      ),
    ),
  );
  const { client } = await connect(store);
  const { data, isError } = await call(client, "decision_create", {
    title: "Use Markdown",
    context: "Considered files and SQL.",
    decision: "Use Markdown for Git reviews.",
    consequences: "Resolve concurrent edits.",
  });
  expect(isError).toBeFalsy();
  expect(data.id).toBe("DEC-1");
  expect(data.path).toBe("decisions/DEC-1-use-markdown.md");
  expect(
    (await call(client, "task_get", { id: "DEC-1" })).data.frontmatter.status,
  ).toBe("accepted");
  expect(
    (await call(client, "task_create", { title: "Wrong", type: "Decision" }))
      .isError,
  ).toBe(true);
  expect((await call(client, "index", {})).isError).toBeFalsy();
  expect(await store.read("index.md")).toContain("Use Markdown");
  expect(
    (await call(client, "search", { query: "Markdown" })).data.length,
  ).toBeGreaterThan(0);
  for (const [path, source] of initial)
    expect(await store.read(path)).toBe(source);
  expect(
    (await store.list()).some((path) => path.includes("project-guidance")),
  ).toBe(false);
});

test("MCP plans and applies wiki moves with immediate source/search discovery", async () => {
  const store = seed();
  await store.write(
    "reference/old.md",
    "---\ntype: Reference\ntitle: Move me\n---\n\nMoveable knowledge.\n",
  );
  await store.write(
    "reference/incoming.md",
    "---\ntype: Reference\ntitle: Incoming\n---\n\n[read](old.md#section)\n",
  );
  const { client } = await connect(store);
  const plan = (
    await call(client, "document_move_plan", {
      from: "reference/old.md",
      to: "reference/new.md",
    })
  ).data;
  expect(plan.applicable).toBe(true);
  expect(store.files.has("reference/old.md")).toBe(true);
  const moved = await call(client, "document_move_apply", {
    from: plan.from,
    to: plan.to,
    expectedVersion: plan.version,
  });
  expect(moved.isError).toBe(false);
  expect(moved.data.state).toBe("complete");
  expect(
    (await call(client, "document_read", { path: plan.to })).data.body,
  ).toContain("Moveable knowledge");
  expect(
    (await call(client, "document_read", { path: plan.from })).isError,
  ).toBe(true);
  const hits = (await call(client, "search", { query: "Moveable" })).data;
  expect(hits.some((hit: { path: string }) => hit.path === plan.to)).toBe(true);
  expect(hits.some((hit: { path: string }) => hit.path === plan.from)).toBe(
    false,
  );
  expect(
    (
      await call(client, "document_move_recover", {
        token: moved.data.recoveryToken,
      })
    ).data.state,
  ).toBe("complete");
  expect(await store.read("work/tasks/DKT-1-a.md")).toBe(task("DKT-1", "done"));
});

test("MCP named section edits preserve history and expose whole-source concurrency with compact no-op receipts", async () => {
  const { client, store } = await connect();
  const path = "work/tasks/DKT-2-b.md";
  const original = await store.read(path);
  const draft = await call(client, "document_read", {
    path,
    section: "Current state",
  });
  expect(draft.data.section.exists).toBe(false);
  expect(draft.data).not.toHaveProperty("body");
  const patch = {
    section: {
      heading: "Current state",
      body: "Core verified. Next: owner review.",
    },
  };
  const result = await call(client, "document_edit", {
    path,
    expectedVersion: draft.data.version,
    patch,
    response: "compact",
  });
  expect(result.isError).toBe(false);
  expect(result.data.changed).toBe(true);
  expect(result.data.version).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result.data)).not.toContain(patch.section.body);
  expect(
    (await call(client, "document_read", { path, section: "Current state" }))
      .data.section.body,
  ).toBe(patch.section.body);
  expect(
    (
      await call(client, "document_edit", {
        path,
        expectedVersion: result.data.version,
        patch,
        response: "compact",
      })
    ).data,
  ).toMatchObject({ changed: false, mutation: "unchanged", paths: [] });
  expect(
    (
      await call(client, "document_edit", {
        path,
        expectedVersion: draft.data.version,
        patch,
        response: "compact",
      })
    ).isError,
  ).toBe(true);
  expect(await store.read(path)).toContain(
    original.slice(original.indexOf("# Context")),
  );
  expect(await store.read(path)).toContain("status: todo");
  expect(await store.read(path)).not.toContain("# Log");
});
