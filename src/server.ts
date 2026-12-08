import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseEgg, renderStartup, type Egg } from "./eggs.js";
import { DockerCommandError, runDocker } from "./docker.js";

type ManagedServer = {
  id: string;
  name: string;
  eggId: string;
  eggName: string;
  containerId: string;
  port: number;
  protocol: "tcp" | "udp";
  memoryMiB: number;
  createdAt: string;
};

class HttpInputError extends Error {}

const password = process.env.PANEL_PASSWORD ?? "";
if (password.length < 12) {
  throw new Error("Set PANEL_PASSWORD to a password of at least 12 characters.");
}

const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535.");
}

const dataDirectory = resolve(process.env.PANEL_DATA_DIR ?? "./data");
const eggsPath = join(dataDirectory, "eggs.json");
const serversPath = join(dataDirectory, "servers.json");
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const sessions = new Map<string, number>();
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const passwordHash = createHash("sha256").update(password).digest();
let eggs: Egg[] = [];
let servers: ManagedServer[] = [];
let saveQueue = Promise.resolve();

function json(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function getCookie(request: IncomingMessage, name: string): string | undefined {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const [key, ...value] = cookie.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function isAuthenticated(request: IncomingMessage): boolean {
  const sessionId = getCookie(request, "panel_session");
  if (!sessionId) return false;
  const expiry = sessions.get(sessionId);
  if (!expiry || expiry < Date.now()) {
    sessions.delete(sessionId);
    return false;
  }
  return true;
}

function verifyPassword(candidate: unknown): boolean {
  if (typeof candidate !== "string") return false;
  const candidateHash = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(passwordHash, candidateHash);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 1_000_000) throw new HttpInputError("Request body exceeds 1 MB.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpInputError("Request body must be valid JSON.");
  }
}

async function saveState(): Promise<void> {
  saveQueue = saveQueue.then(async () => {
    const eggsTemp = `${eggsPath}.tmp`;
    const serversTemp = `${serversPath}.tmp`;
    await Promise.all([
      writeFile(eggsTemp, JSON.stringify(eggs, null, 2), { mode: 0o600 }),
      writeFile(serversTemp, JSON.stringify(servers, null, 2), { mode: 0o600 }),
    ]);
    await Promise.all([
      rename(eggsTemp, eggsPath),
      rename(serversTemp, serversPath),
    ]);
  });
  return saveQueue;
}

async function loadArray<T>(path: string): Promise<T[]> {
  try {
    const content = await readFile(path, "utf8");
    const value: unknown = JSON.parse(content);
    if (!Array.isArray(value)) throw new Error(`Expected an array in ${path}`);
    return value as T[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function localAddresses(): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === "IPv4") addresses.add(entry.address);
    }
  }
  return [...addresses];
}

