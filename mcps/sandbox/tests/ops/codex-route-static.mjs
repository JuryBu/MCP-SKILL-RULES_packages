import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as route from "../../src/tools/codex-route.ts";

const examples = JSON.parse(readFileSync(new URL("./fixtures/codex-route.json", import.meta.url), "utf8"));

test("only the selected Responses provider determines the destination", () => {
    for (const [label, config, override, port] of examples.routes) {
        assert.equal(route.selectedPort(config, override ?? undefined) ?? null, port, label);
    }
});

test("a project layer is neutral only if every field is understood", () => {
    for (const [label, config, neutral] of examples.projects) {
        assert.equal(route.neutralProject(config), neutral, label);
    }
});

test("a port alone never proves a managed desktop listener", () => {
    const home = path.resolve("example", "home");
    const root = path.resolve("example", "state");
    const state = path.join(root, "test-state");
    const configPath = path.join(state, "inner-managed-profile.json");
    const runtimePath = path.join(state, "managed-runtime.json");
    const now = () => Date.parse("2021-02-03T04:05:08.000Z");
    for (const [label, group, field, value, expected] of examples.listeners) {
        const common = { schemaVersion: 1, ownerId: "example", nativeSourceId: "desktop" };
        const profile = {
            ...common, mode: "production", codexHome: home, outerStateRoot: root, stateRoot: state,
            innerPort: 32123, ports: { inner: 32123 }, managedStatePath: runtimePath,
        };
        const live = {
            ...common, state: "running", healthy: true, livenessAt: "2021-02-03T04:05:07.000Z", pid: 100,
            front: { pid: 100, host: "127.0.0.1", port: 32123, listening: true },
            coordinator: { running: true, nativeHealthy: true },
            innerEndpoint: { host: "127.0.0.1", port: 32123 }, nativeSource: { healthy: true },
        };
        if (group === "profile") profile[field] = value;
        const body = JSON.stringify(profile);
        const startup = {
            schemaVersion: 1, enabled: true, innerManagedProfilePath: configPath,
            innerManagedProfileSha256: createHash("sha256").update(body).digest("hex"),
        };
        if (group !== "profile") {
            const section = { startup, live }[group] ?? live[group];
            section[field] = value;
        }
        const files = new Map([
            [path.join(root, "codex-outer-runtime-startup.json"), JSON.stringify(startup)],
            [configPath, body], [runtimePath, JSON.stringify(live)],
        ]);
        assert.equal(route.desktopListener(32123, home, root, now, file => files.get(file)), expected, label);
        assert.equal(route.desktopListener(32124, home, root, now, file => files.get(file)), false, label);
    }
});

test("terminal diagnostics preserve the old code; success and forced stops take precedence", () => {
    assert.equal(route.routeMismatch.retryable, false);
    assert.equal(route.routeMismatch.code, "codex_route_mismatch");
    assert.deepEqual(route.routeMismatch.extra, { commandStarted: false, mayHaveStarted: false });
    for (const [label, exitCode, interrupted, stderr, kind, prior] of examples.exits) {
        const result = route.diagnoseExit(exitCode, interrupted, stderr);
        assert.equal(result?.classification ?? null, kind, label);
        if (result) {
            assert.equal(result.code, "codex_execution_failed", label);
            assert.equal(result.retryable, false, label);
            assert.equal(result.priorWebSocket503, prior, label);
            assert.doesNotMatch(result.message, /https?:|32123|example\.invalid/u);
        }
    }
});

