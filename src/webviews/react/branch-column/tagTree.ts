import type { TagRow } from "../../protocol/tags";

/** A folder (a shared slash prefix) or a tag in the Tags section's tree. */
export interface TagTreeNode {
    /** The path segment this node shows. */
    readonly label: string;
    /** Set on a tag's own row; folders have none. */
    readonly tag?: TagRow;
    readonly children: TagTreeNode[];
}

interface MutableFolder {
    readonly node: TagTreeNode;
    readonly folders: Map<string, MutableFolder>;
}

/**
 * Groups tags by their slash prefixes, like the branch tree groups branch names. The host sends
 * tags newest first, and the tree keeps that order: a folder stands where its newest tag would.
 */
export function buildTagTree(tags: readonly TagRow[]): TagTreeNode[] {
    const root: MutableFolder = { node: { label: "", children: [] }, folders: new Map() };
    for (const tag of tags) {
        const parts = tag.name.split("/");
        let folder = root;
        for (const part of parts.slice(0, -1)) {
            let next = folder.folders.get(part);
            if (!next) {
                next = { node: { label: part, children: [] }, folders: new Map() };
                folder.folders.set(part, next);
                folder.node.children.push(next.node);
            }
            folder = next;
        }
        folder.node.children.push({
            label: parts[parts.length - 1] ?? tag.name,
            tag,
            children: [],
        });
    }
    return root.node.children;
}
