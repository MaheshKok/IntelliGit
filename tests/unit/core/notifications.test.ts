import { beforeEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
    window: {
        createOutputChannel: vi.fn(() => ({ appendLine: vi.fn() })),
        showInformationMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        withProgress: vi.fn(),
    },
}));

vi.mock("vscode", () => vscodeMock);

import {
    showTimedInformationMessage,
    showTimedWarningMessage,
    withoutLinkBrackets,
} from "../../../src/utils/notifications";

describe("withoutLinkBrackets", () => {
    it.each([
        [
            "[Open Checks](command:workbench.action.terminal.new)",
            "Open Checks(command:workbench.action.terminal.new)",
        ],
        [
            "[[Open Checks]](command:workbench.action.terminal.new)",
            "Open Checks(command:workbench.action.terminal.new)",
        ],
        ["][a]][[b](command:x)", "ab(command:x)"],
        ["plain job name", "plain job name"],
    ])("removes every bracket from %j", (input, expected) => {
        expect(withoutLinkBrackets(input), "no [ or ] may survive, however nested").toBe(expected);
    });
});

describe("notifications", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("does not render codicon placeholders in warning titles", async () => {
        showTimedWarningMessage("$(warning) The repo has not been published yet.");

        expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
            "IntelliGit: The repo has not been published yet.",
        );
    });

    it("shows information through native VS Code notifications", () => {
        showTimedInformationMessage("Committed successfully.");

        expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledWith(
            "IntelliGit: Committed successfully.",
        );
        expect(vscodeMock.window.withProgress).not.toHaveBeenCalled();
    });

    it("shows Git operation warnings through manual VS Code warning notifications", async () => {
        const globalWithRequire = globalThis as typeof globalThis & {
            require?: (id: string) => unknown;
        };
        const previousRequire = globalWithRequire.require;
        globalWithRequire.require = (id: string): unknown => {
            if (id === "vscode") return vscodeMock;
            throw new Error(`Unexpected require: ${id}`);
        };
        vi.resetModules();
        try {
            const { logGitOpsWarning } = await import("../../../src/git/operationSupport");
            logGitOpsWarning("numstat unavailable", new Error("boom"), {
                userWarningMessage: "Some commit change stats may be unavailable.",
            });
        } finally {
            globalWithRequire.require = previousRequire;
        }

        expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
            "IntelliGit: Some commit change stats may be unavailable.",
        );
        expect(vscodeMock.window.withProgress).not.toHaveBeenCalled();
    });

    it.each([
        ["showTimedInformationMessage", showTimedInformationMessage, "showInformationMessage"],
        ["showTimedWarningMessage", showTimedWarningMessage, "showWarningMessage"],
    ] as const)(
        "%s logs a failed notification instead of leaving it unhandled",
        async (_name, show, api) => {
            vscodeMock.window[api].mockRejectedValueOnce(new Error("toast broke"));
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const unhandled: unknown[] = [];
            const record = (reason: unknown) => unhandled.push(reason);
            process.on("unhandledRejection", record);
            try {
                show("Committed successfully.");
                await new Promise<void>((resolve) => setTimeout(resolve, 20));
                expect(unhandled, "no rejection may be left unhandled").toEqual([]);
                expect(consoleError).toHaveBeenCalledWith(
                    "[IntelliGit] A step that runs in the background failed:",
                    expect.objectContaining({ message: "toast broke" }),
                );
            } finally {
                process.off("unhandledRejection", record);
                consoleError.mockRestore();
            }
        },
    );
});
