import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import http, { type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FUNCTIONS } from "./functions.ts";

const LAB = process.env.BENCH_LAB ?? "/root/lab";
const ROOT = `${LAB}/noderoot`;
const CGROUP = "/sys/fs/cgroup";
// Lambda gives one vCPU per 1,769 MB, handed out in 20 ms periods.
const MB_PER_VCPU = 1769;
const PERIOD_US = 20_000;
const VERSIONS = ["node", "rust"];
// Arguments: the cgroup root, the sandbox id, the task folder, the cores, the root and the runtime.
const START_SCRIPT = `for c in cpu cpuacct memory; do echo $$ > "$0/$c/$1/cgroup.procs"; done
cd "$2" && exec /usr/bin/taskset -c "$3" /usr/sbin/chroot "$4" "$5"`;
// The fakes run on the other cores, so they never take CPU from the function.
const FUNCTION_CPUS = "0,1";

export type Version = "node" | "rust";
export type Invocation = {
  result: unknown;
  error?: { errorType?: string; errorMessage?: string };
  startMs: number;
  endMs: number;
  // Until the runtime asks for the next event, which is what Lambda bills.
  durationMs: number;
  cpuMs: number;
};

/** One Lambda execution environment: the real runtime contract, in the Lambda image's file
 * system, with Lambda's CPU share and memory limit for its size. */
export class Sandbox {
  readonly name: string;
  readonly version: Version;
  readonly memory: number;
  initMs = 0;
  initCpuMs = 0;
  log = "";
  private readonly id = `cheapkb-${randomUUID().slice(0, 8)}`;
  private readonly limited: boolean;
  private child: ChildProcess | undefined;
  private server: http.Server | undefined;
  private waiting: ServerResponse | undefined;
  private onNext: (() => void) | undefined;
  private onFail: ((error: Error) => void) | undefined;
  private outcome: Pick<Invocation, "result" | "error"> | undefined;

  constructor(
    name: string,
    version: Version,
    memory = FUNCTIONS[name].memory,
    limited = true,
  ) {
    if (!Object.hasOwn(FUNCTIONS, name)) throw new Error(`No function ${name}`);
    if (!VERSIONS.includes(version)) throw new Error(`No version ${version}`);
    if (!Number.isInteger(memory) || memory < 128 || memory > 10_240) {
      throw new Error(`${memory} MB is not a Lambda memory size`);
    }
    this.name = name;
    this.version = version;
    this.memory = memory;
    this.limited = limited;
  }

