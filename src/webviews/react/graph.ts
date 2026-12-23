import { GRAPH_LANE_COLORS, JETBRAINS_UI } from "./shared/tokens";

/** Horizontal spacing between adjacent commit-graph lanes. */
export const LANE_WIDTH = JETBRAINS_UI.graph.laneWidth;

/** Radius used by canvas renderers for each commit dot. */
export const DOT_RADIUS = JETBRAINS_UI.graph.dotRadius;

/** Shared vertical row height that keeps commit rows and graph lanes aligned. */
export const ROW_HEIGHT = JETBRAINS_UI.size.rowHeight;

/**
 * Layout instructions for one visible commit row, including active lanes and
 * parent connections that the canvas renderer turns into graph strokes.
 */
export interface GraphRow {
    column: number;
    color: string;
    numColumns: number;
    passThroughLanes: Array<{ column: number; color: string }>;
    connectionsDown: GraphConnection[];
}

/**
 * One edge from a commit toward a parent. A `stub` edge leads to a parent the list never shows,
 * such as where a compared branch's own history stops: it is drawn short and holds no lane.
 */
interface GraphConnection {
    fromCol: number;
    toCol: number;
    color: string;
    stub?: true;
}

/**
 * A short edge toward a parent the list never shows: a first parent's stub points straight
 * down, a merge parent's leans toward the next column. It holds no lane.
 */
function stubConnection(column: number, parentIndex: number, colors: string[]): GraphConnection {
    return {
        fromCol: column,
        toCol: parentIndex === 0 ? column : column + 1,
        color: colors[column % colors.length],
        stub: true,
    };
}

/**
 * Computes lane assignments for commits in display order, reusing parent lanes
 * where possible and allocating side lanes for merge parents.
 *
 * `palette` is supplied by the caller so lane colors can follow the active theme;
 * it defaults to the dark palette for callers that render on a known dark surface.
 */
export function computeGraph(
    commits: Array<{ hash: string; parentHashes: string[] }>,
    palette: string[] = GRAPH_LANE_COLORS,
    stubParents?: ReadonlySet<string>,
): GraphRow[] {
    const COLORS = palette.length > 0 ? palette : GRAPH_LANE_COLORS;
    const lanes: (string | null)[] = [];
    const rows: GraphRow[] = [];

    function findFree(): number {
        const i = lanes.indexOf(null);
        if (i >= 0) return i;
        lanes.push(null);
        return lanes.length - 1;
    }

    for (const commit of commits) {
        // Lane count is small and order-coupled to drawing columns; no side index to sync.
        // react-doctor-disable-next-line react-doctor/js-set-map-lookups
        let col = lanes.indexOf(commit.hash);
        if (col === -1) col = findFree();

        const passThroughLanes: Array<{ column: number; color: string }> = [];
        for (let i = 0; i < lanes.length; i++) {
            if (i !== col && lanes[i] !== null) {
                passThroughLanes.push({ column: i, color: COLORS[i % COLORS.length] });
            }
        }

        lanes[col] = null;

        const connectionsDown: GraphConnection[] = [];
        let stubWidth = 0;

        for (let p = 0; p < commit.parentHashes.length; p++) {
            const ph = commit.parentHashes[p];
            // Lane count is small and order-coupled to drawing columns; no side index to sync.
            // react-doctor-disable-next-line react-doctor/js-set-map-lookups
            const pCol = lanes.indexOf(ph);

            if (pCol < 0 && stubParents?.has(ph)) {
                const stub = stubConnection(col, p, COLORS);
                stubWidth = Math.max(stubWidth, stub.toCol + 1);
                connectionsDown.push(stub);
            } else if (pCol >= 0) {
                connectionsDown.push({
                    fromCol: col,
                    toCol: pCol,
                    color: COLORS[pCol % COLORS.length],
                });
            } else if (p === 0) {
                lanes[col] = ph;
                connectionsDown.push({
                    fromCol: col,
                    toCol: col,
                    color: COLORS[col % COLORS.length],
                });
            } else {
                const nc = findFree();
                lanes[nc] = ph;
                connectionsDown.push({
                    fromCol: col,
                    toCol: nc,
                    color: COLORS[nc % COLORS.length],
                });
            }
        }

        while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

        rows.push({
            column: col,
            color: COLORS[col % COLORS.length],
            numColumns: Math.max(lanes.length, col + 1, stubWidth),
            passThroughLanes,
            connectionsDown,
        });
    }

    return rows;
}
