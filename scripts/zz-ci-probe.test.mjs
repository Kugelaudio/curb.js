// Temporary: proves a failed background step fails the job. Removed in the next commit.
import assert from "node:assert/strict";
import test from "node:test";
test("temporary probe: a failed check fails the job", () => assert.fail("expected"));
