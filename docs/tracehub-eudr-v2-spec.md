# TraceHub EUDR Compliance Platform – v2 Spezifikation (integriert)

Stand: 30.11.2026

## 1) Ziel und Abgrenzung

Diese v2-Spezifikation konkretisiert die EUDR-Compliance-Funktion so, dass sie **ohne Parallelplattform** in die bestehende Tracebackend-Architektur integriert werden kann:

- bestehende Fastify-API (`backend/src/**`)
- bestehende Postgres/PostGIS-Datenbasis mit RLS (`backend/migrations/**`)
- bestehende Operations-/DDS-Workflows (`operational_requests`, `dds_actions`, `review_requests`)
- bestehende Auditierbarkeit (`audit_logs`, append-only)

Ziele:

1. Nachweis, ob Plot-Flächen am 31.12.2020 Wald waren (Baseline).
2. Erkennung relevanter Änderungen ab 2021 (Change Detection).
3. Reproduzierbarer, auditierbarer Evidence-Output pro Plot/Shipment.
4. Risikoeinstufung (Low/Medium/High) mit klaren, versionierten Regeln.

Nicht-Ziele für v2:

- Vollständige automatische Rechtsentscheidung ohne Human Review.
- Ersatz bestehender DDS-Prozesse; v2 liefert Inputs und Nachweise für DDS.

## 2) Integration in die bestehende Architektur

## 2.1 Bestand, der wiederverwendet wird

