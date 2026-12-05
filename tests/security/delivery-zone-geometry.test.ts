import { Pool } from "pg";
import { normalizeCoverageGeometry, validateCoveragePoint, validateSpatialBoundary, type SpatialQuery } from "../../src/modules/delivery-zones/geometry";

const box = (x: number, y: number, size = 2) => ({ type: "Polygon", coordinates: [[[x,y],[x+size,y],[x+size,y+size],[x,y+size],[x,y]]] });
describe("coverage geometry admission", () => {
  test("zero coordinates are valid and Polygon is normalized", () => {
    expect(validateCoveragePoint(0,0)).toEqual([0,0]);
    expect(normalizeCoverageGeometry(box(0,0)).type).toBe("MultiPolygon");
  });
  test("rejects unclosed, duplicate, non-finite and antimeridian rings", () => {
    for (const coordinates of [
      [[[0,0],[1,0],[1,1],[0,1]]],
      [[[0,0],[1,0],[1,0],[0,0]]],
      [[[0,0],[Infinity,0],[1,1],[0,0]]],
      [[[179,0],[-179,0],[-179,1],[179,0]]],
    ]) expect(() => normalizeCoverageGeometry({ type: "Polygon", coordinates })).toThrow();
  });
  test("rounding cannot silently collapse vertices", () => {
    expect(() => normalizeCoverageGeometry({ type:"Polygon", coordinates:[[[0,0],[0.00000001,0],[1,1],[0,0]]] })).toThrow();
  });
  test("component, ring, vertex and projection bounds are enforced",()=>{
    const components=Array.from({length:16},(_,i)=>box(i*2,0).coordinates);
    expect(normalizeCoverageGeometry({type:"MultiPolygon",coordinates:components}).coordinates).toHaveLength(16);
    expect(()=>normalizeCoverageGeometry({type:"MultiPolygon",coordinates:[...components,box(40,0).coordinates]})).toThrow("1–16");
    const ring=Array.from({length:1023},(_,i)=>[Math.cos(i*2*Math.PI/1023),Math.sin(i*2*Math.PI/1023)]);ring.push(ring[0]);
    expect(normalizeCoverageGeometry({type:"Polygon",coordinates:[ring]}).coordinates[0][0]).toHaveLength(1024);
    expect(()=>normalizeCoverageGeometry({type:"Polygon",coordinates:[[...ring.slice(0,-1),[0,0],ring[0]]]})).toThrow("1,024");
    expect(()=>normalizeCoverageGeometry(box(0,85))).toThrow("supported map range");
    expect(()=>normalizeCoverageGeometry({type:"Polygon",coordinates:Array.from({length:33},()=>box(0,0).coordinates[0])})).toThrow("32 rings");
  });
});

