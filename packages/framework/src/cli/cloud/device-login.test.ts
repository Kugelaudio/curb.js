import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { logout, pkceChallenge } from "./auth.js";
import { ensureCredentials, projectKeysPath, readCredentials, readProjectKeys, writeCredentials } from "./credentials.js";
import {
  completePendingLogin,
  DeviceLoginUnavailable,
  deviceLogin,
  finishPendingLoginBeforeRun,
  pendingLoginPath,
  readPendingLogin,
  remoteLoginReason,
} from "./device-login.js";
import { type FakeCloud, fakeCredentials, type RecordedRequest, startFakeCloud } from "./fake-cloud.test-support.js";
import { readLink } from "./link.js";

let cloud: FakeCloud;
let dir: string;
let path: string;

beforeEach(async () => {
  cloud = await startFakeCloud();
  dir = mkdtempSync(join(tmpdir(), "curb-device-"));
  path = join(dir, "curb", "credentials.json");
});

afterEach(async () => {
  await cloud.close();
  rmSync(dir, { recursive: true, force: true });
});

const KEY = {
  api_key: "sk-kug-proj_never-printed",
  key_id: 7,
  org_id: "org_pub_acme",
  org_name: "Acme",
  project_id: "prj_pub_voice",
  project_name: "Voice",
};

/**
 * The web's two device routes, holding the server half: one device code, approved (or denied)
 * when the test says so, exchanged once and only with the verifier whose S256 matches the
 * challenge it was issued for.
 */
function deviceWeb(options: { interval?: number; expiresIn?: number; key?: boolean; envelope?: "error" | "error_code" } = {}) {
  const web = {
    challenge: "",
    issued: 0,
    state: "pending" as "pending" | "approved" | "denied" | "redeemed",
    slowDownOnce: false,
    polls: 0,
    started: undefined as Record<string, unknown> | undefined,
    pendingFileAtFirstPoll: undefined as { mode: number; deviceCode: string } | undefined,
    /** Runs as each poll arrives, before it is answered. */
    onPoll: undefined as (() => void) | undefined,
  };
  const refuse = (code: string) => ({
    status: 400,
    body: options.envelope === "error" ? { error: code, error_description: code } : { error: `RFC ${code}`, error_code: code },
  });
  cloud.route("POST /api/cli/device", (request) => {
    web.started = request.json() as Record<string, unknown>;
    web.challenge = String(web.started.code_challenge);
    web.issued += 1;
    return {
      body: {
        device_code: `device-${web.issued}`,
        user_code: `ABCD-EFG${web.issued}`,
        verification_uri: `${cloud.url}/cli/device`,
        verification_uri_complete: `${cloud.url}/cli/device?code=ABCD-EFG${web.issued}`,
        expires_in: options.expiresIn ?? 600,
        interval: options.interval ?? 0,
      },
    };
  });
  cloud.route("POST /api/cli/device/token", (request: RecordedRequest) => {
    web.polls += 1;
    web.onPoll?.();
    if (web.polls === 1 && existsSync(pendingLoginPath(path))) {
      web.pendingFileAtFirstPoll = {
        mode: statSync(pendingLoginPath(path)).mode & 0o777,
        deviceCode: readPendingLogin(pendingLoginPath(path))?.deviceCode ?? "",
      };
    }
    const { device_code, code_verifier } = request.json() as { device_code: string; code_verifier: string };
    if (device_code !== `device-${web.issued}`) return refuse("invalid_grant");
    if (web.slowDownOnce) {
      web.slowDownOnce = false;
      return refuse("slow_down");
    }
    if (web.state === "pending") return refuse("authorization_pending");
    if (web.state === "denied") return refuse("access_denied");
    if (web.state === "redeemed") return refuse("expired_token");
    if (pkceChallenge(code_verifier) !== web.challenge) return refuse("invalid_grant");
    web.state = "redeemed";
    return {
      body: {
        ...(options.key ? KEY : {}),
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: 2_000_000_000,
        supabaseUrl: cloud.url,
        supabaseAnonKey: "anon-key",
        platformApiUrl: `${cloud.url}/`,
        webUrl: cloud.url,
        user: { id: "user-1", email: "dev@example.com" },
      },
    };
  });
  return web;
}

