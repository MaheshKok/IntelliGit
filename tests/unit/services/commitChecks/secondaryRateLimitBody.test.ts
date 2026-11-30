// #473 item 6: a GitHub 403 with no wait-time headers pauses the request gate only when its body
// names a secondary rate limit. The body is read in full from the wire, so the phrase must count
// wherever it sits, not only inside the part of the body an error message keeps.

import { EventEmitter } from "node:events";
import * as https from "https";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock specifier must match the source import ("https", not "node:https").
vi.mock("https");

import { createHttpGetJson, HttpError } from "../../../../src/services/commitChecks/http";
import {
    CommitChecksRequestGateRegistry,
    RequestGateCooldownError,
} from "../../../../src/services/commitChecks/requestGate";

const COOLDOWN_MESSAGE = "Commit checks rate limit cooldown is active.";
const URL = "https://api.github.com/repos/o/r/check-runs/1";
const PHRASE = "You have exceeded a secondary rate limit. Please wait a few minutes.";

/** Fake request and response: `answer` sends the body once https.get was called. */
function stubForbidden() {
    const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(() => req),
        destroy: vi.fn((err: Error) => req.emit("error", err)),
    });
    // No retry-after and no x-ratelimit-remaining: only the body tells a throttle from a refusal.
    const res = Object.assign(new EventEmitter(), { statusCode: 403, headers: {} });
    vi.mocked(https.get).mockImplementation(((
        _url: string,
        _options: unknown,
        cb: (r: unknown) => void,
    ) => {
        cb(res);
        return req;
    }) as unknown as typeof https.get);
    return {
        answer: (body: string) => {
            res.emit("data", Buffer.from(body));
            res.emit("end");
        },
    };
}

/** One GitHub read sent the way commitChecksProviders wires it: through the gate, observed. */
function gatedRead(registry: CommitChecksRequestGateRegistry) {
    return registry.run("github", URL, (generation) =>
        createHttpGetJson((response) => registry.observeResponse("github", response, generation))(
            URL,
            { Authorization: "Bearer t" },
        ),
    );
}

async function forbiddenThenNext(body: string) {
    const registry = new CommitChecksRequestGateRegistry(COOLDOWN_MESSAGE, () => 1_000_000);
    const { answer } = stubForbidden();
    const first = gatedRead(registry);
    await vi.waitFor(() => expect(https.get).toHaveBeenCalledTimes(1));
    answer(body);
    await expect(first).rejects.toBeInstanceOf(HttpError);
    const next = vi.fn(async () => "sent");
    const outcome = await registry.run("github", URL, next).then(
        () => "sent",
        (err: unknown) => (err instanceof RequestGateCooldownError ? "paused" : String(err)),
    );
    return { outcome, nextSent: next.mock.calls.length };
}

describe("a headerless GitHub 403 that names a secondary rate limit (#473 item 6)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("control: the phrase at the start of the body pauses the next read", async () => {
        await expect(forbiddenThenNext(JSON.stringify({ message: PHRASE }))).resolves.toEqual({
            outcome: "paused",
            nextSent: 0,
        });
    });

    it("#473 item 6: the phrase past the first 200 characters of the body still pauses the next read", async () => {
        const body = JSON.stringify({
            documentation_url: `https://docs.github.com/${"x".repeat(220)}`,
            message: PHRASE,
        });
        expect(body.indexOf("secondary rate limit")).toBeGreaterThan(200);
        expect(
            await forbiddenThenNext(body),
            "a secondary rate limit named late in the body pauses the next read",
        ).toEqual({ outcome: "paused", nextSent: 0 });
    });

    it("a plain headerless 403 that names no limit stays a refusal and does not pause", async () => {
        const body = JSON.stringify({ message: `Resource not accessible ${"y".repeat(300)}` });
        await expect(forbiddenThenNext(body)).resolves.toEqual({ outcome: "sent", nextSent: 1 });
    });
});
