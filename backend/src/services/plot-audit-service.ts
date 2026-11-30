import { z } from "zod";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { parsePolygon } from "../geo.js";
import {
  MAX_BACKGROUND_SPAN_DEG,
  MIN_BACKGROUND_SPAN_DEG,
  type createSatelliteBackgroundService,
} from "./satellite-background-service.js";
import type { AuthContext } from "../types.js";

const IMAGE_SIZE = 1024;

const plotAuditItemSchema = z.object({
  id: z.string().trim().min(1).max(120),
  polygon: z.unknown(),
  gpsPoints: z.number().int().min(0).max(10_000).default(0),
  areaHa: z.number().finite().nullable().optional(),
  geofenceOk: z.boolean().default(false),
});

export const plotAuditRequestSchema = z.object({
  items: z.array(plotAuditItemSchema).min(1).max(20),
});

type PlotAuditLevel = "high" | "medium" | "low" | "unavailable";

function decodeBackgroundImage(background: { contentType: string; image: string }) {
  const bytes = Buffer.from(background.image, "base64");
  if (background.contentType === "image/jpeg") {
    return jpeg.decode(bytes, { useTArray: true });
  }
  if (background.contentType === "image/png") {
    return PNG.sync.read(bytes);
  }
  throw new Error("Unsupported image type.");
}

function vegetationIndex(imageData: { data: Uint8Array | Buffer }) {
  const { data } = imageData;
  let sum = 0;
  let samples = 0;
  for (let index = 0; index < data.length; index += 16) {
    const alpha = data[index + 3] ?? 0;
    if (alpha < 16) continue;
    const red = data[index] ?? 0;
    const green = data[index + 1] ?? 0;
    const blue = data[index + 2] ?? 0;
    const brightness = (red + green + blue) / 3;
    if (brightness < 18) continue;
    sum += (green - (red + blue) / 2) / 255;
    samples += 1;
  }
  return samples ? sum / samples : null;
}

function classifyPlotAudit(change: number | null, confidence: number | null): PlotAuditLevel {
  if (change === null || confidence === null) return "unavailable";
  if (change >= 18 && confidence >= 65) return "high";
  if (change >= 10 && confidence >= 55) return "medium";
  return "low";
}

function plotAuditConfidence(input: z.infer<typeof plotAuditItemSchema>, change: number) {
  const gpsScore = Math.min(input.gpsPoints / 12, 1) * 35;
  const areaScore = Number(input.areaHa ?? 0) > 0 ? 10 : 0;
  const geofenceScore = input.geofenceOk ? 10 : 0;
  const changeScore = change >= 20 ? 10 : change >= 10 ? 5 : 0;
  return Math.min(99, Math.round(40 + gpsScore + areaScore + geofenceScore + changeScore));
}

export function createPlotAuditService(
  backgroundService: ReturnType<typeof createSatelliteBackgroundService>,
) {
  return {
    requestSchema: plotAuditRequestSchema,
    async run(auth: AuthContext, organizationId: string, payload: z.infer<typeof plotAuditRequestSchema>) {
      const parsed = plotAuditRequestSchema.parse(payload);
      const results: Array<Record<string, unknown>> = [];
      for (const item of parsed.items) {
        try {
          const polygon = parsePolygon(item.polygon);
          const ring = polygon.coordinates[0] ?? [];
          const lons = ring.map((position) => position[0]!);
          const lats = ring.map((position) => position[1]!);
          const bbox: [number, number, number, number] = [
            Math.min(...lons),
            Math.min(...lats),
            Math.max(...lons),
            Math.max(...lats),
          ];
          const width = bbox[2] - bbox[0];
          const height = bbox[3] - bbox[1];
          if (
            !bbox.every(Number.isFinite)
            || width <= 0
            || height <= 0
            || Math.max(width, height) > MAX_BACKGROUND_SPAN_DEG
            || Math.max(width, height) < MIN_BACKGROUND_SPAN_DEG
          ) {
            results.push({
              id: item.id,
              level: "unavailable",
              reason: "prod.audit.tooLarge",
              gpsPoints: item.gpsPoints,
            });
            continue;
          }
          const [baseline, current] = await Promise.all([
            backgroundService.get(auth, organizationId, bbox, IMAGE_SIZE, "baseline"),
            backgroundService.get(auth, organizationId, bbox, IMAGE_SIZE, "current"),
          ]);
          if (!/^image\/(jpeg|png)$/.test(baseline?.contentType ?? "")
            || !/^image\/(jpeg|png)$/.test(current?.contentType ?? "")) {
            results.push({
              id: item.id,
              level: "unavailable",
              reason: "prod.audit.unavailable",
              gpsPoints: item.gpsPoints,
            });
            continue;
          }
          const baselineData = decodeBackgroundImage(baseline);
          const currentData = decodeBackgroundImage(current);
          const baselineIndex = vegetationIndex(baselineData);
          const currentIndex = vegetationIndex(currentData);
          if (baselineIndex === null || currentIndex === null) {
            results.push({
              id: item.id,
              level: "unavailable",
              reason: "prod.audit.unavailable",
              gpsPoints: item.gpsPoints,
              baselineFrom: baseline.from,
              baselineTo: baseline.to,
              currentFrom: current.from,
              currentTo: current.to,
            });
            continue;
          }
          const change = Math.max(0, (baselineIndex - currentIndex) * 180);
          const confidence = plotAuditConfidence(item, change);
          results.push({
            id: item.id,
            level: classifyPlotAudit(change, confidence),
            change,
            confidence,
            gpsPoints: item.gpsPoints,
            baselineFrom: baseline.from,
            baselineTo: baseline.to,
            currentFrom: current.from,
            currentTo: current.to,
          });
        } catch (error) {
          const code = typeof error === "object" && error && "code" in error ? (error as { code?: string }).code : null;
          const reason = code === "SATELLITE_NOT_CONFIGURED"
            ? "prod.audit.notConfigured"
            : code === "SATELLITE_NO_IMAGERY"
              ? "prod.audit.noImagery"
              : "prod.audit.unavailable";
          results.push({ id: item.id, level: "unavailable", reason, gpsPoints: item.gpsPoints });
        }
      }
      return { results };
    },
  };
}