- API-Server und Sicherheitsmodell: [`backend/src/application.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/application.ts)
- Plot-Routen und Polygon-Audit: [`backend/src/controllers/plot-controller.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/controllers/plot-controller.ts)
- Satelliten-/Evidence-/DDS-Operations: [`backend/src/controllers/operation-controller.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/controllers/operation-controller.ts)
- Copernicus/Process-Integration: [`backend/src/services/copernicus-service.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/services/copernicus-service.ts)
- Plot-Grunddaten inkl. Validation-Metadaten: [`backend/src/repositories/plot-repository.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/repositories/plot-repository.ts)
- Kernschema und RLS: [`backend/migrations/001_initial.sql`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/migrations/001_initial.sql)
- Geometrieversionen: [`backend/migrations/014_plot_geometry_versions.sql`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/migrations/014_plot_geometry_versions.sql)
- Dokument-zu-Plot-Verknüpfung: [`backend/migrations/019_document_plot.sql`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/migrations/019_document_plot.sql)
- Evidence-Pack-Geopackage: [`backend/migrations/020_evidence_pack_geopackage.sql`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/migrations/020_evidence_pack_geopackage.sql)

## 2.2 Zielbild (v2)

Frontend (TraceHub) → bestehende Backend-API → EUDR-Assessment-Service (neu) → EO-Adapter (Copernicus heute, GEE/JRC/Sentinel später) → `operational_requests`/Evidence → Dashboard + DDS-Flow.

Wichtig: Kein Bruch bestehender Endpoints; v2 wird als additive Erweiterung umgesetzt.

## 3) Datenquellen und Nachweisregeln

Verwendete Quellen (versioniert im Ergebnis):

- JRC Global Forest Cover 2020 (oder gleichwertiger, fachlich freigegebener Layer)
- Sentinel-2 L2A Zeitreihen ab 2021
- Plot-Geometrien (`plots`, `plot_geometry_versions`)
- Supplier-/Shipment-/DDS-Kontext (`suppliers`, `shipments`, `operational_requests`)

Pro Assessment werden gespeichert:

- Datenquellen-ID + Version
- Algorithmus-/Regelset-Version
- Zeitraumgrenzen (Baseline-Fenster, Change-Fenster)
- Konfidenz- und Qualitätsindikatoren
- Prüfsummen/Referenzen für reproduzierbare Evidence

## 4) API-Design (integriert statt isoliert)

## 4.1 Neue v2-Routen (additiv)

- `POST /api/v1/eudr/assessments/run`
  - startet Assessment-Job (asynchron) für 1..n Plot-IDs
  - benötigt `Idempotency-Key`
- `GET /api/v1/eudr/assessments/:id`
  - liefert Jobstatus + Ergebniszusammenfassung
- `GET /api/v1/eudr/evidence/:id`
  - liefert Evidence-Metadaten/Download-Referenzen

## 4.2 Bestehende Routen bleiben gültig

- `POST /api/v1/satellite/analyses`
- `GET /api/v1/satellite/analyses/:id`
- `POST /api/v1/evidence-packs`
- `GET /api/v1/evidence-packs/:id`

Die neuen EUDR-Routen dürfen intern auf denselben Operation-Mechanismus aufsetzen (`operational_requests`), aber mit klaren EUDR-spezifischen Metadaten.

## 4.3 Response-Grundformat

Beibehaltung des bestehenden API-Musters:

- Erfolg: `{ "data": ... }`
- Fehler: `{ "error": { "code": "...", "message": "...", "details": ... } }`

## 5) Datenmodell-Strategie

## 5.1 Kein Ersatz bestehender Tabellen

Vorhandene Tabellen bleiben führend:

- `plots`, `plot_geometry_versions`, `documents`, `shipments`
- `operational_requests` für Job-Lifecycle
- `audit_logs` für Nachvollziehbarkeit

## 5.2 Neue Tabellen (v2)

Empfohlene additive Tabellen:

1. `eudr_assessments`
   - `id`, `organization_id`, `status`, `phase`, `risk`, `rule_version`, `source_versions`, `created_by`, Zeitstempel
2. `eudr_assessment_plots`
   - `assessment_id`, `plot_id`, Baseline-Felder (`forest2020`, `forest_area_ha`, `confidence`)
   - Change-Felder (`change_detected`, `change_score`, `change_from`, `change_to`)
3. `eudr_satellite_evidence`
   - Referenzen auf Artefakte (storage key, mime type, hash, source, acquisition date)
4. `eudr_risk_factors`
   - strukturierte Einzelgründe für den Gesamtrisikowert (vollständige Erklärbarkeit)

Alle neuen Tabellen erhalten:

- RLS mit bestehendem Tenant-Pattern aus [`backend/migrations/001_initial.sql`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/migrations/001_initial.sql)
- `updated_at`-Trigger via `set_updated_at()`
- audit-relevante Änderungsereignisse via bestehendem Audit-Service

Feature-Toggles (additiv, rückwärtskompatibel) in `organization_api_config`:

- `eudr_v2_enabled`
- `eudr_v2_assessments_enabled`
- `eudr_v2_ui_enabled`

## 6) Fachlogik v2

## 6.1 Baseline 31.12.2020

Für jeden Plot:

1. gültige Geometrieversion ermitteln (aktuelle Revision + Hash)
2. Waldanteil auf Basis Baseline-Layer berechnen
3. speichern:
   - `forest2020` (bool)
   - `forest_area_ha` (numeric)
   - `forest_share_pct` (numeric)
   - `baseline_confidence` (0..1)
   - `baseline_source_version`

## 6.2 Change Detection ab 2021

Aus Sentinel-2-Zeitreihen:

- NDVI-/NBR-basierte Indikatoren
- robuste Kompositionen (cloud aware, saisonal konsistent)
- Erkennung signifikanter canopy/lc-change Signale

Speichern:

- `change_detected` (bool)
- `change_score` (0..1)
- `first_change_date` (nullable)
- `change_confidence`

## 6.3 Risikologik

Risikoklassen:

- **Low**: kein kritischer Hinweis, vollständige Daten
- **Medium**: einzelne Unsicherheiten / moderate Änderungsindikatoren
- **High**: klare Entwaldungs-/Konflikthinweise oder unzureichende Datengüte

Der Score muss deterministisch aus versionierten Regeln entstehen:

- `risk_rule_version`
- `factor_code`, `factor_weight`, `factor_value`
- `final_score` + `risk_level`

## 7) Job- und Laufzeitmodell

EUDR-Assessments laufen asynchron als Operations-Job:

- `queued` → `processing` → `completed|failed|reconciliation_required`
- idempotent per `organization_id + kind + idempotency_key`
- partielle Fehler pro Plot werden separat gespeichert (kein Alles-oder-Nichts)

Performance-Ziel:

- < 60s für typische Einzelplots < 500 ha bleibt Ziel, aber mit klarer Degradationsstrategie:
  - große Batches in Teiljobs
  - pollbare Zwischenzustände
  - erklärbare `phase`-Status

## 8) Security, Compliance, Audit

Verbindlich für v2:

- bestehende AuthN/AuthZ-Rollenmatrix unverändert respektieren
- Tenant-Isolation durch RLS für alle neuen Tabellen
- keine Secrets in Responses/Logs
- jede relevante Entscheidung/Änderung als Audit-Event

Zusätzlich:

- Algorithmus-/Datenquellenversionen auditierbar speichern
- Evidence-Dateien mit Hash referenzieren (tamper-evident)
- Retention-Policy für EO-Rohdaten und derived evidence definieren

## 9) UI-/Dashboard-Integration (TraceHub)

Im bestehenden Plot-/Operations-Kontext ergänzen:

1. Assessment-Start pro Plot/Mehrfachauswahl
2. Statuskarte mit `phase`, `updatedAt`, Failures
3. Ergebnisansicht:
   - Baseline (2020)
   - Änderungen seit 2021
   - Risiko + Faktoren
4. Evidence-Paket Download/Verweise

Die bestehende Trennung zwischen visueller Kartenfunktion und formaler EUDR-Bewertung bleibt erhalten.

## 10) Implementierungsplan (projektspezifisch)

## Phase A – Schema + Service-Skelett (1–2 Wochen)

- neue Migration `023_eudr_v2.sql`
- Tabellen + RLS + Indizes + Trigger
- neues Service-Modul `backend/src/services/eudr-assessment-service.ts`
- neues Repository `backend/src/repositories/eudr-assessment-repository.ts`
- EO-Preflight-Extension-Point im Service (`EudrAssessmentEngine`) mit Default-Provider `integration_pending`
- aktive Controller-Integration nutzt `createCopernicusAssessmentEngine()`:
  - runtime/config fehlt → `phase: eo_not_configured`
  - alle referenzierten Plots mit abgeschlossenem Satellite-Run → `phase: eo_ready`
  - Teilabdeckung/Fehler → `phase: eo_partial` bzw. `eo_partial_with_failures`
  - Preflight-Metriken pro Plot werden additiv in `eudr_assessment_plots.result.preflight` persistiert
  - initiale Plot-Risikoableitung (additiv): geofence/EO-Failures → `high`, fehlende EO-Signale → `medium`, completed EO + valid geofence → `low`
  - gewichtete Faktoren werden pro Plot in `eudr_risk_factors` persistiert (`geofence_integrity`, `eo_status_quality`, `eo_runtime_configuration`), plus `weightedRiskScore` im Plot-Result

## Phase B – API + Workflow (1–2 Wochen)

- Controller `backend/src/controllers/eudr-assessment-controller.ts`
- Route-Registration in [`application.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/src/application.ts)
- Mapping auf `operational_requests`/Audit
- idempotente Erstellung + polling endpoints