/** A Curb project the sign-in starts in, which gets the key and the link. */
function curbProject(): string {
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { curb: "npm:curb.js@1.0.0" } }));
  return root;
}

const killed = () => Promise.reject(new Error("process stopped"));

describe("remoteLoginReason", () => {
  const none = () => false;

  it.each([
    [{ SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22", DISPLAY: ":0" }, "darwin", "mac", /SSH/],
    [{ SSH_TTY: "/dev/pts/0" }, "darwin", "mac", /SSH/],
    [{ CODESPACES: "true", DISPLAY: ":0" }, "linux", "codespace", /Codespace/],
    [{ CLOUD_SHELL: "true", DISPLAY: ":0" }, "linux", "shell", /cloud shell/],
    [{ CLAUDE_CODE_REMOTE: "true", DISPLAY: ":0" }, "linux", "box", /remote Claude Code/],
    [{ DISPLAY: ":0" }, "linux", "vm", /remote VM/],
    [{}, "linux", "box", /no display/],
  ] as const)("finds %o on %s (%s) remote", (env, platform, host, reason) => {
    expect(remoteLoginReason(env, platform, host, none)).toMatch(reason);
  });

  it("finds a container by /.dockerenv", () => {
    expect(remoteLoginReason({ DISPLAY: ":0" }, "linux", "box", (file) => file === "/.dockerenv")).toMatch(/container/);
  });

  it.each([
    [{}, "darwin", "Studio-Mac"],
    [{}, "win32", "DESKTOP-1"],
    [{ DISPLAY: ":0" }, "linux", "workstation"],
    [{ WAYLAND_DISPLAY: "wayland-0" }, "linux", "workstation"],
    [{ SSH_CONNECTION: "  " }, "darwin", "Studio-Mac"],
  ] as const)("keeps the loopback sign-in on a local desktop: %o on %s", (env, platform, host) => {
    expect(remoteLoginReason(env, platform, host, none)).toBeNull();
  });
});

describe("curb login --device", () => {
  it("saves the pending sign-in 0600 before polling, prints the link and the code, and stores the login once approved", async () => {
    const web = deviceWeb();
    const lines: string[] = [];
    let polls = 0;

    const { credentials, lines: finished } = await deviceLogin({
      webUrl: cloud.url,
      path,
      log: (line) => lines.push(line),
      deviceName: "vm",
      sleep: async () => {
        // The person approves after two polls.
        if (++polls === 2) web.state = "approved";
      },
    });

    expect(web.started).toEqual({ code_challenge: web.challenge, code_challenge_method: "S256", device_name: "vm", project_key: false });
    expect(web.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(web.pendingFileAtFirstPoll?.deviceCode).toBe("device-1");
    if (process.platform !== "win32") expect(web.pendingFileAtFirstPoll?.mode).toBe(0o600);
    expect(lines).toContain(`  ${cloud.url}/cli/device?code=ABCD-EFG1`);
    expect(lines).toContain(`Or go to ${cloud.url}/cli/device and enter ABCD-EFG1.`);
    expect(lines.join("\n")).not.toContain("127.0.0.1:0");
    expect(credentials.platformApiUrl).toBe(cloud.url);
    expect(readCredentials(path)?.user.email).toBe("dev@example.com");
    expect(existsSync(pendingLoginPath(path))).toBe(false);
    expect(finished.at(-1)).toMatch(/^Signed in as dev@example.com/);
  });

  it("opens the pre-filled link when it is given a browser", async () => {
    const web = deviceWeb();
    const opened: string[] = [];
    web.state = "approved";

    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, open: (url) => opened.push(url), sleep: async () => {} });

    expect(opened).toEqual([`${cloud.url}/cli/device?code=ABCD-EFG1`]);
  });

  it("in a Curb project, stores the project key and the link, and never prints the key", async () => {
    const web = deviceWeb({ key: true });
    web.state = "approved";
    const root = curbProject();
    const lines: string[] = [];

    const outcome = await deviceLogin({
      webUrl: cloud.url, path, log: (line) => lines.push(line), requestProjectKey: true, projectRoot: root, sleep: async () => {},
    });

    expect(web.started?.project_key).toBe(true);
    expect(readProjectKeys(projectKeysPath(path))[KEY.project_id]?.apiKey).toBe(KEY.api_key);
    expect(readLink(root)).toMatchObject({ projectId: KEY.project_id, orgId: KEY.org_id });
    expect(outcome.lines.at(-1)).toBe("Signed in as dev@example.com for Acme / Voice. This project runs on your login; there is no key to copy.");
    expect([...lines, ...outcome.lines].join("\n")).not.toContain("never-printed");
  });

  it("waits longer after slow_down", async () => {
    const web = deviceWeb({ interval: 2 });
    web.slowDownOnce = true;
    const waits: number[] = [];

    await deviceLogin({
      webUrl: cloud.url, path, log: () => {},
      sleep: async (ms) => {
        waits.push(ms);
        if (waits.length === 2) web.state = "approved";
      },
    });

    expect(waits).toEqual([7000, 7000]);
  });

  it("reads the RFC 8628 code from `error` as well as from `error_code`", async () => {
    const web = deviceWeb({ envelope: "error" });
    let polls = 0;

    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: async () => { if (++polls === 1) web.state = "approved"; } });

    expect(readCredentials(path)).not.toBeNull();
  });

  it("fails clearly when the person denies it, and forgets the pending sign-in", async () => {
    const web = deviceWeb();
    web.state = "denied";

    await expect(deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: async () => {} })).rejects.toThrow(
      "Sign-in was cancelled in the browser. Run `npx curb login` to start again.",
    );
    expect(existsSync(pendingLoginPath(path))).toBe(false);
    expect(readCredentials(path)).toBeNull();
  });

  it("fails clearly when the code expires, on the server's word or the clock's", async () => {
    const web = deviceWeb();
    web.state = "redeemed";
    await expect(deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: async () => {} })).rejects.toThrow(/sign-in code expired/);

    deviceWeb({ expiresIn: 60 });
    let clock = 1_000;
    await expect(
      deviceLogin({ webUrl: cloud.url, path, log: () => {}, now: () => clock, sleep: async () => { clock += 61; } }),
    ).rejects.toThrow(/sign-in code expired/);
    expect(existsSync(pendingLoginPath(path))).toBe(false);
  });

  it("says a web without sign-in with a code is one (404), so curb login can fall back", async () => {
    const error = await deviceLogin({ webUrl: cloud.url, path, log: () => {} }).then(() => null, (caught: Error) => caught);

    expect(error).toBeInstanceOf(DeviceLoginUnavailable);
    expect(error?.message).toMatch(/does not offer sign-in with a code yet \(HTTP 404\)/);
    expect(error?.message).toContain("KUGELAUDIO_API_KEY");
    expect(existsSync(pendingLoginPath(path))).toBe(false);
  });

  it("names the network, its allowlist and the MCP connector when a proxy answers 403", async () => {
    cloud.route("POST /api/cli/device", { status: 403 });

    const error = await deviceLogin({ webUrl: cloud.url, path, log: () => {} }).then(() => null, (caught: Error) => caught);

    expect(error).not.toBeInstanceOf(DeviceLoginUnavailable);
    expect(error?.message).toMatch(/cannot reach .* \(HTTP 403 from the network, not from KugelAudio\)/);
    expect(error?.message).toContain("Allow 127.0.0.1:");
    expect(error?.message).toContain("KugelAudio MCP connector");
  });

  it("passes on a 403 the web itself answered", async () => {
    cloud.route("POST /api/cli/device", { status: 403, body: { error: "Too many sign-ins from this address.", error_code: "rate_limited" } });

    await expect(deviceLogin({ webUrl: cloud.url, path, log: () => {} })).rejects.toThrow(/Too many sign-ins from this address\. \(HTTP 403, rate_limited\)/);
  });

  it("names the network when the web cannot be reached at all", async () => {
    const closed = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });

    await expect(deviceLogin({ webUrl: `http://127.0.0.1:${closed}`, path, log: () => {} })).rejects.toThrow(/cannot reach .*the network here may block it/);
  });
});