function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function parseServerId(pathname: string): { id: string; action: string } | undefined {
  const match = pathname.match(/^\/api\/servers\/([a-f0-9-]+)(?:\/([a-z]+))?$/);
  if (!match) return undefined;
  return { id: match[1], action: match[2] ?? "" };
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function numberInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

async function dockerAvailable(): Promise<boolean> {
  try {
    await runDocker(["info", "--format", "{{.ServerVersion}}"], 5_000);
    return true;
  } catch {
    return false;
  }
}

async function serverState(server: ManagedServer): Promise<string> {
  try {
    const result = await runDocker([
      "inspect",
      "--format={{.State.Status}}",
      server.containerId,
    ]);
    return result.stdout || "unknown";
  } catch (error) {
    if (error instanceof DockerCommandError && /no such (object|container)/i.test(error.message)) {
      return "missing";
    }
    throw error;
  }
}

async function handleApi(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const pathname = url.pathname;
  const method = request.method ?? "GET";

  if (pathname === "/api/status" && method === "GET") {
    json(response, 200, {
      docker: await dockerAvailable(),
      addresses: localAddresses(),
      publicDomain: process.env.RAILWAY_PUBLIC_DOMAIN ?? "",
    });
    return;
  }
  if (pathname === "/api/session" && method === "GET") {
    json(response, 200, { authenticated: isAuthenticated(request) });
    return;
  }
  if (pathname === "/api/login" && method === "POST") {
    if (!sameOrigin(request)) {
      json(response, 403, { error: "Request origin was rejected." });
      return;
    }
    const now = Date.now();
    for (const [address, attempt] of loginFailures) {
      if (attempt.resetAt <= now) loginFailures.delete(address);
    }
    const address = request.socket.remoteAddress ?? "unknown";
    const attempt = loginFailures.get(address);
    if (attempt && attempt.count >= 10) {
      json(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
      return;
    }
    const body = await readJsonBody(request);
    if (!isRecord(body) || !verifyPassword(body.password)) {
      if (attempt) {
        attempt.count += 1;
      } else {
        if (loginFailures.size >= 1000) {
          const oldestAddress = loginFailures.keys().next().value;
          if (oldestAddress !== undefined) loginFailures.delete(oldestAddress);
        }
        loginFailures.set(address, { count: 1, resetAt: now + 15 * 60 * 1000 });
      }
      json(response, 401, { error: "Incorrect password." });
      return;
    }
    loginFailures.delete(address);
    const sessionId = randomBytes(32).toString("base64url");
    sessions.set(sessionId, Date.now() + sessionLifetimeMs);
    const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    json(response, 200, { authenticated: true }, {
      "set-cookie": `panel_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}`,
    });
    return;
  }
  if (!isAuthenticated(request)) {
    json(response, 401, { error: "Sign in to use the panel." });
    return;
  }
  if (method !== "GET" && !sameOrigin(request)) {
    json(response, 403, { error: "Request origin was rejected." });
    return;
  }
  if (pathname === "/api/logout" && method === "POST") {
    const sessionId = getCookie(request, "panel_session");
    if (sessionId) sessions.delete(sessionId);
    const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    json(response, 200, { authenticated: false }, {
      "set-cookie": `panel_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    });
    return;
  }
  if (pathname === "/api/eggs" && method === "GET") {
    json(response, 200, { eggs });
    return;
  }
  if (pathname === "/api/eggs" && method === "POST") {
    let egg: Egg;
    try {
      egg = parseEgg(await readJsonBody(request));
    } catch (error) {
      if (error instanceof HttpInputError) throw error;
      throw new HttpInputError(error instanceof Error ? error.message : "Invalid egg JSON.");
    }
    eggs.push(egg);
    await saveState();
    json(response, 201, { egg });
    return;
  }
  if (pathname === "/api/servers" && method === "GET") {
    const dockerIsAvailable = await dockerAvailable();
    const addresses = localAddresses();
    const address = addresses[0] ?? "127.0.0.1";
    json(response, 200, {
      servers: await Promise.all(
        servers.map(async (server) => ({
          ...server,
          address,
          state: dockerIsAvailable ? await serverState(server) : "unavailable",
        })),
      ),
    });
    return;
  }
  if (pathname === "/api/servers" && method === "POST") {
    const body = await readJsonBody(request);
    if (!isRecord(body)) throw new HttpInputError("Server details must be an object.");
    const serverName = body.name;
    if (
      typeof serverName !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/.test(serverName)
    ) {
      throw new HttpInputError("Name must be 1–32 letters, numbers, dots, underscores, or hyphens.");
    }
    if (servers.some((server) => server.name.toLowerCase() === serverName.toLowerCase())) {
      throw new HttpInputError("A server with this name already exists.");
    }
    if (!integerInRange(body.port, 1024, 65535)) {
      throw new HttpInputError("Port must be an integer from 1024 to 65535.");
    }
    if (servers.some((server) => server.port === body.port && server.protocol === body.protocol)) {
      throw new HttpInputError("This host port is already assigned to a panel server.");
    }
    if (body.protocol !== "tcp" && body.protocol !== "udp") {
      throw new HttpInputError("Protocol must be TCP or UDP.");
    }
    if (!integerInRange(body.memoryMiB, 256, 65536)) {
      throw new HttpInputError("Memory must be between 256 and 65536 MiB.");
    }
    if (!numberInRange(body.cpus, 0.1, 16)) {
      throw new HttpInputError("CPU allocation must be between 0.1 and 16 cores.");
    }
    if (typeof body.eggId !== "string") throw new HttpInputError("Choose an egg.");
    const egg = eggs.find((item) => item.id === body.eggId);
    if (!egg) throw new HttpInputError("Selected egg no longer exists.");
    if (body.env !== undefined && !isRecord(body.env)) {
      throw new HttpInputError("Egg environment values must be an object.");
    }
    const envInput = (body.env ?? {}) as Record<string, unknown>;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(envInput)) {
      if (typeof value !== "string") throw new HttpInputError(`Value for ${key} must be text.`);
      env[key] = value;
    }
    const image = egg.images[0];
    let rendered: ReturnType<typeof renderStartup>;
    try {
      rendered = renderStartup(egg, env, body.memoryMiB, body.port);
    } catch (error) {
      throw new HttpInputError(error instanceof Error ? error.message : "Invalid egg values.");
    }
    const id = randomBytes(16).toString("hex");
    const containerName = `eggpanel-${id.slice(0, 12)}`;
    const serverDataPath = join(dataDirectory, "servers", id);

    await mkdir(serverDataPath, { recursive: true, mode: 0o700 });
    await runDocker(["pull", image], 10 * 60_000);
    const createArgs = [
      "create",
      "--name",
      containerName,
      "--label",
      "eggpanel.managed=true",
      "--restart",
      "unless-stopped",
      "--memory",
      `${body.memoryMiB}m`,
      "--cpus",
      String(body.cpus),
      "--pids-limit",
      "512",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--publish",
      `${body.port}:${body.port}/${body.protocol}`,
      "--volume",
      `${serverDataPath}:/home/container`,
    ];
    for (const [key, value] of Object.entries(rendered.environment)) {
      createArgs.push("--env", `${key}=${value}`);
    }
    createArgs.push(
      "--entrypoint",
      "/bin/sh",
      image,
      "-lc",
      rendered.command,
    );
    const { stdout: containerId } = await runDocker(createArgs);
    try {
      await runDocker(["start", containerId]);
    } catch (error) {
      try {
        await runDocker(["rm", "-f", containerId]);
      } catch (cleanupError) {
        const startupMessage = error instanceof Error ? error.message : "unknown error";
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : "unknown error";
        throw new Error(`Failed to start server: ${startupMessage}; container cleanup also failed: ${cleanupMessage}`);
      }
      throw error;
    }
    const server: ManagedServer = {
      id,
      name: serverName,
      eggId: egg.id,
      eggName: egg.name,
      containerId,
      port: body.port,
      protocol: body.protocol,
      memoryMiB: body.memoryMiB,
      createdAt: new Date().toISOString(),
    };
    servers.push(server);
    await saveState();
    json(response, 201, { server });
    return;
  }

  const serverRoute = parseServerId(pathname);
  if (serverRoute) {
    const server = servers.find((item) => item.id === serverRoute.id);
    if (!server) {
      json(response, 404, { error: "Server not found." });
      return;
    }
    if (serverRoute.action === "logs" && method === "GET") {
      const { stdout, stderr } = await runDocker([
        "logs",
        "--tail",
        "200",
        server.containerId,
      ]);
      json(response, 200, { logs: [stdout, stderr].filter(Boolean).join("\n") });
      return;
    }
    if (serverRoute.action === "start" && method === "POST") {
      await runDocker(["start", server.containerId]);
      json(response, 200, { state: "running" });
      return;
    }
    if (serverRoute.action === "stop" && method === "POST") {
      await runDocker(["stop", "--time", "20", server.containerId]);
      json(response, 200, { state: "exited" });
      return;
    }
    if (!serverRoute.action && method === "DELETE") {
      await runDocker(["rm", "-f", server.containerId]);
      servers = servers.filter((item) => item.id !== server.id);
      await saveState();
      json(response, 200, { deleted: true });
      return;
    }
  }
  json(response, 404, { error: "Not found." });
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    await handleApi(request, response, url);
    return;
  }
  if (url.pathname === "/healthz") {
    json(response, 200, { ok: true });
    return;
  }
  if (url.pathname === "/" && request.method === "GET") {
    const page = await readFile(join(process.cwd(), "public", "index.html"));
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    });
    response.end(page);
    return;
  }
  json(response, 404, { error: "Not found." });
}

await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
eggs = await loadArray<Egg>(eggsPath);
servers = await loadArray<ManagedServer>(serversPath);
const server = createServer((request, response) => {
  void handle(request, response).catch((error: unknown) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const message = error instanceof Error ? error.message : "Unexpected error.";
    const status = error instanceof DockerCommandError
      ? 503
      : error instanceof HttpInputError
        ? 400
        : 500;
    if (status === 500) console.error(error);
    json(response, status, {
      error: status === 500 ? "Internal server error. Check the panel logs." : message,
    });
  });
});

server.listen(port, "0.0.0.0", () => {
  const localLinks = localAddresses().map((address) => `http://${address}:${port}`);
  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN;
  console.log(`EggPanel listening on 0.0.0.0:${port}`);
  if (localLinks.length > 0) console.log(`Local network: ${localLinks.join("  ")}`);
  if (railwayDomain) console.log(`Public: https://${railwayDomain}`);
});