## Phase C – EO-Auswertung (2–4 Wochen)

- Adapter-Interface definieren (Copernicus heute; GEE/JRC/Sentinel als Provider-Implementierung)
- Baseline + Change-Berechnung
- Evidenzobjekte persistieren und verlinken

## Phase D – UI + Hardening (1–2 Wochen)

- TraceHub-Ansichten erweitern (Assessment + Risk + Evidence)
- Monitoring/Alerting für Jobfehler
- Lasttest, Regressionstest, Dokumentation

## 11) Test- und Abnahmekriterien

Backend-Tests erweitern (bestehendes Muster unter [`backend/test/`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/test)):

- Route/Auth/Rollen
- Idempotency und Concurrency
- RLS-Schutz auf neuen Tabellen
- deterministische Risikologik
- EUDR-v2 Endpoint-Tests in [`eudr-assessment.test.ts`](/D:/AJ_JS_PROJECTS/AJ_Projects/Tracebackend/backend/test/eudr-assessment.test.ts) (Feature-Flags, Idempotency, Read/Evidence)
- Evidence-Referenzen und Hash-Integrität

Messbare Abnahme:

1. Reproduzierbares Ergebnis bei identischen Inputs (inkl. gleicher Versionsmetadaten).
2. Vollständiger Audit-Trail von Jobstart bis Risikoentscheidung.
3. Keine Umgehung der Tenant-Grenzen.
4. DDS-Workflow konsumiert EUDR-Ergebnisse ohne manuelle Datenkopie.

## 12) Beispielantwort (v2)

```json
{
  "data": {
    "assessmentId": "3b2dd6c0-40df-4af5-8f68-7f9b4c3a10b1",
    "status": "completed",
    "risk": "medium",
    "summary": {
      "plots": 3,
      "forest2020Positive": 2,
      "changeDetected": 1
    },
    "results": [
      {
        "plotId": "45e3de23-6484-4db1-82a8-fca0bc4e65ab",
        "forest2020": true,
        "forestAreaHa": 5.41,
        "changeDetected": false,
        "confidence": 0.92
      }
    ]
  }
}
```

## 13) Offene Entscheidungen (vor Implementierungsstart)

1. Fachlich freigegebene Schwellenwerte für `forest2020` und `change_detected`.
2. Primärer EO-Provider in v2 (Copernicus-only vs. GEE/JRC/Sentinel-Adapter sofort).
3. Retention-Dauer für Rohbilder vs. abgeleitete Evidenz.
4. Welche Rollen dürfen finales Risk-Override setzen (und mit welcher Begründungspflicht).
