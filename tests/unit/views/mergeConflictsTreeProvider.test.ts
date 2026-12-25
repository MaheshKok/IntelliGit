import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { GitOps } from "../../../src/git/operations";
import { MergeConflictsTreeProvider } from "../../../src/views/MergeConflictsTreeProvider";

vi.mock("vscode", () => ({
    EventEmitter: class {
        event = vi.fn();
        fire = vi.fn();
    },
    ThemeColor: class {},
    ThemeIcon: class {},
    TreeItem: class {},
    TreeItemCollapsibleState: { None: 0 },
    Uri: {
        file: (fsPath: string) => ({ fsPath }),
        joinPath: (root: { fsPath: string }, file: string) => ({
            fsPath: `${root.fsPath}/${file}`,
        }),
    },
    l10n: { t: (message: string) => message },
}));

describe("MergeConflictsTreeProvider when another repository is selected (#542)", () => {
    const getConflictedFiles = vi.fn<GitOps["getConflictedFiles"]>();
    let tree: MergeConflictsTreeProvider;
    const select = (root: string) => tree.setWorkspaceRoot(vscode.Uri.file(root));
    const files = () => tree.getChildren().map((row) => row.command?.arguments?.[0].uri.fsPath);

    beforeEach(() => {
        getConflictedFiles.mockReset();
        tree = new MergeConflictsTreeProvider(
            { getConflictedFiles } as unknown as GitOps,
            vscode.Uri.file("/a"),
        );
    });

    it.each([
        ["list", () => Promise.resolve(["a1", "a2"])],
        ["error", () => Promise.reject(new Error("late"))],
    ])("a late %s of the old one changes neither its files nor its count", async (_, late) => {
        let answer = (): void => undefined;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        getConflictedFiles.mockReturnValueOnce(answered.then(late)).mockResolvedValueOnce(["b1"]);
        const old = tree.refresh();
        select("/b");
        expect(await tree.refresh()).toBe(1);
        answer();

        expect(await old, "the count for the badge").toBe(1);
        expect(files()).toEqual(["/b/b1"]);
    });

    it("an older list does not bring a solved conflict back after a return", async () => {
        let answer = (_files: string[]): void => undefined;
        getConflictedFiles
            .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
            .mockResolvedValueOnce([]);
        const old = tree.refresh();
        select("/b");
        select("/a");
        await tree.refresh();
        answer(["solved"]);

        expect(await old).toBe(0);
        expect(files()).toEqual([]);
    });

    it("shows no file of the old one while the new one is still being read", async () => {
        getConflictedFiles.mockResolvedValueOnce(["a1"]);
        await tree.refresh();
        expect(files(), "control").toEqual(["/a/a1"]);

        select("/b");
        expect(files()).toEqual([]);
    });

    it("control: a failed read of the current one empties the list", async () => {
        getConflictedFiles.mockResolvedValueOnce(["a1"]).mockRejectedValueOnce(new Error("Git"));

        expect(await tree.refresh()).toBe(1);
        expect(await tree.refresh()).toBe(0);
        expect(files()).toEqual([]);
    });
});