describe("a device sign-in whose curb login was stopped", () => {
  /** Starts a sign-in and stops the process at its first wait, as a coding agent's sandbox does at the end of a turn. */
  async function stoppedLogin(options: { root?: string } = {}) {
    const web = deviceWeb({ key: options.root !== undefined });
    const stopped = await deviceLogin({
      webUrl: cloud.url, path, log: () => {}, sleep: killed,
      ...(options.root ? { requestProjectKey: true, projectRoot: options.root } : {}),
    }).then(() => null, (error: Error) => error);
    expect(stopped?.message).toBe("process stopped");
    expect(readPendingLogin(pendingLoginPath(path))?.deviceCode).toBe("device-1");
    return web;
  }

  it("is finished by the next curb login with the same code, without asking for a new one", async () => {
    const web = await stoppedLogin();
    web.state = "approved";
    const lines: string[] = [];

    const { lines: finished } = await deviceLogin({ webUrl: cloud.url, path, log: (line) => lines.push(line), sleep: killed });

    expect(web.issued).toBe(1);
    expect(lines).toEqual(["Picking up the sign-in started earlier (code ABCD-EFG1)."]);
    expect(finished.at(-1)).toMatch(/^Signed in as dev@example.com/);
    expect(existsSync(pendingLoginPath(path))).toBe(false);
  });

  it("is waited for again by the next curb login, which prints the same code", async () => {
    const web = await stoppedLogin();
    const lines: string[] = [];

    await deviceLogin({ webUrl: cloud.url, path, log: (line) => lines.push(line), sleep: async () => { web.state = "approved"; } });

    expect(web.issued).toBe(1);
    expect(lines).toContain(`  ${cloud.url}/cli/device?code=ABCD-EFG1`);
    expect(readCredentials(path)).not.toBeNull();
  });

  it("is replaced by a new one when the person denied it meanwhile", async () => {
    const web = await stoppedLogin();
    web.state = "denied";
    const lines: string[] = [];

    await deviceLogin({ webUrl: cloud.url, path, log: (line) => lines.push(line), sleep: async () => { web.state = "approved"; } }).catch(() => {});

    expect(web.issued).toBe(2);
    expect(lines).toContain("That sign-in was cancelled in the browser; starting a new one.");
  });

  it("is finished by curb deploy (ensureCredentials), with the project's key and link", async () => {
    const root = curbProject();
    const web = await stoppedLogin({ root });
    web.state = "approved";
    const lines: string[] = [];

    const credentials = await ensureCredentials(path, undefined, (line) => lines.push(line));

    expect(credentials.user.email).toBe("dev@example.com");
    expect(existsSync(pendingLoginPath(path))).toBe(false);
    expect(readProjectKeys(projectKeysPath(path))[KEY.project_id]?.apiKey).toBe(KEY.api_key);
    expect(readLink(root)?.projectId).toBe(KEY.project_id);
    expect(lines.at(-1)).toMatch(/^Signed in as dev@example.com for Acme \/ Voice/);
  });

  it("makes curb deploy say where to approve it while it waits and nobody is signed in", async () => {
    await stoppedLogin();

    await expect(ensureCredentials(path, undefined, () => {})).rejects.toThrow(
      `open ${cloud.url}/cli/device?code=ABCD-EFG1 and approve the code ABCD-EFG1, then run this command again`,
    );
    expect(existsSync(pendingLoginPath(path))).toBe(true);
  });

  it("lets curb deploy run on the earlier login while it waits, with a note", async () => {
    await stoppedLogin();
    writeCredentials(fakeCredentials(cloud.url, { accessToken: "earlier" }), path);
    const lines: string[] = [];

    expect((await ensureCredentials(path, undefined, (line) => lines.push(line))).accessToken).toBe("earlier");
    expect(lines[0]).toMatch(/^Note: .*Until then this runs on the earlier login\.$/);
  });

  it("makes curb deploy say so when it was denied and nobody is signed in", async () => {
    const web = await stoppedLogin();
    web.state = "denied";

    await expect(ensureCredentials(path, undefined, () => {})).rejects.toThrow(/cancelled in the browser/);
    expect(existsSync(pendingLoginPath(path))).toBe(false);
  });

  it("is finished before curb check and curb voices prepare the project, and never fails them", async () => {
    const web = await stoppedLogin();
    const lines: string[] = [];

    await finishPendingLoginBeforeRun({ path, log: (line) => lines.push(line) });
    expect(lines[0]).toMatch(/is waiting for approval: open .*ABCD-EFG1/);

    web.state = "approved";
    await finishPendingLoginBeforeRun({ path, log: (line) => lines.push(line) });
    expect(lines.at(-1)).toMatch(/^Signed in as dev@example.com/);
    expect(readCredentials(path)).not.toBeNull();

    // A web that cannot be reached is a note, not a failed check.
    const unreachable = { ...readPendingLoginOf(web), webUrl: "http://127.0.0.1:9" };
    writeFileSync(pendingLoginPath(path), JSON.stringify(unreachable));
    await expect(finishPendingLoginBeforeRun({ path, log: (line) => lines.push(line) })).resolves.toBeUndefined();
    expect(lines.at(-1)).toMatch(/^Note: Could not reach http:\/\/127\.0\.0\.1:9/);
    expect(existsSync(pendingLoginPath(path))).toBe(true);
  });

  /** A pending sign-in as the file holds it, for the device code `web` issued last. */
  function readPendingLoginOf(web: { issued: number }) {
    return {
      webUrl: cloud.url, deviceCode: `device-${web.issued}`, codeVerifier: "v", userCode: "ABCD-EFGH",
      verificationUri: `${cloud.url}/cli/device`, verificationUriComplete: `${cloud.url}/cli/device?code=ABCD-EFGH`,
      expiresAt: Math.floor(Date.now() / 1000) + 600, interval: 5, requestProjectKey: false, projectRoot: null,
    };
  }

  it("is reported as nothing to do when there is none, and removed when it has expired", async () => {
    expect(await completePendingLogin({ path })).toEqual({ state: "none" });
    await stoppedLogin();

    expect(await completePendingLogin({ path, now: () => Date.now() / 1000 + 3600 })).toMatchObject({ state: "ended" });
    expect(existsSync(pendingLoginPath(path))).toBe(false);
  });

  it("reports the login another curb command finished while this one waited", async () => {
    const web = deviceWeb();
    let polls = 0;
    const lines: string[] = [];

    const outcome = await deviceLogin({
      webUrl: cloud.url, path, log: (line) => lines.push(line),
      sleep: async () => {
        if (++polls > 1) return;
        // Meanwhile `curb deploy` finishes the same sign-in.
        web.state = "approved";
        await ensureCredentials(path, undefined, () => {});
      },
    });

    expect(outcome.lines).toEqual([`Signed in as dev@example.com (${cloud.url}); another curb command finished this sign-in.`]);
  });
});