const url = process.env.CARGOPILOT_ZONE_SPATIAL_TEST_URL;
(url ? describe : describe.skip)("authoritative disposable PostGIS", () => {
  let pool: Pool;
  let query: SpatialQuery;
  beforeAll(async () => {
    const target = new URL(url!);
    if (target.hostname !== "127.0.0.1" || !/^\/(cp_zone_disposable|cp_worker_[a-f0-9]{12})$/.test(target.pathname)) throw new Error("Disposable spatial target required");
    pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    query = async (sql, values) => (await pool.query(sql, values)).rows;
    const version = await pool.query("SELECT postgis_lib_version() AS version");
    expect(version.rows[0].version).toMatch(/^3\.(5|6)\./);
  });
  afterAll(async () => { await pool?.end(); });
  test("valid boundary accepted; bowtie and outside hole rejected", async () => {
    await expect(validateSpatialBoundary(query,box(0,0))).resolves.toHaveProperty("type","MultiPolygon");
    await expect(validateSpatialBoundary(query,{type:"Polygon",coordinates:[[[0,0],[2,2],[2,0],[0,2],[0,0]]]})).rejects.toThrow("invalid");
    await expect(validateSpatialBoundary(query,{type:"Polygon",coordinates:[...box(0,0).coordinates,...box(4,4).coordinates]})).rejects.toThrow("invalid");
  });
  test("covers outer and hole boundary, excludes hole interior", async () => {
    const boundary = await validateSpatialBoundary(query,{type:"Polygon",coordinates:[...box(0,0,10).coordinates,...box(2,2,2).coordinates]});
    for (const [x,y,expected] of [[0,0,true],[2,3,true],[3,3,false],[8,8,true],[11,11,false]]) {
      const result = await pool.query("SELECT ST_Covers(ST_GeomFromGeoJSON($1),ST_SetSRID(ST_MakePoint($2,$3),4326)) AS matched",[JSON.stringify(boundary),x,y]);
      expect(result.rows[0].matched).toBe(expected);
    }
  });
  test("disjoint MultiPolygon components keep their holes and empty space",async()=>{
    const boundary=await validateSpatialBoundary(query,{type:"MultiPolygon",coordinates:[box(0,0).coordinates,box(4,0).coordinates]});
    for(const [x,expected] of [[1,true],[3,false],[5,true]] as const){const result=await pool.query('SELECT ST_Covers(ST_GeomFromGeoJSON($1),ST_SetSRID(ST_MakePoint($2,1),4326)) AS matched',[JSON.stringify(boundary),x]);expect(result.rows[0].matched).toBe(expected);}
    await expect(validateSpatialBoundary(query,{type:"MultiPolygon",coordinates:[box(0,0).coordinates,box(1,1).coordinates]})).rejects.toThrow("invalid");
  });
  test("GiST supports the covers predicate on a measured synthetic grid",async()=>{
    const client=await pool.connect();try{
      await client.query('CREATE TEMP TABLE coverage_index_fixture AS SELECT i,ST_MakeEnvelope(60+(i%100)*0.01,39+(i/100)*0.01,60+(i%100)*0.01+0.008,39+(i/100)*0.01+0.008,4326) AS geometry FROM generate_series(0,9999) i');
      await client.query('CREATE INDEX coverage_index_fixture_gist ON coverage_index_fixture USING gist(geometry)');await client.query('ANALYZE coverage_index_fixture');
      const plan=(await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT i FROM coverage_index_fixture WHERE ST_Covers(geometry,ST_SetSRID(ST_MakePoint(60.505,39.505),4326))')).rows[0]['QUERY PLAN'];
      expect(JSON.stringify(plan)).toContain('coverage_index_fixture_gist');expect(plan[0].Plan['Actual Rows']).toBe(1);
      if(process.env.CARGOPILOT_ZONE_EVIDENCE_DIR)require('fs').writeFileSync(require('path').join(process.env.CARGOPILOT_ZONE_EVIDENCE_DIR,'spatial-query-plan.json'),JSON.stringify(plan,null,2));
    }finally{await client.query('DROP TABLE IF EXISTS coverage_index_fixture');client.release();}
  });
  test("interior conflict includes equality and containment but excludes shared edge", async () => {
    for (const [other,expected] of [[box(0,0),true],[box(0.5,0.5,0.5),true],[box(1,1),true],[box(2,0),false],[box(4,4),false]] as const) {
      const result = await pool.query("SELECT ST_Relate(ST_GeomFromGeoJSON($1),ST_GeomFromGeoJSON($2),'T********') AS conflict",[JSON.stringify(box(0,0)),JSON.stringify(other)]);
      expect(result.rows[0].conflict).toBe(expected);
    }
  });
  test("shared-edge point matches both zones and must remain ambiguous", async () => {
    const result = await pool.query("SELECT count(*)::int AS matches FROM (VALUES(ST_GeomFromGeoJSON($1)),(ST_GeomFromGeoJSON($2))) AS zones(g) WHERE ST_Covers(g,ST_SetSRID(ST_MakePoint(2,1),4326))",[JSON.stringify(box(0,0)),JSON.stringify(box(2,0))]);
    expect(result.rows[0].matches).toBe(2);
  });
});
