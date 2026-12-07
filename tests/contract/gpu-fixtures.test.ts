/**
 * These fixtures are real supervisor responses captured by gpu/tests/test_contract_fixtures.py, which also
 * fails if the supervisor's responses drift from them.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { GpuError, GpuInventory, GpuJob, GpuReservation, GpuSample, GpuStatus, validationErrors } from "@lab/contracts";

type Schema = Parameters<typeof validationErrors>[0];

const dir = join(import.meta.dir, "fixtures", "gpu");
const schemaFor = (name: string): Schema | undefined =>
  name.startsWith("status_") ? GpuStatus
  : name.startsWith("job_") ? GpuJob
  : name.startsWith("error_") ? GpuError
  : ({ metrics: GpuSample, inventory: GpuInventory, reservation: GpuReservation } as Record<string, Schema>)[name];

describe("GPU API fixtures satisfy the shared contracts", () => {
  const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
  test("fixtures exist", () => expect(files.length).toBeGreaterThanOrEqual(10));
  for (const file of files) {
    test(file, async () => {
      const schema = schemaFor(file.replace(/\.json$/, ""));
      expect(schema).toBeDefined();
      const body = await Bun.file(join(dir, file)).json();
      expect(validationErrors(schema!, body)).toEqual([]);
    });
  }
});
