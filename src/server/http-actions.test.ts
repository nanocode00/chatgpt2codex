import { createServer as createNodeServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeOwnerToken } from "../auth/owner-token.js";
import { writeManagedRepositories } from "../runtime/catalog.js";
import { SafeAdapterOperationRegistry } from "../adapters/operation-registry.js";
import type { SafeAdapterOperationDefinition } from "../adapters/operation-types.js";
import type { Lease, ToolContext } from "../types.js";
import { createHttpServer, defaultHttpServerConfig } from "./http.js";

const OWNER_TOKEN = "unit-test-owner-token-123456";

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function randomPkceVerifier(): string {
  return base64Url(randomBytes(32));
}

function pkceChallenge(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier).digest());
}

async function getFreePort(): Promise<number> {
  const server = createNodeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

async function startApp(ctx: ToolContext): Promise<{ baseUrl: string; stop(): Promise<void> }> {
  const port = await getFreePort();
  const running = createHttpServer(
    ctx,
    defaultHttpServerConfig({
      host: "127.0.0.1",
      port,
      publicUrl: `http://127.0.0.1:${port}`,
    }),
  );
  const server: Server = running.app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      running.close();
    },
  };
}

function makeCtx(stateDir: string, projectRoot: string): ToolContext {
  const registry = [
    {
      projectId: "proj",
      name: "proj",
      root: projectRoot,
      aliases: [],
    },
  ];
  let currentSession: unknown = { activeProjectId: null, mode: "observe", lease: null };

  return {
    workspaceRoot: path.dirname(projectRoot),
    stateDir,
    registry,
    ledger: { append: async () => undefined },
    store: {
      loadProjects: async () => registry,
      saveProjects: async () => undefined,
      getSession: async () => currentSession,
      setSession: async (next) => {
        currentSession = next;
      },
    },
    config: {
      workspaceRoot: path.dirname(projectRoot),
      stateDir,
      maxReadBytes: 10 * 1024 * 1024,
      maxPatchBytes: 10 * 1024 * 1024,
      defaultCommandTimeoutSec: 30,
      defaultLeaseTtlMs: 30 * 60 * 1000,
    },
  };
}