describe("a device code two curb commands poll at once", () => {
  /**
   * The other command (`curb login` in the background) redeems the code: the web hands it the
   * session, it stores the login and then removes pending-login.json. `storeAfter` leaves the
   * storing for later, as when its answer is still on the way.
   */
  function anotherCommandRedeems(web: ReturnType<typeof deviceWeb>, options: { storeAfter?: boolean } = {}) {
    web.state = "redeemed";
    const store = () => {
      writeCredentials(fakeCredentials(cloud.url, { accessToken: "won-elsewhere" }), path);
      rmSync(pendingLoginPath(path), { force: true });
    };
    if (!options.storeAfter) store();
    return store;
  }

  const FINISHED = `Signed in as dev@example.com (${"%s"}); another curb command finished this sign-in.`;

  it("reports the sign-in as finished when the other command won the exchange while this one polled", async () => {
    const web = deviceWeb();
    let sleeps = 0;

    const outcome = await deviceLogin({
      webUrl: cloud.url, path, log: () => {},
      sleep: async () => {
        if (++sleeps === 1) web.onPoll = () => { web.onPoll = undefined; anotherCommandRedeems(web); };
      },
    });

    expect(outcome.lines).toEqual([FINISHED.replace("%s", cloud.url)]);
    expect(outcome.credentials.accessToken).toBe("won-elsewhere");
  });

  it("waits for the other command to store its login when this poll was told the code expired first", async () => {
    const web = deviceWeb();
    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: killed }).catch(() => {});
    let store: () => void = () => {};
    web.onPoll = () => { web.onPoll = undefined; store = anotherCommandRedeems(web, { storeAfter: true }); };
    let waits = 0;

    const found = await completePendingLogin({ path, sleep: async () => { if (++waits === 2) store(); } });

    expect(found).toMatchObject({ state: "signed-in", outcome: { lines: [FINISHED.replace("%s", cloud.url)] } });
    expect(readCredentials(path)?.accessToken).toBe("won-elsewhere");
  });

  it("does not start a new sign-in when curb login picks one up the other command just finished", async () => {
    const web = deviceWeb();
    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: killed }).catch(() => {});
    web.onPoll = () => { web.onPoll = undefined; anotherCommandRedeems(web); };
    const lines: string[] = [];

    const outcome = await deviceLogin({ webUrl: cloud.url, path, log: (line) => lines.push(line), sleep: killed });

    expect(web.issued).toBe(1);
    expect(outcome.lines).toEqual([FINISHED.replace("%s", cloud.url)]);
    expect(lines).toEqual(["Picking up the sign-in started earlier (code ABCD-EFG1)."]);
  });

  it("still fails a code that really expired, with the pending sign-in still there", async () => {
    const web = deviceWeb();
    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: killed }).catch(() => {});
    web.state = "redeemed";
    let waits = 0;

    const found = await completePendingLogin({ path, sleep: async () => { waits += 1; } });

    expect(found).toEqual({ state: "ended", message: expect.stringMatching(/expired before it was approved/) });
    expect(waits).toBeGreaterThan(0);
    expect(existsSync(pendingLoginPath(path))).toBe(false);
    expect(readCredentials(path)).toBeNull();
  });
});