  /** Runs the init phase, which Lambda gives at least one full vCPU at any memory size. */
  async start(env: Record<string, string>): Promise<void> {
    this.server = http.createServer((req, res) => this.runtimeApi(req, res));
    await new Promise<void>((resolve) => {
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    const { port } = this.server.address() as AddressInfo;
    for (const controller of ["cpu", "cpuacct", "memory"]) {
      mkdirSync(`${CGROUP}/${controller}/${this.id}`, { recursive: true });
    }
    if (this.limited) {
      const limit = `${CGROUP}/memory/${this.id}/memory`;
      writeFileSync(`${limit}.limit_in_bytes`, String(this.memory * 1048576));
      writeFileSync(
        `${CGROUP}/cpu/${this.id}/cpu.cfs_period_us`,
        String(PERIOD_US),
      );
      this.setCpu(Math.max(1, this.memory / MB_PER_VCPU));
    }
    const task =
      this.version === "node"
        ? `/var/task/node/${this.name}`
        : "/var/task/rust";
    const command =
      this.version === "node" ? "/var/runtime/bootstrap" : `${task}/bootstrap`;
    if (!existsSync(`${ROOT}${command}`)) throw new Error(`No ${command}`);
    const ready = this.untilNext();
    const cpuBefore = this.cpuMs();
    const startMs = performance.now();
    this.child = spawn(
      "/bin/sh",
      [
        "-c",
        START_SCRIPT,
        CGROUP,
        this.id,
        `${ROOT}${task}`,
        FUNCTION_CPUS,
        ROOT,
        command,
      ],
      {
        env: {
          PATH: "/var/lang/bin:/usr/local/bin:/usr/bin:/bin:/opt/bin",
          LD_LIBRARY_PATH:
            "/var/lang/lib:/lib64:/usr/lib64:/var/runtime:/var/runtime/lib:/var/task:/var/task/lib:/opt/lib",
          LANG: "en_US.UTF-8",
          TZ: ":UTC",
          LAMBDA_TASK_ROOT: task,
          LAMBDA_RUNTIME_DIR: "/var/runtime",
          _HANDLER: this.version === "node" ? "bundle.handler" : "bootstrap",
          AWS_LAMBDA_RUNTIME_API: `127.0.0.1:${port}`,
          AWS_LAMBDA_FUNCTION_NAME: this.name,
          AWS_LAMBDA_FUNCTION_VERSION: "$LATEST",
          AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(this.memory),
          AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${this.name}`,
          AWS_LAMBDA_LOG_STREAM_NAME: "bench",
          AWS_LAMBDA_INITIALIZATION_TYPE: "on-demand",
          CHEAPKB_FUNCTION: this.name,
          NODE_EXTRA_CA_CERTS: "/etc/bench-ca.pem",
          SSL_CERT_FILE: "/etc/bench-bundle.pem",
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [this.child.stdout!, this.child.stderr!]) {
      stream.on("data", (part: Buffer) => {
        this.log += part.toString();
      });
    }
    this.child.on("exit", (code, signal) => {
      this.onFail?.(
        new Error(
          `${this.version} ${this.name} exited (${signal ?? code}): ${this.log.slice(-600)}`,
        ),
      );
    });
    await ready;
    this.initMs = performance.now() - startMs;
    this.initCpuMs = this.cpuMs() - cpuBefore;
    if (this.limited) this.setCpu(this.memory / MB_PER_VCPU);
  }

  /** Sends one event and waits until the runtime is ready for another. */
  async invoke(event: unknown): Promise<Invocation> {
    this.outcome = undefined;
    const ready = this.untilNext();
    const cpuBefore = this.cpuMs();
    const startMs = performance.timeOrigin + performance.now();
    const { waiting } = this;
    this.waiting = undefined;
    waiting!.writeHead(200, {
      "Content-Type": "application/json",
      "Lambda-Runtime-Aws-Request-Id": randomUUID(),
      "Lambda-Runtime-Deadline-Ms": String(
        Date.now() + FUNCTIONS[this.name].timeout * 1000,
      ),
      "Lambda-Runtime-Invoked-Function-Arn": `arn:aws:lambda:us-east-1:123456789012:function:${this.name}`,
      "Lambda-Runtime-Trace-Id": "Root=1-5759e988-bd862e3fe1be46a994272793",
    });
    waiting!.end(JSON.stringify(event));
    await ready;
    const endMs = performance.timeOrigin + performance.now();

    return {
      ...(this.outcome ?? { result: undefined }),
      startMs: startMs,
      endMs: endMs,
      durationMs: endMs - startMs,
      cpuMs: this.cpuMs() - cpuBefore,
    };
  }

  /** The most resident memory the process has held, in MB. */
  peakMemoryMb(): number {
    const status = readFileSync(`/proc/${this.child!.pid}/status`, "utf8");

    return Number(/VmHWM:\s+(\d+) kB/.exec(status)?.[1] ?? 0) / 1024;
  }

  async stop(): Promise<void> {
    this.onFail = undefined;
    const { child } = this;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill("SIGKILL");
      });
    }
    this.waiting?.destroy();
    this.server?.closeAllConnections();
    this.server?.close();
    for (const controller of ["cpu", "cpuacct", "memory"]) {
      try {
        rmdirSync(`${CGROUP}/${controller}/${this.id}`);
      } catch {
        // The kernel can hold an emptied group for a moment; a leftover one is harmless.
      }
    }
  }

  private cpuMs(): number {
    return (
      Number(
        readFileSync(`${CGROUP}/cpuacct/${this.id}/cpuacct.usage`, "utf8"),
      ) / 1e6
    );
  }

  private runtimeApi(req: http.IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? "").replace("/2018-06-01/runtime", "");
    if (path === "/invocation/next") {
      this.waiting = res;
      this.onNext?.();
      return;
    }
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const text = Buffer.concat(parts).toString();
      if (path === "/init/error") {
        this.onFail?.(new Error(`${this.name} failed to start: ${text}`));
      } else if (path.endsWith("/response")) {
        this.outcome = { result: text ? JSON.parse(text) : undefined };
      } else if (path.endsWith("/error")) {
        this.outcome = { result: undefined, error: JSON.parse(text || "{}") };
      }
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end('{"status":"OK"}');
    });
  }

  private setCpu(cpus: number): void {
    writeFileSync(
      `${CGROUP}/cpu/${this.id}/cpu.cfs_quota_us`,
      String(Math.round(cpus * PERIOD_US)),
    );
  }

  private untilNext(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.onNext = resolve;
      this.onFail = reject;
    });
  }
}
