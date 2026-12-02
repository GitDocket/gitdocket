import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILENAME,
  type DocketConfig,
  type FileStore,
  findRepoRoot,
  GitWorktreeIdCoordinator,
  LocalFileStore,
  parseConfig,
} from "@gitdocket/core";
import { Telemetry } from "@gitdocket/core/telemetry";
import { z } from "zod";
import {
  type RepositoryInput,
  RepositoryOwner,
  type RepositoryResolver,
} from "./owner";

export interface TargetOptions {
  pin?: string;
  local?: boolean;
}
export const TARGETING_RULE =
  "Checkout targeting: pass tool argument target {root, identity?} or request _meta docket/target {root, identity?}. Both must agree with each other and --repo. Otherwise client roots must select one checkout. Without roots support, use the launch checkout if available. Mutation receipts include checkout identity. Shell cwd does not retarget MCP.";
export const targetArgument = z
  .object({
    root: z.string().min(1).max(2048),
    identity: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .optional();
export interface RootProvider {
  supported: boolean;
  notifications: boolean;
  list(): Promise<{ roots: { uri: string }[] }>;
}
interface RootWarnings {
  staleRootsIgnored?: number;
  warnings?: string[];
}
function rootWarnings(staleRootsIgnored = 0): RootWarnings {
  return staleRootsIgnored
    ? {
        staleRootsIgnored,
        warnings: ["Ignored missing paths in client roots."],
      }
    : {};
}
interface CheckoutIdentity {
  root: string;
  identity: string;
}
export interface CheckoutReceipt extends RootWarnings {
  supported: boolean;
  root?: string;
  identity?: string;
  selectedBy: "request" | "pin" | "client-roots" | "launch" | "embedded";
  rootsSupported: boolean;
  matched: boolean;
  intentConfirmed: boolean;
}
export class TargetError extends Error {
  constructor(
    readonly code:
      | "invalid-target"
      | "target-unavailable"
      | "ambiguous-target"
      | "target-mismatch"
      | "target-changed"
      | "target-capacity"
      | "target-containment",
    message: string,
    readonly mutation: "unchanged" | "partial" | "unknown" = "unchanged",
    readonly checkout: RootWarnings & { candidates?: CheckoutIdentity[] } = {},
  ) {
    super(message);
  }
}
type LoadedTarget = RepositoryInput & CheckoutIdentity;
interface Entry {
  owner: RepositoryOwner;
  input: LoadedTarget;
  active: number;
  telemetry: Telemetry;
  coordinator: GitWorktreeIdCoordinator;
}
export interface BoundTarget {
  owner: RepositoryOwner;
  receipt: CheckoutReceipt;
  mutation: boolean;
  writes: number;
  targetFailure?: TargetError;
  entry?: Entry;
}
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
function targetPath(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 2048)
    throw new TargetError(
      "invalid-target",
      "Target must be an absolute checkout path or local file URI within the 2048-byte identity budget.",
    );
  let path = value;
  if (value.startsWith("file:")) {
    try {
      path = fileURLToPath(value);
    } catch {
      throw new TargetError(
        "invalid-target",
        "Target file URI must identify a local absolute checkout path.",
      );
    }
  }
  if (!isAbsolute(path) || path.includes("\0"))
    throw new TargetError(
      "invalid-target",
      "Target must identify an absolute checkout path.",
    );
  return path;
}
async function explicitTarget(value: unknown, allowString: boolean) {
  if (value === undefined) return undefined;
  const parsed = targetArgument.safeParse(
    allowString && typeof value === "string" ? { root: value } : value,
  );
  if (!parsed.success || !parsed.data)
    throw new TargetError(
      "invalid-target",
      "Supply a target object with an absolute checkout root and optional complete checkout identity.",
    );
  const target = await loadTarget(targetPath(parsed.data.root));
  if (parsed.data.identity && parsed.data.identity !== target.identity)
    throw new TargetError(
      "target-mismatch",
      "Expected checkout identity is stale or belongs to another target. Review the current checkout before retrying.",
    );
  return target;
}

/** Discovery is bounded and never falls back after explicit caller evidence fails. */
export async function loadTarget(
  path: string,
  discover = false,
): Promise<LoadedTarget> {
  try {
    const actual = await realpath(path);
    if (discover && !(await lstat(actual)).isDirectory())
      throw new Error("workspace root is not a directory");
    const discovered = discover ? await findRepoRoot(actual) : actual;
    if (!discovered) throw new Error("missing configuration");
    const root = await realpath(discovered);
    if (Buffer.byteLength(root) > 2048)
      throw new TargetError(
        "invalid-target",
        "Resolved checkout identity exceeds the response budget.",
      );
    const info = await lstat(root, { bigint: true });
    if (!info.isDirectory()) throw new Error("checkout is not a directory");
    const manifest = resolve(root, CONFIG_FILENAME);
    const manifestInfo = await lstat(manifest);
    if (!manifestInfo.isFile() || manifestInfo.size > 262144)
      throw new Error("invalid configuration file");
    const source = await readFile(manifest, "utf8");
    const config = parseConfig(source);
    const bundle = resolve(root, config.bundle);
    const actualBundle = await realpath(bundle);
    const bundleInfo = await lstat(actualBundle);
    if (
      !bundleInfo.isDirectory() ||
      !inside(root, bundle) ||
      !inside(root, actualBundle)
    )
      throw new Error("bundle outside checkout");
    const identity = digest(
      `${root}\0${info.dev}:${info.ino}\0${digest(source)}\0${actualBundle}\0${bundleInfo.dev}:${bundleInfo.ino}`,
    );
    return { root, identity, config, store: new LocalFileStore(actualBundle) };
  } catch (error) {
    if (error instanceof TargetError) throw error;
    throw new TargetError(
      "target-unavailable",
      "Target checkout, configuration or contained bundle is missing, unreadable or invalid. Restore or explicitly select the intended checkout before retrying.",
    );
  }
}

class GuardedStore extends LocalFileStore {
  constructor(
    root: string,
    private readonly verify: () => Promise<void>,
    private readonly wrote: () => void,
    private readonly failed: (error: TargetError) => TargetError,
  ) {
    super(root);
  }
  override async withMutation<T>(operation: () => Promise<T>): Promise<T> {
    await this.verify();
    return super.withMutation(async () => {
      await this.verify();
      return operation();
    });
  }
  private async contained(path: string) {
    if (
      isAbsolute(path) ||
      path.includes("\\") ||
      path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw this.failed(
        new TargetError(
          "target-containment",
          "Mutation source must remain inside its bound bundle.",
        ),
      );
    let current = this.root;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink())
          throw this.failed(
            new TargetError(
              "target-containment",
              "Mutation source cannot follow a filesystem link away from its bound path.",
            ),
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
    }
  }
  override async write(path: string, content: string) {
    await this.verify();
    await this.contained(path);
    await super.write(path, content);
    this.wrote();
  }
  override async createExclusive(path: string, content: string) {
    await this.verify();
    await this.contained(path);
    const created = await super.createExclusive(path, content);
    if (created) this.wrote();
    return created;
  }
  override async remove(path: string) {
    await this.verify();
    await this.contained(path);
    await super.remove(path);
    this.wrote();
  }
}

/** Each request leases an immutable owner/input; there is no mutable global target. */
export class TargetRouter {
  private readonly scope = new AsyncLocalStorage<BoundTarget>();
  private readonly entries = new Map<string, Entry>();
  private roots?: Promise<{ roots: { uri: string }[] }>;
  private rootsEpoch = 0;
  private closed = false;
  readonly launchOwner: RepositoryOwner;
  readonly local: boolean;
  constructor(
    store: FileStore | undefined,
    config: DocketConfig | undefined,
    private readonly launch?: string,
    resolver?: RepositoryResolver,
    private readonly options: TargetOptions = {},
  ) {
    this.local =
      (store === undefined || store instanceof LocalFileStore) &&
      (options.local === true || launch !== undefined);
    this.launchOwner = new RepositoryOwner(
      resolver ??
        (async () => {
          if (!store || !config)
            throw new TargetError(
              "target-unavailable",
              "No launch checkout is available.",
            );
          return { store, config };
        }),
      launch,
    );
  }
  current() {
    return this.scope.getStore();
  }
  invalidateRoots() {
    this.rootsEpoch++;
    this.roots = undefined;
  }
  private async clientRoots(provider: RootProvider) {
    const epoch = this.rootsEpoch;
    if (provider.notifications && !this.roots) this.roots = provider.list();
    const pending =
      (provider.notifications ? this.roots : undefined) ?? provider.list();
    let roots: { uri: string }[];
    try {
      roots = (await pending).roots;
    } catch (error) {
      if (this.roots === pending) this.roots = undefined;
      if (error instanceof z.core.$ZodError)
        throw new TargetError(
          "invalid-target",
          "Client roots must contain valid local file URIs.",
        );
      throw new TargetError(
        "target-unavailable",
        "Client roots support is advertised but workspace roots could not be read. Supply an explicit intended target or restore client support.",
      );
    }
    if (epoch !== this.rootsEpoch)
      throw new TargetError(
        "target-changed",
        "Workspace roots changed during target selection. Retry target selection; no mutation began.",
      );
    if (roots.length === 0 || roots.length > 16)
      throw new TargetError(
        roots.length ? "ambiguous-target" : "target-unavailable",
        "Client roots must identify one intended checkout or be disambiguated by an explicit request target; empty or oversized root inventories cannot select a write target.",
      );
    const paths = roots.map(({ uri }) => targetPath(uri));
    // Only ENOENT at the inventory path is stale. Dangling links and failures
    // after this probe still go through normal fail-closed checkout validation.
    const probes = await Promise.all(
      paths.map(async (path) => {
        try {
          await lstat(path);
          return { path };
        } catch (error) {
          return {
            path,
            code: (error as NodeJS.ErrnoException).code ?? "unknown",
          };
        }
      }),
    );
    const staleRootsIgnored = probes.filter(
      ({ code }) => code === "ENOENT",
    ).length;
    const checkout = rootWarnings(staleRootsIgnored);
    if (probes.some(({ code }) => code && code !== "ENOENT"))
      throw new TargetError(
        "target-unavailable",
        "A client root could not be inspected.",
        "unchanged",
        checkout,
      );
    const byRoot = new Map<string, LoadedTarget>();
    for (const { path, code } of probes) {
      if (code === "ENOENT") continue;
      try {
        const target = await loadTarget(path, true);
        byRoot.set(target.root, target);
      } catch (error) {
        if (error instanceof TargetError)
          throw new TargetError(
            error.code,
            error.message,
            error.mutation,
            checkout,
          );
        throw error;
      }
    }
    if (epoch !== this.rootsEpoch)
      throw new TargetError(
        "target-changed",
        "Workspace roots changed during checkout discovery. Retry target selection; no mutation began.",
        "unchanged",
        checkout,
      );
    const targets = [...byRoot.values()];
    const [target] = targets;
    if (!target)
      throw new TargetError(
        "target-unavailable",
        "No client checkout remains available. Select an existing checkout explicitly.",
        "unchanged",
        checkout,
      );
    if (targets.length > 1)
      throw new TargetError(
        "ambiguous-target",
        "Client workspace roots identify multiple Docket checkouts.",
        "unchanged",
        {
          ...checkout,
          candidates: targets.map(({ root, identity }) => ({ root, identity })),
        },
      );
    return { target, checkout };
  }
  async bind(
    meta: Record<string, unknown> | undefined,
    provider: RootProvider,
    mutation: boolean,
    argument?: unknown,
  ): Promise<BoundTarget> {
    if (this.closed)
      throw new TargetError(
        "target-unavailable",
        "MCP target router is closed.",
      );
    const metadataTarget = meta?.["docket/target"];
    if (!this.local) {
      if (
        metadataTarget !== undefined ||
        argument !== undefined ||
        this.options.pin !== undefined ||
        provider.supported
      )
        throw new TargetError(
          "target-unavailable",
          "Checkout routing is unavailable for an embedded nonlocal store. Use the embedding's explicit repository binding.",
        );
      return {
        owner: this.launchOwner,
        mutation,
        writes: 0,
        receipt: {
          supported: false,
          selectedBy: "embedded",
          rootsSupported: false,
          matched: true,
          intentConfirmed: true,
        },
      };
    }
    const metaTarget = await explicitTarget(metadataTarget, true);
    const argTarget = await explicitTarget(argument, false);
    if (metaTarget && argTarget && metaTarget.identity !== argTarget.identity)
      throw new TargetError(
        "target-mismatch",
        "The tool target and request metadata identify different checkouts.",
      );
    const requested = argTarget ?? metaTarget;
    const pin =
      this.options.pin !== undefined
        ? await loadTarget(targetPath(this.options.pin))
        : undefined;
    const roots =
      !requested && provider.supported
        ? await this.clientRoots(provider)
        : undefined;
    const intent = requested ?? roots?.target;
    if (pin && intent && pin.identity !== intent.identity)
      throw new TargetError(
        "target-mismatch",
        "Selected checkout conflicts with the deliberate server pin. Review the intended checkout before retrying.",
        "unchanged",
        roots?.checkout,
      );
    const input =
      requested ??
      pin ??
      roots?.target ??
      (this.launch ? await loadTarget(targetPath(this.launch)) : undefined);
    if (!input)
      throw new TargetError(
        "target-unavailable",
        "No launch checkout or client workspace is available. Supply target: { root } for the intended checkout.",
      );
    let entry = this.entries.get(input.identity);
    if (!entry) {
      this.prune();
      if (this.entries.size >= 32)
        throw new TargetError(
          "target-capacity",
          "All retained checkout bindings are busy. Retry after an existing request completes; no target was changed.",
          "unchanged",
          roots?.checkout,
        );
      const verify = async () => {
        const bound = this.current();
        try {
          if (
            this.closed ||
            (await loadTarget(input.root)).identity !== input.identity
          )
            throw new Error("changed target");
        } catch {
          const failure = new TargetError(
            "target-changed",
            "Checkout identity, configuration or containment changed after source preparation. Inspect the intended checkout before retrying; no automatic retarget occurred.",
            bound?.writes ? "partial" : "unchanged",
            rootWarnings(bound?.receipt.staleRootsIgnored),
          );
          if (bound) bound.targetFailure = failure;
          throw failure;
        }
      };
      const store = new GuardedStore(
        (input.store as LocalFileStore).root,
        verify,
        () => {
          const bound = this.current();
          if (bound) bound.writes++;
        },
        (error) => {
          const bound = this.current();
          const failure = new TargetError(
            error.code,
            error.message,
            bound?.writes ? "partial" : "unchanged",
            rootWarnings(bound?.receipt.staleRootsIgnored),
          );
          if (bound) bound.targetFailure = failure;
          return failure;
        },
      );
      const fixed = { ...input, store };
      entry = {
        input: fixed,
        owner: new RepositoryOwner(async () => fixed, input.root),
        active: 0,
        telemetry: new Telemetry(input.root, "mcp"),
        coordinator: new GitWorktreeIdCoordinator(input.root),
      };
      this.entries.set(input.identity, entry);
    }
    entry.active++;
    return {
      owner: entry.owner,
      entry,
      mutation,
      writes: 0,
      receipt: {
        ...roots?.checkout,
        supported: true,
        root: input.root,
        identity: input.identity,
        selectedBy: requested
          ? "request"
          : pin
            ? "pin"
            : roots
              ? "client-roots"
              : "launch",
        rootsSupported: provider.supported,
        matched: true,
        intentConfirmed:
          requested !== undefined || pin !== undefined || roots !== undefined,
      },
    };
  }
  async run<T>(bound: BoundTarget, operation: () => Promise<T>): Promise<T> {
    try {
      return await this.scope.run(bound, operation);
    } finally {
      if (bound.entry) bound.entry.active--;
    }
  }
  private prune() {
    if (this.entries.size < 32) return;
    for (const [key, entry] of this.entries) {
      if (entry.active === 0) {
        entry.owner.close();
        this.entries.delete(key);
        return;
      }
    }
  }
  close() {
    this.closed = true;
    this.launchOwner.close();
    for (const entry of this.entries.values()) entry.owner.close();
    this.entries.clear();
    this.invalidateRoots();
  }
}