describe("curb logout with a device sign-in pending", () => {
  async function pendingSignIn() {
    const web = deviceWeb();
    await deviceLogin({ webUrl: cloud.url, path, log: () => {}, sleep: killed }).catch(() => {});
    expect(existsSync(pendingLoginPath(path))).toBe(true);
    cloud.route("POST /auth/v1/logout", { status: 204 });
    return web;
  }

  /** Nothing left can finish a sign-in: approving the code now signs nobody in, and no command polls it. */
  async function expectNothingLeft(web: ReturnType<typeof deviceWeb>) {
    expect(existsSync(pendingLoginPath(path))).toBe(false);
    expect(existsSync(path)).toBe(false);
    web.state = "approved";
    const polls = web.polls;
    await expect(ensureCredentials(path, undefined, () => {})).rejects.toThrow(/not signed in/);
    expect(web.polls).toBe(polls);
  }

  it("removes it along with the credentials when signed in", async () => {
    writeCredentials(fakeCredentials(cloud.url), path);
    const web = await pendingSignIn();
    const lines: string[] = [];

    await logout({ path, log: (line) => lines.push(line) });

    expect(lines).toEqual([`Signed out. Removed ${path} and ${pendingLoginPath(path)}.`]);
    await expectNothingLeft(web);
  });

  it("removes it and counts that as signing out when nobody is signed in", async () => {
    const web = await pendingSignIn();
    const lines: string[] = [];

    await logout({ path, log: (line) => lines.push(line) });

    expect(lines).toEqual([`Signed out. Removed ${pendingLoginPath(path)}.`]);
    await expectNothingLeft(web);
  });

  it("removes it when the credentials file is unreadable", async () => {
    const web = await pendingSignIn();
    writeFileSync(path, "{");
    const lines: string[] = [];

    await logout({ path, log: (line) => lines.push(line) });

    expect(lines.at(-1)).toBe(`Signed out. Removed ${path} and ${pendingLoginPath(path)}.`);
    await expectNothingLeft(web);
  });
});
