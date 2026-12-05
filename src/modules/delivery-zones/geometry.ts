/** Shape limits are admission limits, not a replacement for PostGIS validity. */
export const COVERAGE_LIMITS = Object.freeze({ components: 16, rings: 32, vertices: 1024, bytes: 262144, latitude: 85.05112878 });
export const COVERAGE_SERVICES = ["DOOR_TO_DOOR", "POINT_TO_DOOR"] as const;
export type CoverageService = typeof COVERAGE_SERVICES[number];
export type Position = [number, number];
export type CoverageGeometry = { type: "MultiPolygon"; coordinates: Position[][][] };
export class CoverageGeometryError extends Error {}
const fail = (message: string): never => { throw new CoverageGeometryError(message); };

/** Canonical 2D lon/lat; never closes or repairs a malformed boundary. */
export function normalizeCoverageGeometry(input: unknown, draft = false): CoverageGeometry {
  if (!input || typeof input !== "object") return fail("Draw a closed boundary first.");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== "type" && key !== "coordinates")) return fail("Only boundary type and coordinates are supported.");
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > COVERAGE_LIMITS.bytes) return fail("Boundary exceeds the size limit.");
  const polygons = value.type === "Polygon" ? [value.coordinates] : value.type === "MultiPolygon" ? value.coordinates : null;
  if (!Array.isArray(polygons) || !polygons.length || polygons.length > COVERAGE_LIMITS.components) return fail("Provide 1–16 polygon components.");
  let rings = 0, vertices = 0;
  const coordinates = polygons.map(polygon => {
    if (!Array.isArray(polygon) || (!draft && !polygon.length)) return fail("Each component needs an outer ring.");
    return polygon.map(ring => {
      if (++rings > COVERAGE_LIMITS.rings) return fail("Boundary exceeds 32 rings.");
      if (!Array.isArray(ring) || (!draft && ring.length < 4)) return fail("Each closed ring needs at least three distinct points.");
      vertices += ring.length;
      if (vertices > COVERAGE_LIMITS.vertices) return fail("Boundary exceeds 1,024 vertices.");
      const points: Position[] = ring.map(point => {
        if (!Array.isArray(point) || point.length !== 2 || point.some(n => typeof n !== "number" || !Number.isFinite(n))) return fail("Use finite longitude and latitude pairs.");
        const [longitude, latitude] = point as number[];
        if (Math.abs(longitude) > 180 || Math.abs(latitude) > COVERAGE_LIMITS.latitude) return fail("Boundary is outside the supported map range.");
        return [Number(longitude.toFixed(7)), Number(latitude.toFixed(7))];
      });
      const closed=points.length>1&&points[0][0]===points[points.length-1][0]&&points[0][1]===points[points.length-1][1];
      if (!draft&&!closed) return fail("Close every ring explicitly.");
      const verticesOnly=closed?points.slice(0,-1):points;
      const distinct = new Set(verticesOnly.map(point => point.join(",")));
      if (distinct.size !== verticesOnly.length || (!draft&&distinct.size < 3)) return fail("Ring points must be distinct after coordinate rounding.");
      for (let i = 1; i < points.length; i++) if (Math.abs(points[i][0] - points[i - 1][0]) > 180) return fail("Boundaries crossing the antimeridian are not supported.");
      return points;
    });
  });
  return { type: "MultiPolygon", coordinates };
}

export function validateCoveragePoint(longitude: unknown, latitude: unknown): Position {
  if (typeof longitude !== "number" || typeof latitude !== "number" || !Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) return fail("Enter a valid longitude and latitude pair.");
  return [longitude, latitude];
}

/** This interface keeps the authoritative SQL usable inside the caller's transaction. */
export type SpatialQuery = <T extends Record<string, unknown>>(sql: string, values: unknown[]) => Promise<T[]>;
export async function validateSpatialBoundary(query: SpatialQuery, input: unknown): Promise<CoverageGeometry> {
  const boundary = normalizeCoverageGeometry(input);
  const rows = await query<{ valid: boolean; reason: string }>(`
    WITH candidate AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1::text),4326) AS g)
    SELECT ST_IsValid(g) AND NOT ST_IsEmpty(g) AND ST_Area(g)>0 AS valid,
           ST_IsValidReason(g) AS reason FROM candidate`, [JSON.stringify(boundary)]);
  if (!rows[0]?.valid) return fail("Boundary is invalid. Check intersections, holes and zero-area rings.");
  return boundary;
}

// Interior intersection includes equality and containment, unlike ST_Overlaps.
export const COVERAGE_INTERIOR_CONFLICT_SQL = "a.geometry && b.geometry AND ST_Relate(a.geometry,b.geometry,'T********')";
// Covers deliberately includes outer and hole boundaries; multiple matches stay conflicts.
export const COVERAGE_POINT_MATCH_SQL = "ST_Covers(r.geometry,ST_SetSRID(ST_MakePoint($1,$2),4326))";