async function postAction(baseUrl: string, pathName: string, body: unknown, token = OWNER_TOKEN): Promise<Response> {
  return fetch(`${baseUrl}${pathName}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function registerOAuthClient(baseUrl: string): Promise<{ clientId: string; redirectUri: string }> {
  const redirectUri = "https://chatgpt.com/aip/gpt/oauth/callback";
  const res = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "ChatGPT",
    }),
  });
  const body = (await res.json()) as { client_id?: string };

  expect(res.status).toBe(201);
  expect(body.client_id).toBeTruthy();
  return { clientId: String(body.client_id), redirectUri };
}

function authorizeUrl(baseUrl: string, clientId: string, redirectUri: string): URL {
  const url = new URL("/authorize", baseUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", "unit-test-code-challenge");
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "chatgpt2codex");
  url.searchParams.set("state", "unit-test-state");
  url.searchParams.set("resource", `${baseUrl}/mcp`);
  return url;
}

async function authorizeWithOwnerToken(
  baseUrl: string,
  client: { clientId: string; redirectUri: string },
  codeChallenge: string,
): Promise<string> {
  const url = authorizeUrl(baseUrl, client.clientId, client.redirectUri);
  url.searchParams.set("code_challenge", codeChallenge);
  const pageRes = await fetch(url, { headers: { origin: "https://chatgpt.com" } });
  const page = await pageRes.text();
  const csrfToken = page.match(/name="csrf_token" value="([^"]+)"/u)?.[1];

  expect(pageRes.status).toBe(200);
  expect(csrfToken).toBeTruthy();

  const body = new URLSearchParams(url.searchParams);
  body.set("csrf_token", String(csrfToken));
  body.set("owner_token", OWNER_TOKEN);

  const res = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    headers: {
      origin: "https://chatgpt.com",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    redirect: "manual",
  });
  const location = res.headers.get("location");
  const redirectUrl = new URL(location ?? "http://missing.invalid");

  expect(res.status).toBe(302);
  expect(redirectUrl.origin).toBe("https://chatgpt.com");
  expect(redirectUrl.searchParams.get("state")).toBe("unit-test-state");
  const code = redirectUrl.searchParams.get("code");
  expect(code).toMatch(/^code-/u);
  return String(code);
}

describe("Custom GPT action bridge", () => {
  let stateDir: string;
  let projectRoot: string;
  let stop: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "chatgpt2codex-actions-state-"));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "chatgpt2codex-actions-project-"));
    await storeOwnerToken(stateDir, OWNER_TOKEN);
  });

  afterEach(async () => {
    if (stop) {
      await stop();
      stop = undefined;
    }
    delete process.env.CHATGPT2CODEX_REMOTE_WRITE;
    delete process.env.CHATGPT2CODEX_REMOTE_EXEC;
    delete process.env.CHATGPT2CODEX_REMOTE_E2E;
    delete process.env.CHATGPT2CODEX_PYTHON_RUNTIME_PROFILES;
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it("lists the shared registered catalog and keeps discovered projects separately selectable", async () => {
    const ctx = makeCtx(stateDir, projectRoot);
    ctx.config.runtimeConfigDir = path.join(stateDir, "config");
    await writeManagedRepositories(ctx.config.runtimeConfigDir, {
      version: 1,
      repositories: [{ id: "registered", name: "Registered", root: path.join(stateDir, "unavailable") }],
    });
    const server = await startApp(ctx);
    stop = server.stop;
    const list = async (body: object) => {
      const response = await postAction(server.baseUrl, "/actions/workspace-list-projects", body);
      expect(response.ok).toBe(true);
      return (await response.json()).structuredContent.projects;
    };
    expect(await list({})).toEqual([expect.objectContaining({
      id: "registered", projectId: "registered", available: false, source: "registered",
    })]);
    expect(await list({ view: "discovered" })).toEqual([expect.objectContaining({
      projectId: ctx.registry[0]!.projectId, source: "discovered",
    })]);
    expect(await list({ view: "all" })).toHaveLength(2);
    const selection = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: ctx.registry[0]!.projectId, reason: "Inspect discovered fixture", preset: "read-only",
    });
    expect((await selection.json()).ok).toBe(true);
  });

  it("serves an OpenAPI schema for GPT Actions", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/actions/openapi.json`);
    const body = (await res.json()) as {
      openapi: string;
      info: {
        version: string;
        description: string;
        "x-chatgpt2codex-tool-proof"?: { namespace?: string };
        "x-chatgpt2codex-openapi-operation-count"?: number;
        "x-chatgpt2codex-tool-names"?: string[];
      };
      servers: Array<{ url: string }>;
      paths: Record<string, { get?: { operationId?: string }; post?: { summary?: string; description?: string; operationId?: string } } | unknown>;
      components: {
        schemas: {
          CallToolInput: { properties: Record<string, unknown> };
          GoalIntakeInput: Record<string, unknown>;
          GoalLoopInput: Record<string, unknown>;
          GoalWorkflowInput: { type?: string; required?: string[]; additionalProperties?: boolean; properties?: Record<string, { enum?: string[] }> ; oneOf?: unknown; anyOf?: unknown };
          RepoInspectInput: { required?: string[]; additionalProperties?: boolean; properties?: Record<string, { enum?: string[] }> };
          E2eRunCommandInput: Record<string, unknown>;
          E2eTestAndShowScreenshotInput: Record<string, unknown>;
          E2eScreenshotInput: Record<string, unknown>;
          E2eStartServerInput: Record<string, unknown>;
          FileApplyPatchInput: { properties: Record<string, unknown> };
          FileCreateInput: { properties: Record<string, unknown> };
          NotebookPathInput: { required?: string[]; additionalProperties?: boolean; properties: Record<string, unknown> };
          NotebookExecuteInput: { required?: string[]; additionalProperties?: boolean; properties: Record<string, unknown> };
          PythonPathInput: { required?: string[]; additionalProperties?: boolean; properties: Record<string, unknown> };
          SaveChatGptImageInput: { properties: Record<string, { enum?: string[] }> };
          ActionToolResponse: { required?: string[]; properties: Record<string, unknown> };
          ToolCallProof: Record<string, unknown>;
          ToolAvailabilityGate: Record<string, unknown>;
        };
      };
    };

    expect(res.status).toBe(200);
    expect(body.openapi).toBe("3.1.0");
    expect(body.info.version).toBe("0.1.6");
    expect(body.info.description).toContain("source editing");
    expect(body.info.description).toContain("cannot write /Users/");
    expect(body.info.description).toContain("30 operations");
    expect(body.info.description).toContain("workspace_list_projects");
    expect(body.info.description).toContain("save_chatgpt_image/save_chatgpt_image_from_url");
    expect(Object.keys(body.paths)).toHaveLength(24);
    expect(body.info["x-chatgpt2codex-tool-proof"]?.namespace).toBe("ChatGPT_To_Codex");
    expect(body.info["x-chatgpt2codex-openapi-operation-count"]).toBeLessThanOrEqual(30);
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("workspace_list_projects");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("project_skill_list");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("project_skill_read");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("project_skill_write");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("command_list");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("repo_inspect");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("goal_workflow");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("repo_status");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("repo_diff_summary");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("show_changes");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("goal_intake");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("goal_loop");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("notebook_validate");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("python_runtime_list");
    expect(body.info["x-chatgpt2codex-tool-names"]).toContain("adapter_gateway");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("database");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("notebook_execute");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("python_execute");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("command_run");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("e2e_open_target");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("e2e_test_and_show_screenshot");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("e2e_screenshot");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("e2e_open_url_screenshot");
    expect(body.info["x-chatgpt2codex-tool-names"]).not.toContain("code_context_pack");
    expect(body.info.description).toContain("toolCall.namespace=ChatGPT_To_Codex");
    expect(body.servers[0]?.url).toBe(server.baseUrl);
    expect(body.paths["/actions/call-tool"]).toBeDefined();
    expect(body.paths["/actions/health"]).toBeUndefined();
    expect((body.paths["/actions/call-tool"] as { post: { operationId: string } }).post.operationId).toBe("call_tool");
    expect(body.paths["/actions/file-apply-patch"]).toBeDefined();
    expect((body.paths["/actions/file-apply-patch"] as { post: { operationId: string } }).post.operationId).toBe("file_apply_patch");
    expect(body.paths["/actions/file-create"]).toBeDefined();
    expect((body.paths["/actions/project-skill-list"] as { post: { operationId: string } }).post.operationId).toBe("project_skill_list");
    expect((body.paths["/actions/project-skill-read"] as { post: { operationId: string } }).post.operationId).toBe("project_skill_read");
    expect((body.paths["/actions/project-skill-write"] as { post: { operationId: string } }).post.operationId).toBe("project_skill_write");
    expect(body.paths["/actions/command-list"]).toBeDefined();
    expect((body.paths["/actions/command-list"] as { post: { operationId: string } }).post.operationId).toBe("command_list");
    expect(body.paths["/actions/local-shell-run"]).toBeUndefined();
    expect(body.paths["/actions/goal-workflow"]).toBeDefined();
    expect((body.paths["/actions/goal-workflow"] as { post: { operationId: string } }).post.operationId).toBe("goal_workflow");
    expect(body.paths["/actions/goal-intake"]).toBeUndefined();
    expect(body.paths["/actions/goal-loop"]).toBeUndefined();
    expect(body.paths["/actions/repo-inspect"]).toBeDefined();
    expect((body.paths["/actions/repo-inspect"] as { post: { operationId: string } }).post.operationId).toBe("repo_inspect");
    expect(body.paths["/actions/repo-status"]).toBeUndefined();
    expect(body.paths["/actions/repo-diff-summary"]).toBeUndefined();
    expect(body.paths["/actions/show-changes"]).toBeUndefined();
    expect(body.paths["/actions/e2e-start-server"]).toBeUndefined();
    expect(body.paths["/actions/e2e-run-command"]).toBeUndefined();
    expect(body.paths["/actions/command-run"]).toBeUndefined();
    expect(body.paths["/actions/notebook-validate"]).toBeUndefined();
    expect(body.paths["/actions/notebook-execute"]).toBeUndefined();
    expect(body.paths["/actions/python-execute"]).toBeUndefined();
    expect(body.paths["/actions/python-runtime-list"]).toBeUndefined();
    expect((body.paths["/actions/adapter-gateway"] as { post: { operationId: string } }).post.operationId).toBe("adapter_gateway");
    const adapterGatewayDescription = (body.paths["/actions/adapter-gateway"] as { post: { description: string } }).post.description;
    expect(adapterGatewayDescription).toBe(
      "ChatGPT_To_Codex tool: adapter_gateway. Catalog or invoke statically registered safe adapter operations. Uses trusted capabilities, strict validation, and static handlers only; arbitrary tool or command forwarding is prohibited.",
    );
    expect(adapterGatewayDescription.length).toBeLessThan(300);
    expect(body.paths["/actions/database"]).toBeUndefined();
    expect(body.paths["/actions/e2e-open-target"]).toBeUndefined();
    expect(body.paths["/actions/e2e-test-and-show-screenshot"]).toBeUndefined();
    expect(body.paths["/actions/e2e-screenshot"]).toBeUndefined();
    expect(body.paths["/actions/e2e-open-url-screenshot"]).toBeUndefined();
    expect(body.paths["/actions/code-context-pack"]).toBeUndefined();
    expect(body.info.description).toContain("goal_workflow");
    expect(body.info.description).toContain("repo_inspect");
    expect(body.info.description).toContain("code_search followed by narrow file_read_slice");
    expect(body.info.description).toContain("allowlisted command execution, static built-in adapter operations, and one-shot E2E/screenshot proof");
    expect(body.info.description).toContain("Arbitrary-command tools remain blocked");
    expect(body.paths["/actions/save-visible-chatgpt-images"]).toBeUndefined();
    expect(body.paths["/actions/chatgpt-image-loop"]).toBeUndefined();
    expect(body.paths["/actions/generate-chatgpt-image"]).toBeUndefined();
    expect(body.paths["/actions/workspace-refresh-index"]).toBeUndefined();
    expect(body.paths["/actions/checkpoint-list"]).toBeUndefined();
    expect(body.paths["/actions/project-select"]).toBeDefined();
    expect((body.paths["/actions/project-select"] as { post: { operationId: string } }).post.operationId).toBe("project_select");
    expect(body.components.schemas.GoalIntakeInput).toBeDefined();
    expect(body.components.schemas.GoalLoopInput).toBeDefined();
    expect(body.components.schemas.GoalWorkflowInput.type).toBe("object");
    expect(body.components.schemas.GoalWorkflowInput.required).toEqual(["mode"]);
    expect(body.components.schemas.GoalWorkflowInput.additionalProperties).toBe(false);
    expect(body.components.schemas.GoalWorkflowInput.properties?.mode?.enum).toEqual(["intake", "loop", "resume", "transition", "create", "next", "inspect", "record"]);
    expect(body.components.schemas.GoalWorkflowInput.oneOf).toBeUndefined();
    expect(body.components.schemas.GoalWorkflowInput.anyOf).toBeUndefined();
    expect(body.components.schemas.RepoInspectInput.required).toEqual(["projectId", "view"]);
    expect(body.components.schemas.RepoInspectInput.additionalProperties).toBe(false);
    expect(body.components.schemas.RepoInspectInput.properties?.view?.enum).toEqual(["status", "summary", "changes", "all"]);
    expect(body.components.schemas.E2eRunCommandInput).toBeDefined();
    expect(body.components.schemas.E2eTestAndShowScreenshotInput).toBeDefined();
    expect((body.components.schemas.E2eTestAndShowScreenshotInput as { properties?: Record<string, unknown> }).properties?.serverCommand).toBeUndefined();
    expect((body.components.schemas.E2eTestAndShowScreenshotInput as { properties?: Record<string, unknown> }).properties?.testCommand).toBeUndefined();
    expect((body.components.schemas.E2eTestAndShowScreenshotInput as { properties?: Record<string, unknown> }).properties?.waitUrl).toBeUndefined();
    expect(body.components.schemas.E2eScreenshotInput).toBeDefined();
    expect(body.components.schemas.E2eStartServerInput).toBeDefined();
    expect(body.components.schemas.CallToolInput.properties.toolName).toBeDefined();
    expect((body.components.schemas.ProjectOnlyInput as { required?: string[] }).required).toContain("projectId");
    expect((body.components.schemas.ProjectSkillReadInput as { required?: string[] }).required).toEqual(["projectId", "skill"]);
    expect((body.components.schemas.ProjectSkillWriteInput as { required?: string[] }).required).toEqual(["projectId", "skill", "content"]);
    expect((body.components.schemas.ProjectSkillWriteInput as { properties?: Record<string, { enum?: string[]; pattern?: string; maxLength?: number }> }).properties?.source?.enum).toEqual(["codex", "agents", "claude", "chatgpt2codex"]);
    expect((body.components.schemas.ProjectSkillWriteInput as { properties?: Record<string, { enum?: string[]; pattern?: string; maxLength?: number }> }).properties?.skill?.pattern).toContain("chatgpt2codex");
    expect((body.components.schemas.ProjectSkillWriteInput as { properties?: Record<string, { enum?: string[]; pattern?: string; maxLength?: number }> }).properties?.content?.maxLength).toBe(262144);
    expect(body.components.schemas.FileApplyPatchInput.properties.patch).toBeDefined();
    expect(body.components.schemas.FileCreateInput.properties.content).toBeDefined();
    expect(body.paths["/actions/file-transfer"]).toBeDefined();
    expect(body.components.schemas.FileTransferInput.required).toEqual(["mode", "projectId"]);
    expect(body.components.schemas.FileTransferInput.properties.mode.enum).toEqual(["begin", "chunk", "finish", "abort", "from_url"]);
    expect(body.components.schemas.NotebookPathInput.required).toEqual(["projectId", "path"]);
    expect(body.components.schemas.NotebookPathInput.additionalProperties).toBe(false);
    expect(Object.keys(body.components.schemas.NotebookPathInput.properties)).toEqual(["projectId", "path"]);
    expect(body.components.schemas.NotebookExecuteInput.required).toEqual(["projectId", "path"]);
    expect(body.components.schemas.NotebookExecuteInput.additionalProperties).toBe(false);
    expect(Object.keys(body.components.schemas.NotebookExecuteInput.properties)).toEqual(["projectId", "path", "runtimeProfile"]);
    expect(body.components.schemas.PythonPathInput.required).toEqual(["projectId", "path"]);
    expect(body.components.schemas.PythonPathInput.additionalProperties).toBe(false);
    expect(Object.keys(body.components.schemas.PythonPathInput.properties)).toEqual(["projectId", "path", "runtimeProfile"]);
    expect(body.components.schemas.AdapterGatewayInput.required).toEqual(["mode"]);
    expect(body.components.schemas.AdapterGatewayInput.additionalProperties).toBe(false);
    expect(Object.keys(body.components.schemas.AdapterGatewayInput.properties)).toEqual(["mode", "projectId", "operation", "argumentsJson"]);
    expect(body.components.schemas.AdapterGatewayInput.properties.mode.enum).toEqual(["catalog", "invoke"]);
    expect(body.components.schemas.AdapterGatewayInput.properties.argumentsJson.type).toBe("string");
    expect(body.components.schemas.AdapterGatewayInput.properties.argumentsJson.maxLength).toBe(65536);
    expect(body.components.schemas.AdapterGatewayInput.properties.arguments).toBeUndefined();
    expect(body.components.schemas.AdapterGatewayInput.oneOf).toBeUndefined();
    expect(body.components.schemas.AdapterGatewayInput.anyOf).toBeUndefined();
    expect(body.components.schemas.AdapterGatewayInput.discriminator).toBeUndefined();
    expect(body.components.schemas.SaveChatGptImageInput.properties.source?.enum).toEqual(["auto", "url"]);
    expect(body.components.schemas.SaveChatGptImageInput.properties.sourcePath).toBeUndefined();
    expect(body.components.schemas.SaveChatGptImageInput.properties.maxAgeSec).toBeUndefined();
    expect(body.components.schemas.ActionToolResponse.required).toContain("toolCall");
    expect(body.components.schemas.ActionToolResponse.properties.toolCall).toBeDefined();
    expect(body.components.schemas.ToolCallProof).toBeDefined();
    expect(body.components.schemas.ToolAvailabilityGate).toBeDefined();
    expect((body.components.schemas.GitWorkspaceInput as { type?: string }).type).toBe("object");
    expect((body.components.schemas.GitWorkspaceInput as { required?: string[] }).required).toEqual(["mode", "projectId"]);
    expect((body.components.schemas.GitWorkspaceInput as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect((body.components.schemas.GitWorkspaceInput as { oneOf?: unknown }).oneOf).toBeUndefined();
    expect((body.components.schemas.GitWorkspaceInput as { anyOf?: unknown }).anyOf).toBeUndefined();
    expect((body.components.schemas.GitWorkspaceInput as { properties?: { mode?: { enum?: string[] } } }).properties?.mode?.enum).toEqual([
      "fetch",
      "fast_forward",
      "fast_forward_from",
      "create_branch",
      "switch_branch",
      "list_worktrees",
      "add_worktree",
      "remove_worktree",
    ]);
    expect((body.components.schemas.GitWorkspaceInput as { properties?: Record<string, unknown> }).properties?.expectedTargetSha).toBeDefined();
    expect((body.components.schemas.GitWorkspaceInput as { properties?: Record<string, unknown> }).properties?.targetPath).toBeDefined();
    expect((body.components.schemas.GitPublishInput as { type?: string }).type).toBe("object");
    expect((body.components.schemas.GitPublishInput as { required?: string[] }).required).toEqual(["mode", "projectId"]);
    expect((body.components.schemas.GitPublishInput as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect((body.components.schemas.GitPublishInput as { oneOf?: unknown }).oneOf).toBeUndefined();
    expect((body.components.schemas.GitPublishInput as { anyOf?: unknown }).anyOf).toBeUndefined();
    expect(body.paths["/actions/git-workspace"]).toBeDefined();
    expect(body.paths["/actions/git-publish"]).toBeDefined();
    expect(body.paths["/actions/git-pr"]).toBeDefined();
    expect((body.paths["/actions/git-pr"] as { post: { operationId: string } }).post.operationId).toBe("git_pr");
    expect((body.components.schemas.GitPrInput as { type?: string }).type).toBe("object");
    expect((body.components.schemas.GitPrInput as { required?: string[] }).required).toEqual(["mode", "projectId"]);
    expect((body.components.schemas.GitPrInput as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect((((body.components.schemas.GitPrInput as { properties?: Record<string, { enum?: string[] }> }).properties?.mode?.enum) ?? [])).toEqual([
      "create",
      "inspect",
      "diff",
      "comment",
      "approve",
      "request_changes",
      "close",
      "reopen",
      "merge",
    ]);
    expect((body.components.schemas.GitPrInput as { oneOf?: unknown }).oneOf).toBeUndefined();
    expect((body.components.schemas.GitPrInput as { anyOf?: unknown }).anyOf).toBeUndefined();
    expect((body.components.schemas.GitPrInput as { discriminator?: unknown }).discriminator).toBeUndefined();
    expect(body.paths["/actions/git-commit"]).toBeUndefined();
    expect(body.paths["/actions/git-push"]).toBeUndefined();
    const operationIds = Object.values(body.paths)
      .map((pathEntry) => (pathEntry as { post?: { operationId?: string } }).post?.operationId)
      .filter((operationId): operationId is string => Boolean(operationId));
    expect(new Set(operationIds).size).toBe(operationIds.length);
    for (const [path, pathEntry] of Object.entries(body.paths)) {
      const post = (pathEntry as {
        post?: { requestBody?: { content?: { "application/json"?: { schema?: { $ref?: string } } } } };
      }).post;
      const ref = post?.requestBody?.content?.["application/json"]?.schema?.$ref;
      if (!ref) continue;
      const schemaName = ref.replace("#/components/schemas/", "");
      const schema = (body.components.schemas as Record<string, { type?: string; additionalProperties?: boolean; oneOf?: unknown; anyOf?: unknown; discriminator?: unknown }>)[schemaName];
      expect(schema?.type, `${path} request body must resolve to a top-level object schema`).toBe("object");
      expect(schema?.additionalProperties, `${path} request body must reject undeclared top-level fields`).toBe(false);
      expect(schema?.oneOf, `${path} request body must not use top-level oneOf`).toBeUndefined();
      expect(schema?.anyOf, `${path} request body must not use top-level anyOf`).toBeUndefined();
      expect(schema?.discriminator, `${path} request body must not use top-level discriminator`).toBeUndefined();
    }
    expect((body.paths["/actions/import-chatgpt-image-url"] as { post: { description: string } }).post.description).toContain(
      "Device-agnostic",
    );
    expect((body.paths["/actions/import-chatgpt-image-url"] as { post: { description: string } }).post.description).toContain(
      "chatgpt.com/s/m_...",
    );
  });

  it("keeps the OpenAPI operation budget exact across remote opt-in combinations", async () => {
    const combinations = [
      { exec: false, e2e: false, expected: 24 },
      { exec: true, e2e: false, expected: 25 },
      { exec: false, e2e: true, expected: 25 },
      { exec: true, e2e: true, expected: 27 },
    ] as const;

    for (const combination of combinations) {
      if (combination.exec) process.env.CHATGPT2CODEX_REMOTE_EXEC = "1";
      else delete process.env.CHATGPT2CODEX_REMOTE_EXEC;
      if (combination.e2e) process.env.CHATGPT2CODEX_REMOTE_E2E = "1";
      else delete process.env.CHATGPT2CODEX_REMOTE_E2E;

      const server = await startApp(makeCtx(stateDir, projectRoot));
      const res = await fetch(`${server.baseUrl}/actions/openapi.json`);
      const body = (await res.json()) as { paths: Record<string, unknown> };
      await server.stop();

      expect(Object.keys(body.paths), JSON.stringify(combination)).toHaveLength(combination.expected);
      expect(combination.expected).toBeLessThanOrEqual(30);
      const operationIds = Object.values(body.paths)
        .map((pathEntry) => (pathEntry as { post?: { operationId?: string } }).post?.operationId)
        .filter((operationId): operationId is string => Boolean(operationId));
      expect(new Set(operationIds).size, JSON.stringify(combination)).toBe(operationIds.length);
      expect(body.paths["/actions/notebook-validate"]).toBeUndefined();
      expect(body.paths["/actions/python-runtime-list"]).toBeUndefined();
      expect(body.paths["/actions/adapter-gateway"]).toBeDefined();
      expect(body.paths["/actions/database"]).toBeUndefined();
      expect(body.paths["/actions/project-skill-list"]).toBeDefined();
      expect(body.paths["/actions/project-skill-read"]).toBeDefined();
      expect(body.paths["/actions/project-skill-write"]).toBeDefined();
      expect(body.paths["/actions/git-workspace"]).toBeDefined();
      expect(body.paths["/actions/git-publish"]).toBeDefined();
      expect(body.paths["/actions/git-pr"]).toBeDefined();
      expect(body.paths["/actions/git-commit"]).toBeUndefined();
      expect(body.paths["/actions/git-push"]).toBeUndefined();
      expect(Boolean(body.paths["/actions/command-run"])).toBe(combination.exec);
      expect(body.paths["/actions/notebook-execute"]).toBeUndefined();
      expect(body.paths["/actions/python-execute"]).toBeUndefined();
      expect(Boolean(body.paths["/actions/e2e-open-target"])).toBe(combination.e2e);
      if (combination.exec && combination.e2e) {
    expect(body.paths["/actions/e2e-test-and-show-screenshot"]).toBeDefined();
    expect(body.paths["/actions/e2e-screenshot"]).toBeUndefined();
    expect(body.paths["/actions/e2e-open-url-screenshot"]).toBeUndefined();
        expect(Object.keys(body.paths)).toHaveLength(27);
      }
    }
  });

  it("keeps the public OpenAPI operationId set unchanged when many internal adapter operations are added", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const beforeRes = await fetch(`${server.baseUrl}/actions/openapi.json`);
    const before = (await beforeRes.json()) as { paths: Record<string, { post?: { operationId?: string } }> };
    const beforeIds = Object.values(before.paths).map((entry) => entry.post?.operationId).filter(Boolean).sort();

    const fakeOperations: SafeAdapterOperationDefinition[] = Array.from({ length: 20 }, (_, index) => ({
      id: `docker.inspect_${index}`,
      adapterId: "docker",
      description: `future docker inspect ${index}`,
      capability: "read",
      input: [],
      validateInput: () => ({}),
      handler: () => ({ ok: true }),
    }));
    const fakeRegistry = new SafeAdapterOperationRegistry(fakeOperations);
    expect(fakeRegistry.ids).toHaveLength(20);

    const afterRes = await fetch(`${server.baseUrl}/actions/openapi.json`);
    const after = (await afterRes.json()) as { paths: Record<string, { post?: { operationId?: string } }> };
    const afterIds = Object.values(after.paths).map((entry) => entry.post?.operationId).filter(Boolean).sort();
    expect(afterIds).toEqual(beforeIds);
    expect(Object.keys(after.paths)).toHaveLength(Object.keys(before.paths).length);
    expect(after.paths["/actions/adapter-gateway"]).toBeDefined();
  });

  it("exposes the tool-call gate on action health", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/actions/health`);
    const body = (await res.json()) as {
      ok: boolean;
      name: string;
      actions?: number;
      openApiOperations?: number;
      openApiToolNames?: string[];
      toolAvailabilityGate?: { namespace?: string; noResultMeans?: string; wrongSurfaceExamples?: string[] };
    };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.name).toBe("chatgpt2codex-actions");
    expect(body.actions).toBeGreaterThan(body.openApiOperations ?? 0);
    expect(body.openApiOperations).toBeLessThanOrEqual(30);
    expect(body.openApiToolNames).toContain("workspace_list_projects");
    expect(body.openApiToolNames).toContain("project_select");
    expect(body.openApiToolNames).toContain("file_apply_patch");
    expect(body.openApiToolNames).toContain("project_skill_list");
    expect(body.openApiToolNames).toContain("project_skill_read");
    expect(body.openApiToolNames).toContain("project_skill_write");
    expect(body.openApiToolNames).toContain("command_list");
    expect(body.openApiToolNames).not.toContain("local_shell_run");
    expect(body.openApiToolNames).not.toContain("command_run");
    expect(body.openApiToolNames).not.toContain("e2e_start_server");
    expect(body.openApiToolNames).not.toContain("e2e_run_command");
    expect(body.openApiToolNames).not.toContain("e2e_open_target");
    expect(body.openApiToolNames).not.toContain("e2e_test_and_show_screenshot");
    expect(body.openApiToolNames).not.toContain("e2e_screenshot");
    expect(body.openApiToolNames).not.toContain("e2e_open_url_screenshot");
    expect(body.openApiToolNames).not.toContain("code_context_pack");
    expect(body.toolAvailabilityGate?.namespace).toBe("ChatGPT_To_Codex");
    expect(body.toolAvailabilityGate?.noResultMeans).toContain("No local project work happened");
    expect(body.toolAvailabilityGate?.wrongSurfaceExamples).toContain("image_gen");
  });

  it("lists configured Python runtime aliases read-only without probing executables or exposing paths", async () => {
    process.env.CHATGPT2CODEX_PYTHON_RUNTIME_PROFILES = JSON.stringify({
      mallo: "/definitely/not-present/mallo/python",
      "ai-human": "/definitely/not-present/ai-human/python",
    });
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const selectRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "runtime list read-only test",
    });
    const selected = (await selectRes.json()) as { ok?: boolean; structuredContent?: { lease?: Lease } };
    expect(selected.ok).toBe(true);
    expect(selected.structuredContent?.lease?.preset).toBe("read-only");

    const listRes = await postAction(server.baseUrl, "/actions/python-runtime-list", { projectId: "proj" });
    const listed = (await listRes.json()) as { ok?: boolean; structuredContent?: { default?: string; profiles?: string[] } };
    expect(listed.ok).toBe(true);
    expect(listed.structuredContent).toMatchObject({ default: "auto", profiles: ["ai-human", "mallo"] });
    expect(JSON.stringify(listed)).not.toContain("/definitely/not-present/");

    const extraRes = await postAction(server.baseUrl, "/actions/python-runtime-list", { projectId: "proj", runtimeProfile: "mallo" });
    const extra = (await extraRes.json()) as { ok?: boolean; isError?: boolean };
    expect(extra.ok).toBe(false);
    expect(extra.isError).toBe(true);
  });

  it("returns sanitized runtime profile config errors from the read-only list action", async () => {
    process.env.CHATGPT2CODEX_PYTHON_RUNTIME_PROFILES = '{"safe":"/private/operator/python"';
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    await postAction(server.baseUrl, "/actions/project-select", { projectId: "proj", reason: "runtime list config error" });

    const res = await postAction(server.baseUrl, "/actions/python-runtime-list", { projectId: "proj" });
    const body = (await res.json()) as { ok?: boolean; isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
    expect(body.ok).toBe(false);
    expect(body.isError).toBe(true);
    expect(JSON.stringify(body)).toContain("Python runtime profile config invalid");
    expect(JSON.stringify(body)).not.toContain("/private/operator/python");
    expect(JSON.stringify(body)).not.toContain('"safe"');
  });

  it("aggregates repository inspection without removing legacy repo routes or generic tools", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const selectRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "repo inspect read-only test",
    });
    const selected = (await selectRes.json()) as { ok?: boolean; structuredContent?: { lease?: Lease } };
    expect(selected.ok).toBe(true);
    expect(selected.structuredContent?.lease?.preset).toBe("read-only");

    const legacy = {} as Record<string, Record<string, unknown>>;
    for (const [view, route] of [
      ["status", "/actions/repo-status"],
      ["summary", "/actions/repo-diff-summary"],
      ["changes", "/actions/show-changes"],
    ] as const) {
      const oldRes = await postAction(server.baseUrl, route, { projectId: "proj" });
      const oldBody = (await oldRes.json()) as { ok?: boolean; structuredContent?: Record<string, unknown> };
      expect(oldBody.ok, route).toBe(true);
      legacy[view] = oldBody.structuredContent ?? {};

      const consolidatedRes = await postAction(server.baseUrl, "/actions/repo-inspect", { projectId: "proj", view });
      const consolidated = (await consolidatedRes.json()) as { ok?: boolean; structuredContent?: Record<string, unknown> };
      expect(consolidated.ok, view).toBe(true);
      expect(consolidated.structuredContent, view).toEqual(oldBody.structuredContent);
    }

    const allRes = await postAction(server.baseUrl, "/actions/repo-inspect", { projectId: "proj", view: "all" });
    const all = (await allRes.json()) as {
      ok?: boolean;
      structuredContent?: { status?: Record<string, unknown>; summary?: Record<string, unknown>; changes?: Record<string, unknown> };
    };
    expect(all.ok).toBe(true);
    expect(all.structuredContent?.status).toEqual(legacy.status);
    expect(all.structuredContent?.summary).toEqual(legacy.summary);
    expect(all.structuredContent?.changes).toEqual(legacy.changes);

    for (const input of [
      { projectId: "proj", view: "invalid" },
      { projectId: "proj", view: "status", extra: true },
      { projectId: "outside", view: "status" },
    ]) {
      const invalidRes = await postAction(server.baseUrl, "/actions/repo-inspect", input);
      const invalid = (await invalidRes.json()) as { ok?: boolean; isError?: boolean };
      expect(invalid.ok).toBe(false);
      expect(invalid.isError).toBe(true);
    }

    for (const toolName of ["repo_status", "repo_diff_summary", "show_changes"]) {
      const genericRes = await postAction(server.baseUrl, "/actions/call-tool", {
        toolName,
        input: { projectId: "proj" },
      });
      const generic = (await genericRes.json()) as { ok?: boolean };
      expect(generic.ok, toolName).toBe(true);
    }
  });

  it("dispatches goal_workflow modes while preserving legacy goal validation and compatibility", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const intakeRes = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "intake",
      goal: "consolidated intake goal",
      projectId: "proj",
      workMode: "review",
      urgency: "fast",
    });
    const intake = (await intakeRes.json()) as { ok?: boolean; structuredContent?: { goalId?: string; nextActions?: string[] } };
    expect(intake.ok).toBe(true);
    expect(intake.structuredContent?.goalId).toBeTruthy();
    expect(intake.structuredContent?.nextActions?.length).toBeGreaterThan(0);

    const legacyIntakeRes = await postAction(server.baseUrl, "/actions/goal-intake", {
      goal: "consolidated intake goal",
      projectId: "proj",
      mode: "review",
      urgency: "fast",
    });
    const legacyIntake = (await legacyIntakeRes.json()) as { ok?: boolean; structuredContent?: { goalId?: string } };
    expect(legacyIntake.ok).toBe(true);
    expect(legacyIntake.structuredContent?.goalId).toMatch(/^goal-/u);

    const loopRes = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "loop",
      loopId: "consolidated-loop",
      projectId: "proj",
      workMode: "debug",
      maxTurns: 3,
      lastResult: "first batch",
    });
    const loop = (await loopRes.json()) as {
      ok?: boolean;
      structuredContent?: { loopId?: string; turn?: number; remainingTurns?: number; nextActions?: string[] };
    };
    expect(loop.ok).toBe(true);
    expect(loop.structuredContent?.loopId).toBe("consolidated-loop");
    expect(loop.structuredContent?.turn).toBe(1);
    expect(loop.structuredContent?.remainingTurns).toBe(2);

    const resumeRes = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "resume",
      projectId: "proj",
      lastResult: "reconnected after an interrupted turn",
    });
    const resumed = (await resumeRes.json()) as {
      ok?: boolean;
      structuredContent?: { loopId?: string; turn?: number; resumed?: boolean; remainingTurns?: number };
    };
    expect(resumed.ok).toBe(true);
    expect(resumed.structuredContent?.loopId).toBe("consolidated-loop");
    expect(resumed.structuredContent?.turn).toBe(2);
    expect(resumed.structuredContent?.resumed).toBe(true);
    expect(resumed.structuredContent?.remainingTurns).toBe(1);

    const legacyLoopRes = await postAction(server.baseUrl, "/actions/goal-loop", {
      loopId: "legacy-loop",
      projectId: "proj",
      mode: "debug",
      maxTurns: 3,
      lastResult: "first batch",
    });
    const legacyLoop = (await legacyLoopRes.json()) as { ok?: boolean; structuredContent?: { turn?: number; remainingTurns?: number } };
    expect(legacyLoop.ok).toBe(true);
    expect(legacyLoop.structuredContent?.turn).toBe(1);
    expect(legacyLoop.structuredContent?.remainingTurns).toBe(2);

    const created = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "create", goal: "Review the summary", maxTurns: 2,
    });
    const createdJob = await created.json();
    expect(createdJob).toMatchObject({ ok: true, structuredContent: { status: "active", turnCount: 0 } });
    const createdId = createdJob.structuredContent.loopId;
    const nextEdit = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "next", loopId: createdId, steps: ["Review notes"],
    });
    expect(await nextEdit.json()).toMatchObject({ ok: true, structuredContent: { manualNextActions: ["Review notes"] } });
    const nextRead = await postAction(server.baseUrl, "/actions/goal-workflow", { mode: "next", loopId: createdId });
    expect(await nextRead.json()).toMatchObject({ ok: true, structuredContent: { manualNextActions: ["Review notes"] } });
    const progressed = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "loop", loopId: createdId, lastResult: "Reviewed the summary",
    });
    expect(await progressed.json()).toMatchObject({ ok: true, structuredContent: { turn: 1, manualNextActions: ["Review notes"] } });
    for (const [action, status, reason] of [
      ["block", "blocked", "Missing review input"], ["resume", "active"], ["cancel", "canceled"],
    ] as const) {
      const response = await postAction(server.baseUrl, "/actions/goal-workflow", {
        mode: "transition", loopId: createdId, action, ...(reason ? { reason } : {}),
      });
      expect(await response.json()).toMatchObject({ ok: true, structuredContent: { jobStatus: status, turnCount: 1 } });
    }
    const listed = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "inspect", view: "list",
    });
    expect(await listed.json()).toMatchObject({ ok: true, structuredContent: {
      jobs: expect.arrayContaining([expect.objectContaining({ id: createdId, status: "canceled" })]),
    } });
    const recordCreated = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "create", goal: "Record a result", maxTurns: 1,
    });
    const recordId = (await recordCreated.json()).structuredContent.loopId;
    const recorded = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "record", loopId: recordId, result: "One result",
    });
    expect(await recorded.json()).toMatchObject({ ok: true, structuredContent: { status: "paused", turnCount: 1 } });
    const logs = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "inspect", view: "logs", loopId: recordId,
    });
    expect(await logs.json()).toMatchObject({ ok: true, structuredContent: { lastResult: "One result" } });

    const invalidResume = await postAction(server.baseUrl, "/actions/goal-workflow", {
      mode: "transition", loopId: createdId, action: "resume",
    });
    expect((await invalidResume.json()).ok).toBe(false);

    for (const input of [
      { mode: "invalid", goal: "x" },
      { mode: "intake" },
      { mode: "intake", goal: "x", loopId: "not-allowed" },
      { mode: "loop", maxTurns: 51 },
      { mode: "loop", urgency: "fast" },
    ]) {
      const invalidRes = await postAction(server.baseUrl, "/actions/goal-workflow", input);
      const invalid = (await invalidRes.json()) as { ok?: boolean; isError?: boolean };
      expect(invalid.ok).toBe(false);
      expect(invalid.isError).toBe(true);
    }

    for (const [toolName, input] of [
      ["goal_intake", { goal: "generic intake" }],
      ["goal_loop", { loopId: "generic-loop" }],
    ] as const) {
      const genericRes = await postAction(server.baseUrl, "/actions/call-tool", { toolName, input });
      const generic = (await genericRes.json()) as { ok?: boolean };
      expect(generic.ok, toolName).toBe(true);
    }
  });

  it("keeps mode-specific strict validation behind flat OpenAPI workflow schemas", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    for (const [path, input] of [
      ["/actions/git-workspace", { mode: "fetch", projectId: "proj", branchName: "not-allowed" }],
      ["/actions/git-workspace", { mode: "fast_forward", projectId: "proj", branchName: "not-allowed" }],
      ["/actions/git-workspace", { mode: "fast_forward", projectId: "proj", baseBranch: "main" }],
      ["/actions/git-workspace", { mode: "fast_forward_from", projectId: "proj", baseBranch: "main" }],
      ["/actions/git-workspace", { mode: "fast_forward_from", projectId: "proj", expectedTargetSha: "a".repeat(40) }],
      ["/actions/git-workspace", { mode: "fast_forward_from", projectId: "proj", baseBranch: "main", expectedTargetSha: "bad" }],
      ["/actions/git-workspace", { mode: "fast_forward_from", projectId: "proj", baseBranch: "main", expectedTargetSha: "a".repeat(40), branchName: "not-allowed" }],
      ["/actions/git-workspace", { mode: "fetch", projectId: "proj", expectedTargetSha: "a".repeat(40) }],
      ["/actions/git-workspace", { mode: "create_branch", projectId: "proj", branchName: "feature/x" }],
      ["/actions/git-workspace", { mode: "switch_branch", projectId: "proj", branchName: "main", baseBranch: "main" }],
      ["/actions/git-workspace", { mode: "list_worktrees", projectId: "proj", targetPath: "not-allowed" }],
      ["/actions/git-workspace", { mode: "add_worktree", projectId: "proj", targetPath: "proj-wt" }],
      ["/actions/git-workspace", { mode: "remove_worktree", projectId: "proj" }],
      ["/actions/git-publish", { mode: "push", projectId: "proj", baseBranch: "main" }],
      ["/actions/git-publish", { mode: "commit", projectId: "proj" }],
      ["/actions/git-publish", { mode: "create_pr", projectId: "proj", baseBranch: "main", title: "x", message: "not-allowed" }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: 1, expectedHeadSha: "a".repeat(40) }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: 1, mergeMethod: "merge" }],
      ["/actions/git-pr", { mode: "merge", projectId: "proj", prNumber: 1 }],
      ["/actions/git-pr", { mode: "merge", projectId: "proj", prNumber: 1, expectedHeadSha: "a".repeat(40), unexpected: true }],
      ["/actions/git-pr", { mode: "approve", projectId: "proj", prNumber: 1 }],
      ["/actions/git-pr", { mode: "approve", projectId: "proj", prNumber: 1, expectedHeadSha: "a".repeat(40), mergeMethod: "merge" }],
      ["/actions/git-pr", { mode: "request_changes", projectId: "proj", prNumber: 1, expectedHeadSha: "a".repeat(40) }],
      ["/actions/git-pr", { mode: "request_changes", projectId: "proj", prNumber: 1, body: "Please revise this." }],
      ["/actions/git-pr", { mode: "close", projectId: "proj", prNumber: 1 }],
      ["/actions/git-pr", { mode: "reopen", projectId: "proj", prNumber: 1, expectedHeadSha: "bad" }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: 0 }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: -1 }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: 1.5 }],
      ["/actions/git-pr", { mode: "inspect", projectId: "proj", prNumber: "1" }],
      ["/actions/adapter-gateway", { mode: "catalog", operation: "sqlite.query" }],
      ["/actions/adapter-gateway", { mode: "catalog", arguments: {} }],
      ["/actions/adapter-gateway", { mode: "catalog", argumentsJson: "{}" }],
      ["/actions/adapter-gateway", { mode: "invoke", operation: "sqlite.query", arguments: {} }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", arguments: {} }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", arguments: [] }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "{" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "null" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "[]" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "true" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "123" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "\"hello\"" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: "{}", arguments: {} }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", argumentsJson: JSON.stringify({ value: "é".repeat(40_000) }) }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", arguments: {}, capability: "write" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", arguments: {}, executable: "/bin/sh" }],
      ["/actions/adapter-gateway", { mode: "invoke", projectId: "proj", operation: "sqlite.query", arguments: {}, handler: "local_shell_run" }],
      ["/actions/adapter-gateway", { mode: "execute", projectId: "proj", operation: "sqlite.query", arguments: {} }],
    ] as const) {
      const res = await postAction(server.baseUrl, path, input);
      const body = (await res.json()) as { ok?: boolean; isError?: boolean; structuredContent?: { code?: string } };
      expect(body.ok, `${path} ${input.mode}`).toBe(false);
      expect(body.isError, `${path} ${input.mode}`).toBe(true);
      expect(body.structuredContent?.code, `${path} ${input.mode}`).toBe("INVALID_INPUT");
    }
  });

  it("translates adapter_gateway argumentsJson while preserving legacy direct HTTP arguments", async () => {
    await fs.writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ name: "bridge-fixture", dependencies: { pg: "^8.16.0" }, devDependencies: {} }),
      "utf8",
    );
    await fs.writeFile(
      path.join(projectRoot, "bridge.ipynb"),
      JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
      "utf8",
    );
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    for (const [operation, argumentsJson] of [
      ["python.profiles", "{}"],
      ["sqlite.profiles", "{}"],
      ["docker.profiles", "{}"],
      ["npm.inspect", "{}"],
      ["notebook.validate", JSON.stringify({ path: "bridge.ipynb" })],
    ] as const) {
      const res = await postAction(server.baseUrl, "/actions/adapter-gateway", {
        mode: "invoke",
        projectId: "proj",
        operation,
        argumentsJson,
      });
      const body = (await res.json()) as { ok?: boolean; isError?: boolean; structuredContent?: { operation?: string } };
      expect(body.ok, operation).toBe(true);
      expect(body.isError, operation).not.toBe(true);
      expect(body.structuredContent?.operation, operation).toBe(operation);
    }

    const legacyRes = await postAction(server.baseUrl, "/actions/adapter-gateway", {
      mode: "invoke",
      projectId: "proj",
      operation: "python.profiles",
      arguments: {},
    });
    const legacyBody = (await legacyRes.json()) as { ok?: boolean };
    expect(legacyBody.ok).toBe(true);
  });

  it("keeps dangerous argumentsJson keys behind the existing gateway validation", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    for (const argumentsJson of [
      "{\"__proto__\":{}}",
      "{\"constructor\":{}}",
      "{\"prototype\":{}}",
      "{\"nested\":{\"__proto__\":{}}}",
    ]) {
      const res = await postAction(server.baseUrl, "/actions/adapter-gateway", {
        mode: "invoke",
        projectId: "proj",
        operation: "python.profiles",
        argumentsJson,
      });
      const body = (await res.json()) as { ok?: boolean; isError?: boolean; structuredContent?: { code?: string; error?: string } };
      expect(body.ok).toBe(false);
      expect(body.isError).toBe(true);
      expect(body.structuredContent?.code).toBe("INVALID_INPUT");
      expect(body.structuredContent?.error).toBe("argumentsJson contains invalid adapter arguments");
    }
  });

  it("accepts nested JSON at the bridge and leaves operation-specific rejection to the existing validator", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const res = await postAction(server.baseUrl, "/actions/adapter-gateway", {
      mode: "invoke",
      projectId: "proj",
      operation: "python.profiles",
      argumentsJson: JSON.stringify({ nested: { ok: true } }),
    });
    const body = (await res.json()) as { ok?: boolean; isError?: boolean; structuredContent?: { code?: string; error?: string } };
    expect(body.ok).toBe(false);
    expect(body.isError).toBe(true);
    expect(body.structuredContent?.code).not.toBe("INVALID_INPUT");
    expect(body.structuredContent?.error).toMatch(/unexpected fields/);
  });

  it("accepts the strict fast_forward workspace shape without exposing target fields", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const res = await postAction(server.baseUrl, "/actions/git-workspace", { mode: "fast_forward", projectId: "proj" });
    const body = (await res.json()) as { structuredContent?: { code?: string } };
    expect(body.structuredContent?.code).not.toBe("INVALID_INPUT");
  });

  it("accepts only the flat strict fast_forward_from workspace shape", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const res = await postAction(server.baseUrl, "/actions/git-workspace", {
      mode: "fast_forward_from",
      projectId: "proj",
      baseBranch: "main",
      expectedTargetSha: "a".repeat(40),
    });
    const body = (await res.json()) as { structuredContent?: { code?: string } };
    expect(body.structuredContent?.code).not.toBe("INVALID_INPUT");
  });

  it("denies arbitrary-command tools through dedicated and generic action routes", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const blocked = [
      { tool: "local_shell_run", path: "/actions/local-shell-run" },
      { tool: "e2e_start_server", path: "/actions/e2e-start-server" },
      { tool: "e2e_run_command", path: "/actions/e2e-run-command" },
    ] as const;

    for (const item of blocked) {
      const input = {
        projectId: "proj",
        command: "echo harmless",
      };

      const dedicated = await postAction(server.baseUrl, item.path, input);
      const dedicatedBody = (await dedicated.json()) as {
        ok?: boolean;
        isError?: boolean;
        structuredContent?: { code?: string };
      };

      expect(dedicated.status, item.tool).toBe(200);
      expect(dedicatedBody.ok, item.tool).toBe(false);
      expect(dedicatedBody.isError, item.tool).toBe(true);
      expect(dedicatedBody.structuredContent?.code, item.tool).toBe("ARBITRARY_SHELL_DENIED");

      const generic = await postAction(server.baseUrl, "/actions/call-tool", {
        toolName: item.tool,
        input,
      });
      const genericBody = (await generic.json()) as {
        ok?: boolean;
        isError?: boolean;
        structuredContent?: { code?: string };
      };

      expect(generic.status, item.tool).toBe(200);
      expect(genericBody.ok, item.tool).toBe(false);
      expect(genericBody.isError, item.tool).toBe(true);
      expect(genericBody.structuredContent?.code, item.tool).toBe("ARBITRARY_SHELL_DENIED");
    }
  });

  it("requires the owner bearer token for action calls", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/actions/agent-guide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const body = (await res.json()) as { ok: boolean; error: string };

    expect(res.status).toBe(401);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("Bearer token");
  });

  it("serves a public privacy notice for GPT Actions", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/privacy`);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(text).toContain("chatgpt2codex privacy notice");
    expect(text).toContain("Custom GPT Actions");
  });

  it("serves the OAuth owner-token prompt inside ChatGPT without frame blocking", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);

    const res = await fetch(url, { headers: { origin: "https://chatgpt.com" } });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'self' https://chatgpt.com https://chat.openai.com",
    );
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://chatgpt.com https://chat.openai.com",
    );
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(text).toContain("Connect ChatGPT To Codex");
    expect(text).toContain("Local approval");
    expect(text).toContain("Connector URL");
    expect(text).toContain("Owner token");
    expect(text).toContain('<form method="post" action="/authorize">');
    expect(text).toContain('name="owner_token" type="password"');
    expect(text).toContain('autocomplete="one-time-code"');
    expect(text).toContain('id="owner_token_toggle"');
    expect(text).toContain('aria-label="Show owner token"');
    expect(text).toContain('src="/assets/owner-token-toggle.js"');
    expect(text).not.toMatch(/Owner passw[o]rd/);
    expect(text).not.toContain("current-password");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");

    const scriptRes = await fetch(`${server.baseUrl}/assets/owner-token-toggle.js`);
    const script = await scriptRes.text();
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("application/javascript");
    expect(script).toContain('input.type = visible ? "text" : "password"');
  });

  it("serves OpenID discovery as an OAuth metadata compatibility alias", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/.well-known/openid-configuration`);
    const body = (await res.json()) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
      token_endpoint_auth_methods_supported?: string[];
    };

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(body.issuer).toBe(`${server.baseUrl}/`);
    expect(body.authorization_endpoint).toBe(`${server.baseUrl}/authorize`);
    expect(body.token_endpoint).toBe(`${server.baseUrl}/token`);
    expect(body.registration_endpoint).toBe(`${server.baseUrl}/register`);
    expect(body.token_endpoint_auth_methods_supported).toContain("none");
  });

  it("does not reject OAuth authorization pages with Origin not allowed", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);

    const res = await fetch(url, { headers: { origin: "chrome-extension://codex-test" } });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain("Owner token");
    expect(text).not.toContain("Origin not allowed");
  });

  it("localizes OAuth authorization pages from ui_locales", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);
    url.searchParams.set("ui_locales", "ko-KR en");

    const res = await fetch(url, { headers: { origin: "chrome-extension://codex-test" } });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain('lang="ko"');
    expect(text).toContain("로컬 승인");
    expect(text).toContain("소유자 토큰");
    expect(text).toContain("ChatGPT To Codex 승인");
  });

  it("accepts ChatGPT-origin OAuth form posts instead of blocking token entry", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);
    const pageRes = await fetch(url, { headers: { origin: "https://chatgpt.com" } });
    const page = await pageRes.text();
    const csrfToken = page.match(/name="csrf_token" value="([^"]+)"/)?.[1];

    expect(pageRes.status).toBe(200);
    expect(csrfToken).toBeTruthy();

    const body = new URLSearchParams(url.searchParams);
    body.set("csrf_token", String(csrfToken));
    body.set("owner_token", "wrong-owner-token");

    const res = await fetch(`${server.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        origin: "https://chatgpt.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      redirect: "manual",
    });
    const text = await res.text();

    expect(res.status).toBe(401);
    expect(text).toContain("The owner token was not accepted.");
  });

  it("accepts a valid owner token when the OAuth approval form csrf is stale", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);

    const pageRes = await fetch(url, { headers: { origin: "https://chatgpt.com" } });
    await pageRes.text();

    expect(pageRes.status).toBe(200);

    const body = new URLSearchParams(url.searchParams);
    body.set("csrf_token", "stale-csrf-token-after-app-restart");
    body.set("owner_token", OWNER_TOKEN);

    const res = await fetch(`${server.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        origin: "https://chatgpt.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      redirect: "manual",
    });
    const location = res.headers.get("location");
    const redirectUrl = new URL(location ?? "http://missing.invalid");

    expect(res.status).toBe(302);
    expect(redirectUrl.origin).toBe("https://chatgpt.com");
    expect(redirectUrl.searchParams.get("code")).toMatch(/^code-/);
    expect(redirectUrl.searchParams.get("state")).toBe("unit-test-state");
  });

  it("exchanges OAuth codes for public clients without a client_secret", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const verifier = randomPkceVerifier();
    const code = await authorizeWithOwnerToken(server.baseUrl, client, pkceChallenge(verifier));
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      code,
      code_verifier: verifier,
      resource: `${server.baseUrl}/mcp`,
    });

    const res = await fetch(`${server.baseUrl}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenBody.toString(),
    });
    const body = (await res.json()) as { access_token?: string; token_type?: string };

    expect(res.status).toBe(200);
    expect(body.token_type?.toLowerCase()).toBe("bearer");
    expect(body.access_token).toBeTruthy();
  });

  it("rejects OAuth token exchange when the PKCE verifier does not match", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;
    const client = await registerOAuthClient(server.baseUrl);
    const verifier = randomPkceVerifier();
    const code = await authorizeWithOwnerToken(server.baseUrl, client, pkceChallenge(verifier));
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      code,
      code_verifier: randomPkceVerifier(),
      resource: `${server.baseUrl}/mcp`,
    });

    const res = await fetch(`${server.baseUrl}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenBody.toString(),
    });

    expect(res.status).toBe(400);
  });

  it("still rejects untrusted browser origins for the MCP endpoint", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        origin: "https://not-chatgpt.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const body = (await res.json()) as { error?: { message?: string } };

    expect(res.status).toBe(403);
    expect(body.error?.message).toBe("Origin not allowed");
  });

  it("fires idle shutdown callback when no MCP session is active", async () => {
    const port = await getFreePort();
    let idleCount = 0;
    const ctx = makeCtx(stateDir, projectRoot);
    const idlePromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("idle shutdown did not fire")), 500);
      const running = createHttpServer(
        ctx,
        defaultHttpServerConfig({
          host: "127.0.0.1",
          port,
          publicUrl: `http://127.0.0.1:${port}`,
          idleShutdownMs: 20,
          onIdleTimeout: () => {
            idleCount++;
            clearTimeout(timeout);
            resolve();
          },
        }),
      );
      const server: Server = running.app.listen(port, "127.0.0.1");
      stop = async () => {
        await new Promise<void>((done, fail) => {
          server.close((err) => (err ? fail(err) : done()));
        });
        running.close();
      };
    });

    await idlePromise;
    expect(idleCount).toBe(1);
  });

  it("bridges action requests to registered MCP tools", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const guideRes = await postAction(server.baseUrl, "/actions/agent-guide", {});
    const guide = (await guideRes.json()) as {
      ok: boolean;
      text: string;
      toolCall?: { namespace?: string; ok?: boolean; requiredBeforeCoding?: boolean };
      structuredContent: { workflow?: string[]; toolAvailabilityGate?: { namespace?: string } };
    };

    expect(guideRes.status).toBe(200);
    expect(guide.ok).toBe(true);
    expect(guide.toolCall).toMatchObject({
      namespace: "ChatGPT_To_Codex",
      ok: true,
      requiredBeforeCoding: true,
    });
    expect(guide.structuredContent.toolAvailabilityGate?.namespace).toBe("ChatGPT_To_Codex");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("no chatgpt2codex work happened");
    expect(guide.text).toContain("chatgpt2codex can operate");
    expect(guide.structuredContent.workflow).toContain("workspace_list_projects or workspace_refresh_index");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("device-agnostic/mobile");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("goal_workflow");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("underlying goal_intake/goal_loop");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("Avoid broad context-pack calls");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("Remote project execution is disabled");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("Remote one-shot E2E is disabled");
    expect(guide.structuredContent.workflow?.join(" ")).not.toContain("e2e_start_server");
    expect(guide.structuredContent.workflow?.join(" ")).not.toContain("e2e_run_command");
    expect(guide.structuredContent.workflow?.join(" ")).not.toContain("local_shell_run");
    expect(guide.structuredContent.workflow?.join(" ")).toContain("Automatic visible-image capture");

    const selectRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "unit test",
    });
    const selected = (await selectRes.json()) as { ok: boolean; structuredContent: { lease?: Lease } };

    expect(selectRes.status).toBe(200);
    expect(selected.ok).toBe(true);
    expect(selected.structuredContent.lease?.projectId).toBe("proj");
    expect(selected.structuredContent.lease?.preset).toBe("read-only");

    const deniedWriteSelectRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "remote self-grant attempt",
      preset: "full-write",
    });
    const deniedWriteSelect = (await deniedWriteSelectRes.json()) as {
      ok: boolean;
      structuredContent: { code?: string };
    };
    expect(deniedWriteSelectRes.status).toBe(200);
    expect(deniedWriteSelect.ok).toBe(false);
    expect(deniedWriteSelect.structuredContent.code).toBe("PERMISSION_DENIED");

    const deniedGenericWriteRes = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "project_select",
      input: {
        projectId: "proj",
        reason: "generic remote self-grant attempt",
        preset: "full-write",
      },
    });
    const deniedGenericWrite = (await deniedGenericWriteRes.json()) as {
      ok: boolean;
      structuredContent: { code?: string };
    };
    expect(deniedGenericWriteRes.status).toBe(200);
    expect(deniedGenericWrite.ok).toBe(false);
    expect(deniedGenericWrite.structuredContent.code).toBe("PERMISSION_DENIED");

    const deniedCreateRes = await postAction(server.baseUrl, "/actions/file-create", {
      projectId: "proj",
      path: "blocked-before-opt-in.txt",
      content: "must not be written\n",
    });
    const deniedCreate = (await deniedCreateRes.json()) as {
      ok: boolean;
      structuredContent: { code?: string };
    };
    expect(deniedCreateRes.status).toBe(200);
    expect(deniedCreate.ok).toBe(false);
    expect(deniedCreate.structuredContent.code).toBe("PERMISSION_DENIED");
    await expect(fs.stat(path.join(projectRoot, "blocked-before-opt-in.txt"))).rejects.toThrow();

    process.env.CHATGPT2CODEX_REMOTE_WRITE = "1";

    const writeSelectRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "local operator opted in",
      preset: "full-write",
    });
    const writeSelected = (await writeSelectRes.json()) as {
      ok: boolean;
      structuredContent: { lease?: Lease };
    };
    expect(writeSelectRes.status).toBe(200);
    expect(writeSelected.ok).toBe(true);
    expect(writeSelected.structuredContent.lease?.preset).toBe("full-write");

    const createRes = await postAction(server.baseUrl, "/actions/file-create", {
      projectId: "proj",
      path: "direct-action.txt",
      content: "written by action\n",
    });
    const created = (await createRes.json()) as { ok: boolean; structuredContent: { path?: string } };

    expect(createRes.status).toBe(200);
    expect(created.ok).toBe(true);
    expect(created.structuredContent.path).toBe("direct-action.txt");
    await expect(fs.readFile(path.join(projectRoot, "direct-action.txt"), "utf8")).resolves.toBe("written by action\n");

    const proxyRes = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "file_create",
      input: {
        projectId: "proj",
        path: "proxy-action.txt",
        content: "written by call-tool\n",
      },
    });
    const proxied = (await proxyRes.json()) as {
      ok: boolean;
      tool: string;
      toolCall?: { namespace?: string; tool?: string; ok?: boolean };
      structuredContent: { path?: string; chatgpt2codexToolCall?: { namespace?: string; tool?: string; ok?: boolean } };
    };

    expect(proxyRes.status).toBe(200);
    expect(proxied.ok).toBe(true);
    expect(proxied.tool).toBe("file_create");
    expect(proxied.toolCall).toMatchObject({ namespace: "ChatGPT_To_Codex", tool: "file_create", ok: true });
    expect(proxied.structuredContent.chatgpt2codexToolCall).toMatchObject({
      namespace: "ChatGPT_To_Codex",
      tool: "file_create",
      ok: true,
    });
    expect(proxied.structuredContent.path).toBe("proxy-action.txt");
    await expect(fs.readFile(path.join(projectRoot, "proxy-action.txt"), "utf8")).resolves.toBe("written by call-tool\n");
  });

  it("rejects preset=control through the action bridge (non-blocking gap #2) on both call-tool and the project-select route", async () => {
    const ctx = makeCtx(stateDir, projectRoot);
    const server = await startApp(ctx);
    stop = server.stop;

    const bridgeRes = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "project_select",
      input: { projectId: "proj", reason: "remote attempt", preset: "control" },
    });
    const bridgeBody = (await bridgeRes.json()) as { ok: boolean; structuredContent: { code?: string } };
    expect(bridgeRes.status).toBe(200);
    expect(bridgeBody.ok).toBe(false);
    expect(bridgeBody.structuredContent.code).toBe("PERMISSION_DENIED");

    const routeRes = await postAction(server.baseUrl, "/actions/project-select", {
      projectId: "proj",
      reason: "remote attempt via route",
      preset: "control",
    });
    const routeBody = (await routeRes.json()) as { ok: boolean; structuredContent: { code?: string } };
    expect(routeRes.status).toBe(200);
    expect(routeBody.ok).toBe(false);
    expect(routeBody.structuredContent.code).toBe("PERMISSION_DENIED");

    // Neither attempt actually granted a control lease / cleared a kill.
    const session = (await ctx.store.getSession()) as { lease?: { preset?: string } | null } | null;
    expect(session?.lease?.preset ?? null).not.toBe("control");

    // Omitting preset is fail-closed to read-only. Explicit full-write is
    // rejected unless the local operator has opted in with
    // CHATGPT2CODEX_REMOTE_WRITE=1.
    const defaultedRes = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "project_select",
      input: { projectId: "proj", reason: "default preset" },
    });
    const defaulted = (await defaultedRes.json()) as { ok: boolean; structuredContent: { lease?: Lease } };
    expect(defaulted.ok).toBe(true);
    expect(defaulted.structuredContent.lease?.preset).toBe("read-only");

    const explicitFullWriteRes = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "project_select",
      input: { projectId: "proj", reason: "explicit full-write", preset: "full-write" },
    });
    const explicitFullWrite = (await explicitFullWriteRes.json()) as {
      ok: boolean;
      structuredContent: { code?: string };
    };
    expect(explicitFullWrite.ok).toBe(false);
    expect(explicitFullWrite.structuredContent.code).toBe("PERMISSION_DENIED");
  });

  it("re-validates the registered tool's zod inputSchema on the generic call-tool bridge (bypasses the MCP SDK's normal validation otherwise)", async () => {
    // callRegisteredTool fetches the raw registered handler directly,
    // bypassing the MCP SDK's tools/call path where zod inputSchema (ranges,
    // enums, refine, min/max) is normally enforced. Without re-validating,
    // an out-of-schema numeric value — here e2e_open_url_screenshot's
    // waitMs: z.number().int().min(0).max(30_000) — would reach the tool
    // handler unchecked. This exercises the exact bridge/callRegisteredTool
    // codepath (not the tool's own internal logic), so no project lease or
    // real local URL needs to succeed for this assertion: rejection must
    // happen before the handler ever runs.
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await postAction(server.baseUrl, "/actions/call-tool", {
      toolName: "e2e_open_url_screenshot",
      input: {
        projectId: "proj",
        url: "http://127.0.0.1:1/",
        waitMs: 999_999, // exceeds max(30_000)
      },
    });
    const body = (await res.json()) as { ok: boolean; structuredContent?: { code?: string; error?: string } };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.structuredContent?.code).toBe("INVALID_INPUT");
    expect(body.structuredContent?.error ?? "").toContain("waitMs");
  });

  it("re-validates zod inputSchema on the per-route action bridge too (not just /actions/call-tool)", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await postAction(server.baseUrl, "/actions/e2e-open-url-screenshot", {
      projectId: "proj",
      url: "http://127.0.0.1:1/",
      waitMs: 999_999,
    });
    const body = (await res.json()) as { ok: boolean; structuredContent?: { code?: string } };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.structuredContent?.code).toBe("INVALID_INPUT");
  });

  describe("owner-token brute-force lockout (SR-05) cannot be bypassed by omitting csrf_token", () => {
    it("counts a wrong owner_token toward the lockout even when csrf_token is omitted entirely", async () => {
      // Before the fix: with csrf_token omitted and owner_token wrong, the
      // handler took the (!csrfAccepted && !ownerTokenAccepted) branch and
      // returned 403 WITHOUT ever calling loginAttempts.recordFailure — so
      // this exact request shape could be repeated forever with no lockout
      // and no audit trail. After the fix, a *submitted* (not merely
      // omitted) wrong token is always accounted for. Prove it by tripping
      // the lockout purely with csrf-omitted wrong-token attempts, then
      // showing even the *correct* token is refused (429) once locked out.
      const server = await startApp(makeCtx(stateDir, projectRoot));
      stop = server.stop;
      const client = await registerOAuthClient(server.baseUrl);
      const url = authorizeUrl(server.baseUrl, client.clientId, client.redirectUri);

      const MAX_ATTEMPTS_BEFORE_BACKOFF = 5;
      for (let i = 0; i < MAX_ATTEMPTS_BEFORE_BACKOFF; i++) {
        const body = new URLSearchParams(url.searchParams);
        // csrf_token intentionally omitted.
        body.set("owner_token", `wrong-owner-token-${i}`);

        const res = await fetch(`${server.baseUrl}/authorize`, {
          method: "POST",
          headers: { origin: "https://chatgpt.com", "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          redirect: "manual",
        });
        // Not yet locked out — each of these is a plain rejected attempt.
        expect(res.status).toBe(403);
      }

      const finalBody = new URLSearchParams(url.searchParams);
      finalBody.set("csrf_token", "irrelevant-because-locked-out");
      finalBody.set("owner_token", OWNER_TOKEN); // the genuinely correct token
      const finalRes = await fetch(`${server.baseUrl}/authorize`, {
        method: "POST",
        headers: { origin: "https://chatgpt.com", "content-type": "application/x-www-form-urlencoded" },
        body: finalBody.toString(),
        redirect: "manual",
      });

      // If the csrf-omitted wrong-token attempts above had been silently
      // swallowed (the pre-fix bypass), the lockout counter would still be
      // at 0 and this correct-token request would succeed (302). Getting
      // 429 here proves those attempts were counted.
      expect(finalRes.status).toBe(429);
    });
  });

  describe("CHATGPT2CODEX_CONTROL_CHATGPT exposure on the generic action bridge", () => {
    afterEach(() => {
      delete process.env.CHATGPT2CODEX_CONTROL_CHATGPT;
    });

    it("still blocks control tools on /actions/call-tool by default (flag unset)", async () => {
      const server = await startApp(makeCtx(stateDir, projectRoot));
      stop = server.stop;

      const res = await postAction(server.baseUrl, "/actions/call-tool", {
        toolName: "computer_action_status",
        input: {},
      });
      const body = (await res.json()) as { ok: boolean; structuredContent?: { code?: string } };
      expect(body.ok).toBe(false);
      expect(body.structuredContent?.code).toBe("PERMISSION_DENIED");
    });

    it("allows control tools on /actions/call-tool once CHATGPT2CODEX_CONTROL_CHATGPT=1, but still rejects preset=control on project_select", async () => {
      process.env.CHATGPT2CODEX_CONTROL_CHATGPT = "1";
      const server = await startApp(makeCtx(stateDir, projectRoot));
      stop = server.stop;

      // A real control lease isn't granted through this bridge (preset=control
      // stays blocked below), so this reaches the tool handler and fails on
      // the lease check itself — proof it's no longer blocked by
      // CONTROL_TOOL_NAMES specifically.
      const res = await postAction(server.baseUrl, "/actions/call-tool", {
        toolName: "computer_action_status",
        input: {},
      });
      const body = (await res.json()) as { ok: boolean; structuredContent?: { code?: string } };
      expect(body.ok).toBe(false);
      expect(body.structuredContent?.code).toBe("PROJECT_NOT_SELECTED");

      const bridgeRes = await postAction(server.baseUrl, "/actions/call-tool", {
        toolName: "project_select",
        input: { projectId: "proj", reason: "remote attempt while exposed", preset: "control" },
      });
      const bridgeBody = (await bridgeRes.json()) as { ok: boolean; structuredContent: { code?: string } };
      expect(bridgeBody.ok).toBe(false);
      expect(bridgeBody.structuredContent.code).toBe("PERMISSION_DENIED");
    });
  });

  it("acknowledges broad goals quickly with next action guidance", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const res = await postAction(server.baseUrl, "/actions/goal-intake", {
      goal: "/goal deep research and implement safely",
      projectId: "proj",
      urgency: "fast",
    });
    const body = (await res.json()) as {
      ok: boolean;
      text: string;
      structuredContent: { goalId?: string; nextActions?: string[]; timeoutGuidance?: string };
    };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.text).toContain("Continue with the next chatgpt2codex tool call now");
    expect(body.structuredContent.goalId).toMatch(/^goal-/);
    expect(body.structuredContent.nextActions?.join(" ")).toContain("project_select");
    expect(body.structuredContent.timeoutGuidance).toContain("intentionally fast");
    await expect(fs.readdir(path.join(stateDir, "goals"))).resolves.toHaveLength(1);
  });

  it("keeps a local coding loop moving across action turns", async () => {
    const server = await startApp(makeCtx(stateDir, projectRoot));
    stop = server.stop;

    const firstRes = await postAction(server.baseUrl, "/actions/goal-loop", {
      goal: "/goal implement and verify a focused change",
      projectId: "proj",
      maxTurns: 3,
    });
    const first = (await firstRes.json()) as {
      ok: boolean;
      text: string;
      structuredContent: { loopId?: string; turn?: number; remainingTurns?: number; nextActions?: string[] };
    };

    expect(firstRes.status).toBe(200);
    expect(first.ok).toBe(true);
    expect(first.text).toContain("Execute the next action batch now");
    expect(first.structuredContent.loopId).toMatch(/^loop-/);
    expect(first.structuredContent.turn).toBe(1);
    expect(first.structuredContent.remainingTurns).toBe(2);
    expect(first.structuredContent.nextActions?.join(" ")).toContain("goal_loop again");

    const secondRes = await postAction(server.baseUrl, "/actions/goal-loop", {
      loopId: first.structuredContent.loopId,
      projectId: "proj",
      maxTurns: 3,
      lastResult: "read rules and selected project",
    });
    const second = (await secondRes.json()) as { ok: boolean; structuredContent: { turn?: number } };

    expect(secondRes.status).toBe(200);
    expect(second.ok).toBe(true);
    expect(second.structuredContent.turn).toBe(2);
    const loopFile = path.join(stateDir, "goals", `${first.structuredContent.loopId}.loop.json`);
    const loopState = JSON.parse(await fs.readFile(loopFile, "utf8")) as { turns?: unknown[] };
    expect(loopState.turns).toHaveLength(2);
  });
});
