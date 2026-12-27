// What a Changed Files list compares, when it is not the selected commit against its first parent:
// "Changes to Parents" for a merge commit, Compare Versions of two commits, or consecutive selected
// commits together. The bar names the comparison above the files; the details list its commits.

import React, { useId, useState } from "react";
import { Box, Flex } from "@chakra-ui/react";
import { SYSTEM_FONT_STACK } from "../../../utils/constants";
import type { CommitChangesScope, CommitDetail, CommitFile, CommitSummary } from "../../../types";
import type {
    CommitChangesPaneOutbound,
    OpenCommitFileDiffMessage,
} from "../../protocol/commitChanges";
import { formatDateTime } from "../shared/date";
import { t } from "../shared/i18n";
import { JETBRAINS_UI } from "../shared/tokens";
import { getVsCodeApi } from "../shared/vscodeApi";

type CommitsScope = Extract<CommitChangesScope, { kind: "versions" | "combined" }>;

/** The scope of a detail that compares other commits than the selected one, if it does. */
export function commitsScope(detail: CommitDetail): CommitsScope | undefined {
    const scope = detail.scope;
    return scope && scope.kind !== "parent" ? scope : undefined;
}

/** Identifies the list a detail shows, so file selection and folders follow the list. */
export function changesListId(detail: CommitDetail): string {
    const scope = detail.scope;
    return scope ? `${detail.hash}\0${scope.kind}\0${scope.from}\0${scope.to}` : detail.hash;
}

/** The diff a row opens: between the two sides the list compares. */
export function fileDiffRequest(detail: CommitDetail, file: CommitFile): OpenCommitFileDiffMessage {
    const oldPath = file.oldPath === undefined ? {} : { oldPath: file.oldPath };
    const compared = commitsScope(detail);
    if (compared) {
        return {
            type: "openCommitFileDiff",
            commitHash: compared.to,
            filePath: file.path,
            fromHash: compared.from,
            ...oldPath,
        };
    }
    const scope = detail.scope;
    // A merge commit always names its parent, so the diff opens without asking for one.
    const parentNumber =
        scope?.kind === "parent" ? scope.parent : detail.parentHashes.length > 1 ? 1 : undefined;
    return {
        type: "openCommitFileDiff",
        commitHash: detail.hash,
        filePath: file.path,
        ...oldPath,
        ...(parentNumber === undefined ? {} : { parentNumber }),
    };
}

const BAR_STYLE: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    padding: "4px 12px",
    borderBottom: `1px solid ${JETBRAINS_UI.color.divider}`,
    color: JETBRAINS_UI.color.muted,
    fontFamily: SYSTEM_FONT_STACK,
    fontSize: 12,
    lineHeight: "18px",
    flexShrink: 0,
};

const SELECT_STYLE: React.CSSProperties = {
    minWidth: 0,
    maxWidth: "100%",
    height: 22,
    fontSize: 12,
    color: "var(--vscode-dropdown-foreground, var(--vscode-input-foreground))",
    background: "var(--vscode-dropdown-background, var(--vscode-input-background))",
    border: "1px solid var(--vscode-dropdown-border, var(--vscode-input-border, transparent))",
    borderRadius: 2,
};

const HASH_STYLE: React.CSSProperties = {
    fontFamily: "var(--vscode-editor-font-family, monospace)",
    color: "var(--vscode-textLink-foreground)",
};

/**
 * Names what the list compares: a parent picker for a merge commit, or the compared commits.
 * Nothing shows for an ordinary commit against its only parent.
 */
export function ChangesScopeBar({ detail }: { detail: CommitDetail }): React.ReactElement | null {
    const compared = commitsScope(detail);
    if (compared) {
        return (
            <div data-testid="commit-changes-scope" style={BAR_STYLE} role="note">
                <span>{comparedLabel(compared)}</span>
                {compared.truncated ? (
                    <span>{t("commitInfo.scope.truncated", { count: detail.files.length })}</span>
                ) : null}
            </div>
        );
    }
    if (detail.parentHashes.length < 2) return null;
    return <ParentPicker detail={detail} />;
}

