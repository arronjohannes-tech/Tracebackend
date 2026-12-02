import test from "node:test";
import assert from "node:assert/strict";

import {
  farmersToCsv,
  farmersToJson,
  filterFarmers,
  paginate,
  parseCsv,
  parseFarmerImport,
  sortFarmers,
} from "../src/farmer-management.mjs";

const farmer = (code, name, overrides = {}) => ({
  id: `id-${code}`, code, name, sex: "dhi", kebele: "Dapara", totalLandHoldingSize: null,
  coffeeFarmUnitSize: 0.25, geometryType: "point", latitude: 7.8, longitude: 36.1, altitude: null, ...overrides,
});

test("farmers are filtered by search text and kebele", () => {
  const list = [farmer(1, "Naziif Kaliil"), farmer(2, "Badiruu", { kebele: "Gowaay" }), farmer(3, "Zeenuu", { kebele: "" })];
  assert.deepEqual(filterFarmers(list, { search: "nazi" }).map((item) => item.code), [1]);
  assert.deepEqual(filterFarmers(list, { search: "2" }).map((item) => item.code), [2]);
  assert.deepEqual(filterFarmers(list, { kebele: "Gowaay" }).map((item) => item.code), [2]);
  assert.deepEqual(filterFarmers(list, { kebele: "__none__" }).map((item) => item.code), [3]);
});

test("sorting is numeric-aware and keeps empty values last", () => {
  const list = [farmer(1, "B", { coffeeFarmUnitSize: null }), farmer(2, "A", { coffeeFarmUnitSize: 0.5 }), farmer(10, "C", { coffeeFarmUnitSize: 0.1 })];
  assert.deepEqual(sortFarmers(list, "coffeeFarmUnitSize", "asc").map((item) => item.code), [10, 2, 1]);
  assert.deepEqual(sortFarmers(list, "coffeeFarmUnitSize", "desc").map((item) => item.code), [2, 10, 1]);
  assert.deepEqual(sortFarmers(list, "code", "asc").map((item) => item.code), [1, 2, 10]);
});

test("pagination clamps the requested page", () => {
  const items = Array.from({ length: 5 }, (_, index) => index);
  assert.deepEqual(paginate(items, 9, 2), { page: 3, pages: 3, items: [4] });
  assert.deepEqual(paginate([], 1, 50), { page: 1, pages: 1, items: [] });
});

test("CSV export round-trips through the importer and escapes special cells", () => {
  const list = [farmer(1, 'Name, "quoted"'), farmer(2, "=SUM(A1)", { kebele: "", coffeeFarmUnitSize: null })];
  const csv = farmersToCsv(list);
  assert.ok(csv.startsWith("\uFEFFCode,Farmers Name,"));
  assert.ok(csv.includes("'=SUM(A1)"));
  const parsed = parseFarmerImport(csv, "farmers.csv");
  assert.deepEqual(parsed.invalidRows, []);
  assert.equal(parsed.farmers[0].name, 'Name, "quoted"');
  assert.equal(parsed.farmers[1].coffeeFarmUnitSize, null);
});

test("JSON export uses the original column names", () => {
  const [entry] = JSON.parse(farmersToJson([farmer(1, "A")]));
  assert.equal(entry["Farmers Name"], "A");
  assert.equal(entry.Altitude, null);
});

test("importer reads the EUDR CSV layout, semicolon files and JSON", () => {
  const csv = "Code,Farmers Name,Sex,kebele,Total Land Holding Size,Coffee Farm Unit Size,Geometry Type,Latitude,Longitude,Altitude\r\n1,Naziif Kaliil,dhi,Dapara,,0.01,point,7.800300,36.144248,\r\n";
  const [first] = parseFarmerImport(csv, "EUDR.csv").farmers;
  assert.deepEqual([first.code, first.name, first.coffeeFarmUnitSize, first.latitude, first.altitude], [1, "Naziif Kaliil", 0.01, 7.8003, null]);
  assert.equal(parseFarmerImport("Code;Name;Latitude\n5;A;7,5\n", "x.csv").farmers[0].latitude, 7.5);
  assert.equal(parseFarmerImport('[{"code":3,"name":"J","latitude":7.1}]', "x.json").farmers[0].code, 3);
});

test("importer reports invalid rows and drops duplicate codes", () => {
  const result = parseFarmerImport("Code,Name,Latitude\n1,A,7\n1,B,7\n2,,7\nx,C,7\n3,D,95\n", "x.csv");
  assert.deepEqual(result.farmers.map((item) => item.name), ["A"]);
  assert.deepEqual(result.invalidRows, [3, 4, 5]);
  assert.deepEqual(parseCsv('a,"b\nc"\n1,2\n'), [["a", "b\nc"], ["1", "2"]]);
});
