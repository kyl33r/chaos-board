// The browser half of the canvas's libraries (docs/canvas.md): @xyflow/system's pan, zoom and minimap (MIT, on
// d3-zoom), bundled by the server on first request (canvas.ts vendorScript) and served as /vendor/xy.js.
import { XYPanZoom, XYMinimap, getViewportForBounds } from "@xyflow/system";

(globalThis as Record<string, unknown>).XY = { XYPanZoom, XYMinimap, getViewportForBounds };
