import test from "node:test";

/** Whether this run leaves the tests of what a project's files say to another one: that text is the
 * same on every system and Node version, so CI reads it once, on Linux with the Node floor. Outside
 * CI a run has every test. */
export const leavesTextToLinux = Boolean(process.env.GITHUB_ACTIONS) && !(process.platform === "linux" && process.versions.node.startsWith("22."));

/** A test of what the generated files say. A test of paths, links, folders or stdin is a `test`. */
export const textTest = leavesTextToLinux ? test.skip : test;