test("full decision reads only the fixture tree, including project and system layers", context => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "sandbox-route-"));
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, ".codex");
    const job = path.join(root, "nested", "work");
    const project = path.join(root, "nested", ".codex");
    const data = path.join(root, ".codex-toolkit", "napcat-mcp");
    const state = path.join(data, "state");
    const folder = path.join(state, "test");
    const system = path.join(root, "admin");
    const policy = path.join(system, "OpenAI", "Codex");
    for (const dir of [home, job, project, folder, policy]) fs.mkdirSync(dir, { recursive: true });
    const config = path.join(home, "config.toml");
    const layer = path.join(project, "config.toml");
    const startup = path.join(state, "codex-outer-runtime-startup.json");
    const profile = path.join(folder, "inner-managed-profile.json");
    const live = path.join(folder, "managed-runtime.json");
    const env = { ProgramData: system, CODEX_HOME: "", CODEX_TOOLKIT_NAPCAT_DATA_ROOT: "" };
    const win = process.platform === "win32";
    const spell = file => win ? file.toUpperCase().replaceAll("\\", "/") : file;
    const inspect = (overrides = {}, option) => route.wouldMisroute(spell(job), option, { ...env, ...overrides }, root,
        [spell(job), spell(path.dirname(job)), spell(root)]);
    const id = { schemaVersion: 1, ownerId: "unit", nativeSourceId: "example" };
    const front = { host: "127.0.0.1", port: 32123, pid: 50, listening: true };
    const body = JSON.stringify({ ...id, mode: "production", codexHome: spell(home), outerStateRoot: spell(state),
        stateRoot: folder, innerPort: front.port, ports: { inner: front.port }, managedStatePath: spell(live) });
    const setup = { schemaVersion: 1, enabled: true, innerManagedProfilePath: spell(profile),
        innerManagedProfileSha256: createHash("sha256").update(body).digest("hex") };
    const active = JSON.stringify({ ...id, front, pid: front.pid, state: "running", healthy: true,
        livenessAt: new Date().toISOString(), innerEndpoint: front, nativeSource: { healthy: true },
        coordinator: { running: true, nativeHealthy: true } });
    fs.writeFileSync(config, examples.routes[0][1]);
    fs.writeFileSync(startup, JSON.stringify(setup));
    fs.writeFileSync(profile, body);
    fs.writeFileSync(live, active);
    fs.writeFileSync(layer, examples.projects[3][1]);
    assert.equal(inspect(), true);
    assert.equal(inspect({}, "model_provider=missing"), false);
    for (const key of examples.environment) assert.equal(inspect({ [key]: "specified" }), false, key);
    const read = fs.readSync;
    const short = context.mock.method(fs, "readSync", (fd, buffer, offset, length, position) =>
        read(fd, buffer, offset, Math.min(length, 19), position));
    try {
        assert.equal(inspect(), true);
        assert.ok(short.mock.callCount() > 4);
    } finally {
        short.mock.restore();
    }
    for (const name of ["managed_config.toml", "requirements.toml"]) {
        const file = path.join(policy, name);
        fs.writeFileSync(file, "");
        assert.equal(inspect(), false, name);
        fs.unlinkSync(file);
    }
    for (const bad of ["model_provider='direct'", "[profiles.other]", " ".repeat(65537)]) {
        fs.writeFileSync(layer, bad);
        assert.equal(inspect(), false);
    }
    fs.unlinkSync(layer);
    assert.equal(inspect(), true);
    fs.writeFileSync(live, "{");
    assert.equal(inspect(), false);
    assert.equal(route.desktopListener(32123, home, state), false);
    fs.writeFileSync(live, active);
    for (const invalid of ["../test", "/test/inner-managed-profile.json", "\\test\\inner-managed-profile.json",
        profile + ":suffix", path.join(state + "-other", "inner-managed-profile.json")]) {
        fs.writeFileSync(startup, JSON.stringify({ ...setup, innerManagedProfilePath: invalid }));
        assert.equal(inspect(), false);
    }
    fs.writeFileSync(startup, JSON.stringify(setup));
    const linked = path.join(root, "alias");
    fs.symlinkSync(folder, linked, win ? "junction" : "dir");
    assert.equal(route.wouldMisroute(linked, undefined, env, root, [linked]), false);
    assert.equal(inspect(), true);
});