function comparedLabel(scope: CommitsScope): string {
    const newest = scope.commits[0]?.shortHash ?? scope.to.slice(0, 7);
    const oldest = scope.commits[scope.commits.length - 1]?.shortHash ?? scope.from.slice(0, 7);
    return scope.kind === "versions"
        ? t("commitInfo.scope.versions", { older: oldest, newer: newest })
        : t("commitInfo.scope.combined", { count: scope.commits.length, oldest, newest });
}

/** "Changes to Parents": which parent a merge commit's files are compared with. */
function ParentPicker({ detail }: { detail: CommitDetail }): React.ReactElement {
    const id = useId();
    const shown = detail.scope?.kind === "parent" ? detail.scope.parent : 1;
    // The picker names the parent the files are compared with, so a request that fails leaves it
    // matching them and can be made again; it is busy until the host's detail arrives.
    const [pending, setPending] = useState<{ detail: CommitDetail; parent: number } | null>(null);
    const loading = pending?.detail === detail ? pending.parent : undefined;
    const truncated = detail.scope?.kind === "parent" && detail.scope.truncated;
    const choose = (parent: number): void => {
        if (parent === shown && loading === undefined) return;
        setPending(parent === shown ? null : { detail, parent });
        getVsCodeApi<CommitChangesPaneOutbound>().postMessage({
            type: "selectCommitParent",
            hash: detail.hash,
            parent,
        });
    };
    return (
        <div data-testid="commit-changes-scope" style={BAR_STYLE}>
            <label htmlFor={id}>{t("commitInfo.scope.changesTo")}</label>
            <select
                id={id}
                data-testid="commit-parent-select"
                value={shown}
                aria-busy={loading !== undefined}
                onChange={(event) => choose(Number(event.currentTarget.value))}
                style={SELECT_STYLE}
            >
                {detail.parentHashes.map((parent, index) => (
                    <option key={parent} value={index + 1}>
                        {t("commitInfo.scope.parent", {
                            number: index + 1,
                            hash: parent.slice(0, 7),
                        })}
                    </option>
                ))}
            </select>
            {truncated ? (
                <span>{t("commitInfo.scope.truncated", { count: detail.files.length })}</span>
            ) : null}
        </div>
    );
}

/** The details of a comparison: the commits it covers, newest first. */
export function ComparedCommitsBody({
    scope,
    fileCount,
}: {
    scope: CommitsScope;
    fileCount: number;
}): React.ReactElement {
    return (
        <Box px="12px" py="6px" overflowY="auto" h="calc(100% - 28px)">
            <Box fontWeight={600} lineHeight="1.4" mb="6px">
                {scope.kind === "versions"
                    ? t("commitInfo.scope.versionsTitle")
                    : t("commitInfo.scope.combinedTitle", { count: scope.commits.length })}
            </Box>
            <Flex as="ul" direction="column" gap="6px" m={0} p={0} listStyleType="none">
                {scope.commits.map((commit) => (
                    <ComparedCommitRow key={commit.hash} commit={commit} />
                ))}
            </Flex>
            <Box
                color="var(--vscode-descriptionForeground)"
                fontSize="12px"
                lineHeight="1.5"
                mt="8px"
            >
                {t("commitInfo.filesChanged", { count: fileCount })}
            </Box>
        </Box>
    );
}

function ComparedCommitRow({ commit }: { commit: CommitSummary }): React.ReactElement {
    return (
        <Box as="li" fontSize="12px" lineHeight="1.45">
            <Box
                whiteSpace="nowrap"
                overflow="hidden"
                textOverflow="ellipsis"
                title={commit.message}
            >
                <span style={HASH_STYLE}>{commit.shortHash}</span> {commit.message}
            </Box>
            <Box color="var(--vscode-descriptionForeground)">
                {t("commitInfo.byAuthor", { author: commit.author })} ·{" "}
                {formatDateTime(commit.date)}
            </Box>
        </Box>
    );
}
