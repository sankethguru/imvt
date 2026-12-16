// Road-network core (v0.14 section A). Public API (pure functions, ES module):
//  emptyDrawing(origin{lat,lon}) -> drawing
//  validateDrawing(d) -> {ok, errors[]}
//  addRoad(d, road) / updateRoad(d, id, patch) / removeRoad(d, id) / moveVertex(d, id, idx, [x,y]) -> new drawing
//  snapPoint(d, [x,y], {tol=3, level, exclude}) -> {pt:[x,y], snappedTo: null|{type:'end'|'vertex'|'road', road, idx?}}
//  findNodes(d) -> [{key, x, y, level, ends:[{road, end:'start'|'end', level}], kind:'cross'|'join'|'end'}]
//  compileDrawing(d, {previous}) -> {network|null, junctions[], boundaries[], warnings[]}
//     junctions: {id,key,kind:'junction'|'merge'|'diverge',level,lat,lon,roads,control,needsSetup}
//     boundaries: {key,road,end,lat,lon}
//  nodeKey(x, y, level) -> string
export { emptyDrawing, validateDrawing, addRoad, updateRoad, removeRoad, moveVertex, snapPoint } from './drawing.js';
export { findNodes, nodeKey } from './nodes.js';
export { isRamp } from "./drawing.js";
export { compileDrawing, spaceRamps } from './compile.js';
export { MAX_JUNCTIONS } from './compile.js';
export { setOrigin, recentreDrawing, ORIGIN_FAR_M } from "./origin.js";
export { endLevels, normaliseRoadLevels, reverseRoad, LEVEL_TOL } from "./levels.js";
export { smoothPolyline } from "./smooth.js";
export { splitRoadsAtNodes, splitRoadAt, moveNode, junctionBranches, deleteJunction } from "./edit.js";
