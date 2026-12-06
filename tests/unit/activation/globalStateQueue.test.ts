import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "vscode";
import {
    queueGlobalStateWrites,
    whenGlobalStateWritesSettled,
} from "../../../src/activation/globalStateQueue";

/** A globalState like VS Code's: values change at once, each write settles when told to. */
function fakeGlobalState() {
    const values = new Map<string, unknown>();
    const pending: Array<{ key: string; resolve: () => void; reject: (e: Error) => void }> = [];
    const memento = {
        keys: () => [...values].filter(([, v]) => v !== undefined).map(([k]) => k),
        get: (key: string, defaultValue?: unknown) => values.get(key) ?? defaultValue,
        update: vi.fn((key: string, value: unknown) => {
            values.set(key, value);
            return new Promise<void>((resolve, reject) => pending.push({ key, resolve, reject }));
        }),
        setKeysForSync: vi.fn(),
    };
    return { memento, values, pending };
}

function wrap(memento: unknown, freeze = false) {
    const raw = { globalState: memento, workspaceState: {}, subscriptions: [] as unknown[] };
    const context = (freeze ? Object.freeze(raw) : raw) as unknown as ExtensionContext;
    return { raw, wrapped: queueGlobalStateWrites(context) };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("queueGlobalStateWrites", () => {
    it("starts a write only after the previous write settled", async () => {
        const { memento, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        const first = wrapped.globalState.update("a", 1);
        const second = wrapped.globalState.update("b", 2);
        await flush();
        expect(
            memento.update.mock.calls,
            "the second write started before the first settled",
        ).toEqual([["a", 1]]);
        pending[0]!.resolve();
        await first;
        await flush();
        expect(memento.update.mock.calls, "the second write never started").toEqual([
            ["a", 1],
            ["b", 2],
        ]);
        pending[1]!.resolve();
        await second;
    });

    it("reads a queued write back at once, both get forms included", async () => {
        const { memento, values } = fakeGlobalState();
        values.set("gone", "old");
        const { wrapped } = wrap(memento);
        void wrapped.globalState.update("block", 0);
        void wrapped.globalState.update("count", { n: 1 });
        void wrapped.globalState.update("gone", undefined);
        expect(wrapped.globalState.get("count"), "a queued write is not read back").toEqual({
            n: 1,
        });
        expect(
            wrapped.globalState.get("gone", "fallback"),
            "a queued delete ignores the default",
        ).toBe("fallback");
        expect(
            wrapped.globalState.get("gone"),
            "a queued delete still reads the old value",
        ).toBeUndefined();
        expect(wrapped.globalState.get("unset", 7), "an unwritten key ignores the default").toBe(7);
    });

    it("keeps a copy, as VS Code does, so a later change to the caller's object is neither read nor saved", async () => {
        const { memento, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        const value = { n: 1 };
        void wrapped.globalState.update("block", 0);
        void wrapped.globalState.update("count", value);
        value.n = 2;
        expect(
            wrapped.globalState.get("count"),
            "the queued value follows the caller's object",
        ).toEqual({
            n: 1,
        });
        await flush();
        pending[0]!.resolve();
        await flush();
        expect(
            memento.update.mock.calls[1],
            "VS Code was handed the caller's changed object, not what readers saw",
        ).toEqual(["count", { n: 1 }]);
    });

    it("lets deactivate wait until every queued write reached VS Code", async () => {
        const { memento, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        void wrapped.globalState.update("a", 1);
        void wrapped.globalState.update("b", 2);
        let settled = false;
        void whenGlobalStateWritesSettled().then(() => (settled = true));
        await flush();
        pending[0]!.resolve();
        await flush();
        expect(settled, "deactivate stopped waiting while a write was still queued").toBe(false);
        pending[1]!.reject(new Error("storage refused"));
        await flush();
        expect(settled, "deactivate never stopped waiting after the last write settled").toBe(true);
    });

    it("keeps reading a key's newest queued write while an older write of it reaches VS Code", async () => {
        const { memento, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        void wrapped.globalState.update("w", "old");
        void wrapped.globalState.update("w", "new");
        void wrapped.globalState.update("d", "kept");
        void wrapped.globalState.update("d", undefined);
        await flush();
        expect(
            wrapped.globalState.get("w"),
            "an older write's handoff hid a newer queued overwrite",
        ).toBe("new");
        pending[0]!.resolve();
        await flush();
        pending[1]!.resolve();
        await flush();
        expect(
            wrapped.globalState.get("d"),
            "an older write's handoff hid a newer queued delete",
        ).toBeUndefined();
        expect(
            wrapped.globalState.keys(),
            "keys listed a key whose newest queued write deletes it",
        ).not.toContain("d");
    });

    it("reads VS Code's copy once a write was handed over, so a later change to that copy shows", async () => {
        const { memento, values, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        const write = wrapped.globalState.update("k", "mine");
        await flush();
        // VS Code holds the write now but has not replied; an echo can still replace its copy.
        values.set("k", "echoed");
        expect(
            wrapped.globalState.get("k"),
            "a handed-over write was served from the queue before VS Code replied",
        ).toBe("echoed");
        pending[0]!.resolve();
        await write;
        // Another window's write, or an echo, replaces this window's copy after the handoff.
        values.set("k", "theirs");
        expect(
            wrapped.globalState.get("k"),
            "a handed-over write was still served from the queue over VS Code's copy",
        ).toBe("theirs");
    });

    it("reads a queued null back as null, not as the default, as VS Code does", () => {
        const { memento } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        void wrapped.globalState.update("block", 0);
        void wrapped.globalState.update("n", null);
        expect(
            wrapped.globalState.get("n", "fallback"),
            "a queued null was read as the default",
        ).toBeNull();
    });

    it("lists queued adds and hides queued deletes in keys", () => {
        const { memento, values } = fakeGlobalState();
        values.set("kept", 1);
        values.set("dropped", 2);
        const { wrapped } = wrap(memento);
        void wrapped.globalState.update("block", 0);
        void wrapped.globalState.update("added", 3);
        void wrapped.globalState.update("dropped", undefined);
        expect([...wrapped.globalState.keys()].sort(), "keys ignore the queue").toEqual([
            "added",
            "block",
            "kept",
        ]);
    });

    it("hands a rejected write to its own caller and still runs the next write", async () => {
        const { memento, pending } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        const failing = wrapped.globalState.update("a", 1);
        const next = wrapped.globalState.update("b", 2);
        await flush();
        pending[0]!.reject(new Error("storage refused"));
        await expect(failing, "the caller did not see its write fail").rejects.toThrow(
            "storage refused",
        );
        await flush();
        expect(memento.update.mock.calls.at(-1), "a rejected write stalled the queue").toEqual([
            "b",
            2,
        ]);
        pending[1]!.resolve();
        await expect(next).resolves.toBeUndefined();
    });

    it("passes setKeysForSync straight through", () => {
        const { memento } = fakeGlobalState();
        const { wrapped } = wrap(memento);
        wrapped.globalState.setKeysForSync(["a"]);
        expect(memento.setKeysForSync, "setKeysForSync was not passed on").toHaveBeenCalledWith([
            "a",
        ]);
    });

    it("wraps a frozen context and keeps its other members", () => {
        const { memento } = fakeGlobalState();
        const { raw, wrapped } = wrap(memento, true);
        expect(wrapped.globalState, "the frozen context's globalState was not replaced").not.toBe(
            memento,
        );
        expect(wrapped.subscriptions, "the context lost its subscriptions").toBe(raw.subscriptions);
        expect(wrapped.workspaceState, "workspaceState was wrapped too").toBe(raw.workspaceState);
    });
});
